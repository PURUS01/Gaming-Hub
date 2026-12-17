'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '@/components/auth/AuthProvider';
import { updateRoom, subscribeToRoom } from '@/lib/firebase/firestore';
import { getGameStats, updateBestScore } from '@/lib/storage';
import {
  createInitialState,
  resolveRound,
  computerReaction,
  describeResult,
  playerKey,
  winnerSymbol,
  RESULT_PAUSE_MS,
  REACTION_TIMEOUT_MS,
  type ReactionGameState,
  type ReactionResult,
  type PlayerKey,
} from '@/lib/games/reactionBattle';
import { GameRoom } from '@/types';

interface ReactionBattleGameProps {
  gameId: string;
  roomId: string;
}

type Phase = 'loading' | 'result' | 'ready' | 'go' | 'submitted' | 'finished';

export default function ReactionBattleGame({ gameId, roomId }: ReactionBattleGameProps) {
  const { user } = useAuth();
  const [room, setRoom] = useState<GameRoom | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [myLastResult, setMyLastResult] = useState<ReactionResult | null>(null);
  const [newBest, setNewBest] = useState(false);
  const [bestMs, setBestMs] = useState<number | undefined>(undefined);
  const [error, setError] = useState('');
  const [isResetting, setIsResetting] = useState(false);

  const roundTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const computerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const goTimeRef = useRef(0);
  const phaseRef = useRef<Phase>('loading');
  const stateRef = useRef<ReactionGameState | null>(null);
  const submittedRoundRef = useRef<string | null>(null);
  const resolvedRoundRef = useRef<string | null>(null);
  const initRequestedRef = useRef(false);

  const gs: ReactionGameState | null = room?.gameState?.roundId ? (room.gameState as ReactionGameState) : null;
  stateRef.current = gs;

  const myIndex = room && user ? room.players.findIndex(p => p.uid === user.uid) : -1;
  const myKey: PlayerKey | null = myIndex === 0 || myIndex === 1 ? playerKey(myIndex) : null;
  const opponentKey: PlayerKey | null = myKey ? (myKey === 'p0' ? 'p1' : 'p0') : null;
  // players[0] is always the human host; their client runs the round bookkeeping and the computer.
  const isController = myIndex === 0;

  const changePhase = (p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  };

  const clearRoundTimers = () => {
    roundTimers.current.forEach(clearTimeout);
    roundTimers.current = [];
  };

  useEffect(() => {
    setBestMs(getGameStats(gameId).bestScore);
  }, [gameId]);

  // Live room updates
  useEffect(() => {
    if (!roomId || !user) return;
    const unsubscribe = subscribeToRoom(roomId, (data) => {
      if (!data) {
        setError('Room was deleted');
        return;
      }
      setRoom(data as GameRoom);
    });
    return () => unsubscribe();
  }, [roomId, user]);

  // Host starts the match once both players are in
  useEffect(() => {
    if (!room || !isController || room.status !== 'playing' || gs) return;
    if (initRequestedRef.current) return;
    initRequestedRef.current = true;
    updateRoom(roomId, { gameState: createInitialState(), winner: null })
      .catch((err: any) => setError(err.message || 'Failed to start the match'))
      .finally(() => {
        initRequestedRef.current = false;
      });
  }, [room, isController, gs, roomId]);

  const submitResult = useCallback(
    async (result: Omit<ReactionResult, 'roundId'>) => {
      const state = stateRef.current;
      if (!state || !myKey) return;
      if (submittedRoundRef.current === state.roundId) return;
      submittedRoundRef.current = state.roundId;
      clearRoundTimers();

      const full: ReactionResult = { ...result, roundId: state.roundId };
      setMyLastResult(full);
      changePhase('submitted');

      if (full.ms !== null && !full.falseStart) {
        const isBest = updateBestScore(gameId, full.ms, 'lowest');
        setNewBest(isBest);
        if (isBest) setBestMs(full.ms);
      } else {
        setNewBest(false);
      }

      try {
        await updateRoom(roomId, { [`gameState.results.${myKey}`]: full });
      } catch (err: any) {
        setError(err.message || 'Failed to send your reaction');
      }
    },
    [myKey, roomId, gameId]
  );

  // Drive the local round: show last result -> wait (red) -> signal (green) -> timeout
  const roundId = gs?.roundId;
  const status = room?.status;
  useEffect(() => {
    clearRoundTimers();
    const state = stateRef.current;
    if (!state || !myKey) return;

    if (status === 'finished') {
      changePhase('finished');
      return;
    }
    if (status !== 'playing') return;

    const existing = state.results[myKey];
    if (existing && existing.roundId === state.roundId) {
      submittedRoundRef.current = state.roundId;
      setMyLastResult(existing);
      changePhase('submitted');
      return;
    }

    const startWaiting = () => {
      setMyLastResult(null);
      setNewBest(false);
      changePhase('ready');
      roundTimers.current.push(
        setTimeout(() => {
          goTimeRef.current = performance.now();
          changePhase('go');
          roundTimers.current.push(
            setTimeout(() => submitResult({ ms: null, falseStart: false }), REACTION_TIMEOUT_MS)
          );
        }, state.delayMs)
      );
    };

    if (state.history.length > 0) {
      changePhase('result');
      roundTimers.current.push(setTimeout(startWaiting, RESULT_PAUSE_MS));
    } else {
      startWaiting();
    }

    return clearRoundTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundId, status, myKey]);

  // Host: score the round once both reactions are in
  useEffect(() => {
    if (!gs || !isController || room?.status !== 'playing') return;
    const { p0, p1 } = gs.results;
    if (p0?.roundId !== gs.roundId || p1?.roundId !== gs.roundId) return;
    if (resolvedRoundRef.current === gs.roundId) return;
    resolvedRoundRef.current = gs.roundId;

    const { state, matchWinner } = resolveRound(gs);
    updateRoom(roomId, {
      gameState: state,
      status: matchWinner ? 'finished' : 'playing',
      winner: matchWinner ? winnerSymbol(matchWinner) : null,
    }).catch((err: any) => {
      resolvedRoundRef.current = null;
      setError(err.message || 'Failed to score the round');
    });
  }, [gs, isController, room?.status, roomId]);

  // Host: play the computer's reaction for each round
  const hasComputer = !!room?.hasComputer;
  useEffect(() => {
    if (computerTimer.current) clearTimeout(computerTimer.current);
    computerTimer.current = null;
    const state = stateRef.current;
    if (!state || !hasComputer || !isController || status !== 'playing') return;

    const computerIndex = room?.players.findIndex(p => p.isComputer) ?? -1;
    if (computerIndex !== 0 && computerIndex !== 1) return;
    const compKey = playerKey(computerIndex);
    if (state.results[compKey]?.roundId === state.roundId) return;

    const lead = state.history.length > 0 ? RESULT_PAUSE_MS : 0;
    const reaction = computerReaction();
    const at = reaction.falseStart
      ? lead + 300 + Math.floor(Math.random() * Math.max(state.delayMs - 500, 100))
      : lead + state.delayMs + reaction.ms;
    const thisRound = state.roundId;

    computerTimer.current = setTimeout(() => {
      if (stateRef.current?.roundId !== thisRound) return;
      const result: ReactionResult = {
        roundId: thisRound,
        ms: reaction.falseStart ? null : reaction.ms,
        falseStart: reaction.falseStart,
      };
      updateRoom(roomId, { [`gameState.results.${compKey}`]: result }).catch((err: any) =>
        console.error('Computer reaction error:', err)
      );
    }, at);

    return () => {
      if (computerTimer.current) clearTimeout(computerTimer.current);
      computerTimer.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundId, status, hasComputer, isController, roomId]);

  const handleReact = useCallback(() => {
    const p = phaseRef.current;
    if (p === 'ready') {
      submitResult({ ms: null, falseStart: true });
    } else if (p === 'go') {
      submitResult({ ms: Math.round(performance.now() - goTimeRef.current), falseStart: false });
    }
  }, [submitResult]);

  // Space bar works too
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      if (phaseRef.current === 'ready' || phaseRef.current === 'go') {
        e.preventDefault();
        handleReact();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleReact]);

  useEffect(
    () => () => {
      clearRoundTimers();
      if (computerTimer.current) clearTimeout(computerTimer.current);
    },
    []
  );

  const handlePlayAgain = async () => {
    if (isResetting) return;
    setIsResetting(true);
    try {
      await updateRoom(roomId, { gameState: createInitialState(), status: 'playing', winner: null });
    } catch (err: any) {
      setError(err.message || 'Failed to start a new match');
    } finally {
      setIsResetting(false);
    }
  };

  if (!room || !myKey || !opponentKey) {
    return (
      <div className="text-center py-8">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-gaming-purple mx-auto mb-4"></div>
        <p className="text-gray-400">Loading game...</p>
      </div>
    );
  }

  if (room.status === 'waiting') {
    return (
      <div className="text-center py-8">
        <p className="text-gray-400">Waiting for an opponent to join...</p>
      </div>
    );
  }

  if (!gs) {
    return (
      <div className="text-center py-8">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-gaming-purple mx-auto mb-4"></div>
        <p className="text-gray-400">Starting match...</p>
      </div>
    );
  }

  const nameOf = (key: PlayerKey) => {
    const p = room.players[key === 'p0' ? 0 : 1];
    if (!p) return 'Opponent';
    if (p.isComputer) return 'Computer';
    return p.name || p.email?.split('@')[0] || 'Player';
  };
  const myName = 'You';
  const opponentName = nameOf(opponentKey);
  const lastRound = gs.history[gs.history.length - 1];
  const opponentSubmitted = gs.results[opponentKey]?.roundId === gs.roundId;

  const roundOutcomeText = (winner: PlayerKey | null) =>
    winner === null ? 'No point this round' : winner === myKey ? 'You win the round!' : `${opponentName} wins the round`;

  const zone = (() => {
    switch (phase) {
      case 'ready':
        return {
          cls: 'bg-red-600 hover:bg-red-600 cursor-pointer',
          title: 'Wait for green...',
          sub: 'Clicking now is a false start',
        };
      case 'go':
        return { cls: 'bg-green-500 cursor-pointer', title: 'CLICK!', sub: 'Tap, click or press Space' };
      case 'result':
        return lastRound
          ? {
              cls: 'bg-gray-800',
              title: roundOutcomeText(lastRound.winner),
              sub: `You: ${describeResult(lastRound[myKey])}  ·  ${opponentName}: ${describeResult(lastRound[opponentKey])}`,
            }
          : { cls: 'bg-gray-800', title: 'Get ready', sub: '' };
      case 'submitted':
        return {
          cls: 'bg-gray-800',
          title: myLastResult?.falseStart
            ? 'False start!'
            : myLastResult?.ms == null
            ? 'Too slow!'
            : `${myLastResult.ms} ms`,
          sub: opponentSubmitted ? 'Scoring round...' : `Waiting for ${opponentName}...`,
        };
      default:
        return { cls: 'bg-gray-800', title: 'Get ready', sub: '' };
    }
  })();

  const matchWinnerKey: PlayerKey | null =
    room.status === 'finished' ? (room.winner === 'X' ? 'p0' : room.winner === 'O' ? 'p1' : null) : null;

  const validTimes = (key: PlayerKey) =>
    gs.history.map(h => h[key]).filter(r => !r.falseStart && r.ms !== null).map(r => r.ms as number);
  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const fastest = (xs: number[]) => (xs.length ? Math.min(...xs) : null);

  return (
    <div className="w-full max-w-2xl mx-auto">
      {error && (
        <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded-lg text-sm mb-4">
          {error}
        </div>
      )}

      {/* Scoreboard */}
      <div className="grid grid-cols-3 items-center bg-gray-800/60 rounded-lg p-4 mb-4 text-center">
        <div>
          <p className="text-gray-400 text-xs sm:text-sm">{myName}</p>
          <p className="text-3xl font-bold text-white">{gs.scores[myKey]}</p>
        </div>
        <div>
          <p className="text-gray-400 text-xs uppercase tracking-wide">
            {room.status === 'finished' ? 'Final' : `Round ${gs.round}`}
          </p>
          <p className="text-gray-500 text-xs mt-1">First to {gs.targetWins}</p>
        </div>
        <div>
          <p className="text-gray-400 text-xs sm:text-sm truncate">{opponentName}</p>
          <p className="text-3xl font-bold text-white">{gs.scores[opponentKey]}</p>
        </div>
      </div>

      {room.status === 'finished' ? (
        <div className="bg-gray-800 rounded-lg p-6 text-center mb-4">
          <p className="text-2xl font-bold text-white mb-1">
            {matchWinnerKey === myKey ? 'You win the match! 🏆' : `${opponentName} wins the match`}
          </p>
          <p className="text-gray-400 text-sm">
            Your average: {avg(validTimes(myKey)) ?? '—'} ms · fastest: {fastest(validTimes(myKey)) ?? '—'} ms
          </p>
        </div>
      ) : (
        <button
          type="button"
          onPointerDown={handleReact}
          className={`w-full h-64 sm:h-72 rounded-xl flex flex-col items-center justify-center select-none transition-colors duration-75 touch-manipulation ${zone.cls}`}
        >
          <span className="text-3xl sm:text-4xl font-extrabold text-white">{zone.title}</span>
          {zone.sub && <span className="text-white/80 text-sm mt-3 px-4">{zone.sub}</span>}
          {phase === 'submitted' && newBest && (
            <span className="text-yellow-300 text-sm font-semibold mt-2">New personal best!</span>
          )}
        </button>
      )}

      <p className="text-center text-gray-500 text-xs mt-3">
        Your personal best: {bestMs !== undefined ? `${bestMs} ms` : '—'}
      </p>

      {/* Round history */}
      {gs.history.length > 0 && (
        <div className="mt-6">
          <h3 className="text-sm font-semibold text-gray-300 mb-2">Rounds</h3>
          <div className="bg-gray-800/60 rounded-lg overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-gray-400 text-xs">
                  <th className="py-2 px-3 text-left">#</th>
                  <th className="py-2 px-3 text-left">You</th>
                  <th className="py-2 px-3 text-left truncate">{opponentName}</th>
                  <th className="py-2 px-3 text-left">Point</th>
                </tr>
              </thead>
              <tbody>
                {gs.history.map(h => (
                  <tr key={h.round} className="border-t border-gray-700 text-gray-200">
                    <td className="py-2 px-3">{h.round}</td>
                    <td className={`py-2 px-3 ${h.winner === myKey ? 'text-green-400 font-semibold' : ''}`}>
                      {describeResult(h[myKey])}
                    </td>
                    <td className={`py-2 px-3 ${h.winner === opponentKey ? 'text-green-400 font-semibold' : ''}`}>
                      {describeResult(h[opponentKey])}
                    </td>
                    <td className="py-2 px-3 text-gray-400">
                      {h.winner === null ? '—' : h.winner === myKey ? 'You' : opponentName}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {room.status === 'finished' && (
        <div className="text-center mt-6">
          <button
            onClick={handlePlayAgain}
            disabled={isResetting}
            className="px-6 py-3 bg-gaming-purple hover:bg-gaming-purple/90 text-white font-bold rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isResetting ? 'Starting...' : 'Play Again'}
          </button>
          <p className="text-gray-400 text-sm mt-2">Starts a new match for both players</p>
        </div>
      )}

      <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 mt-6">
        <h3 className="text-sm font-bold text-white mb-1">How to play</h3>
        <p className="text-gray-400 text-sm">
          Wait while the box is red. The moment it turns green, click, tap or press Space. Fastest reaction
          wins the round; clicking early is a false start and loses it. First to {gs.targetWins} round wins takes the match.
        </p>
      </div>
    </div>
  );
}
