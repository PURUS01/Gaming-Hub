'use client';

import { useState, useEffect, useRef } from 'react';
import { useAuth } from '@/components/auth/AuthProvider';
import { updateRoom, subscribeToRoom } from '@/lib/firebase/firestore';
import {
  createInitialState,
  resolveRound,
  computerChoice,
  playerKey,
  winnerSymbol,
  CHOICES,
  CHOICE_EMOJI,
  CHOICE_LABEL,
  REVEAL_MS,
  type Choice,
  type Pick,
  type PlayerKey,
  type RpsGameState,
} from '@/lib/games/rockPaperScissors';
import { GameRoom } from '@/types';

interface OnlineRockPaperScissorsGameProps {
  gameId: string;
  roomId: string;
}

type Phase = 'loading' | 'result' | 'choose' | 'chosen' | 'finished';

export default function OnlineRockPaperScissorsGame({ roomId }: OnlineRockPaperScissorsGameProps) {
  const { user } = useAuth();
  const [room, setRoom] = useState<GameRoom | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [myChoice, setMyChoice] = useState<Choice | null>(null);
  const [error, setError] = useState('');
  const [isResetting, setIsResetting] = useState(false);

  const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const computerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateRef = useRef<RpsGameState | null>(null);
  const submittedRoundRef = useRef<string | null>(null);
  const resolvedRoundRef = useRef<string | null>(null);
  const initRequestedRef = useRef(false);

  const gs: RpsGameState | null = room?.gameState?.roundId ? (room.gameState as RpsGameState) : null;
  stateRef.current = gs;

  const myIndex = room && user ? room.players.findIndex(p => p.uid === user.uid) : -1;
  const myKey: PlayerKey | null = myIndex === 0 || myIndex === 1 ? playerKey(myIndex) : null;
  const opponentKey: PlayerKey | null = myKey ? (myKey === 'p0' ? 'p1' : 'p0') : null;
  // players[0] is always the human host; their client scores rounds and plays the computer.
  const isController = myIndex === 0;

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

  // Local round flow: reveal the previous round's hands, then let the player choose
  const roundId = gs?.roundId;
  const status = room?.status;
  useEffect(() => {
    if (revealTimer.current) clearTimeout(revealTimer.current);
    revealTimer.current = null;
    const state = stateRef.current;
    if (!state || !myKey) return;

    if (status === 'finished') {
      setPhase('finished');
      return;
    }
    if (status !== 'playing') return;

    const existing = state.picks[myKey];
    if (existing && existing.roundId === state.roundId) {
      submittedRoundRef.current = state.roundId;
      setMyChoice(existing.choice);
      setPhase('chosen');
      return;
    }

    setMyChoice(null);
    if (state.history.length > 0) {
      setPhase('result');
      revealTimer.current = setTimeout(() => setPhase('choose'), REVEAL_MS);
    } else {
      setPhase('choose');
    }

    return () => {
      if (revealTimer.current) clearTimeout(revealTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundId, status, myKey]);

  // Host: score the round once both picks are in
  useEffect(() => {
    if (!gs || !isController || room?.status !== 'playing') return;
    const { p0, p1 } = gs.picks;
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

  // Host: make the computer's pick for each round
  const hasComputer = !!room?.hasComputer;
  useEffect(() => {
    if (computerTimer.current) clearTimeout(computerTimer.current);
    computerTimer.current = null;
    const state = stateRef.current;
    if (!state || !hasComputer || !isController || status !== 'playing') return;

    const computerIndex = room?.players.findIndex(p => p.isComputer) ?? -1;
    if (computerIndex !== 0 && computerIndex !== 1) return;
    const compKey = playerKey(computerIndex);
    if (state.picks[compKey]?.roundId === state.roundId) return;

    const humanKey: PlayerKey = compKey === 'p0' ? 'p1' : 'p0';
    const thisRound = state.roundId;
    const lead = state.history.length > 0 ? REVEAL_MS : 0;
    const thinking = 600 + Math.floor(Math.random() * 900);

    computerTimer.current = setTimeout(() => {
      const current = stateRef.current;
      if (current?.roundId !== thisRound) return;
      const pick: Pick = { roundId: thisRound, choice: computerChoice(current.history, humanKey) };
      updateRoom(roomId, { [`gameState.picks.${compKey}`]: pick }).catch((err: any) =>
        console.error('Computer pick error:', err)
      );
    }, lead + thinking);

    return () => {
      if (computerTimer.current) clearTimeout(computerTimer.current);
      computerTimer.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundId, status, hasComputer, isController, roomId]);

  const handleChoose = async (choice: Choice) => {
    const state = stateRef.current;
    if (!state || !myKey || phase !== 'choose') return;
    if (submittedRoundRef.current === state.roundId) return;
    submittedRoundRef.current = state.roundId;
    setMyChoice(choice);
    setPhase('chosen');

    try {
      const pick: Pick = { roundId: state.roundId, choice };
      await updateRoom(roomId, { [`gameState.picks.${myKey}`]: pick });
    } catch (err: any) {
      submittedRoundRef.current = null;
      setPhase('choose');
      setError(err.message || 'Failed to send your choice');
    }
  };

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

  const opponent = room.players[opponentKey === 'p0' ? 0 : 1];
  const opponentName = opponent?.isComputer
    ? 'Computer'
    : opponent?.name || opponent?.email?.split('@')[0] || 'Opponent';
  const opponentPicked = gs.picks[opponentKey]?.roundId === gs.roundId;
  const lastRound = gs.history[gs.history.length - 1];
  const showReveal = (phase === 'result' || phase === 'finished') && !!lastRound;

  const matchWinnerKey: PlayerKey | null =
    room.status === 'finished' ? (room.winner === 'X' ? 'p0' : room.winner === 'O' ? 'p1' : null) : null;

  const roundOutcomeText = (winner: PlayerKey | null) =>
    winner === null ? "It's a tie!" : winner === myKey ? 'You win the round!' : `${opponentName} wins the round`;

  const Hand = ({ label, choice, highlight }: { label: string; choice: Choice | null; highlight?: boolean }) => (
    <div className="flex flex-col items-center">
      <p className="text-gray-400 text-xs sm:text-sm mb-2 truncate max-w-[8rem]">{label}</p>
      <div
        className={`w-24 h-24 sm:w-28 sm:h-28 rounded-2xl flex items-center justify-center text-5xl sm:text-6xl ${
          highlight ? 'bg-green-500/20 ring-2 ring-green-500' : 'bg-gray-800'
        }`}
      >
        {choice ? CHOICE_EMOJI[choice] : '❔'}
      </div>
      <p className="text-gray-300 text-sm mt-2">{choice ? CHOICE_LABEL[choice] : ' '}</p>
    </div>
  );

  return (
    <div className="w-full max-w-2xl mx-auto">
      {error && (
        <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded-lg text-sm mb-4">
          {error}
        </div>
      )}

      {/* Scoreboard */}
      <div className="grid grid-cols-3 items-center bg-gray-800/60 rounded-lg p-4 mb-6 text-center">
        <div>
          <p className="text-gray-400 text-xs sm:text-sm">You</p>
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

      {/* Hands */}
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6">
        {showReveal ? (
          <>
            <div className="flex items-center justify-center gap-6 sm:gap-10">
              <Hand label="You" choice={lastRound[myKey]} highlight={lastRound.winner === myKey} />
              <span className="text-gray-500 font-bold">VS</span>
              <Hand label={opponentName} choice={lastRound[opponentKey]} highlight={lastRound.winner === opponentKey} />
            </div>
            <p className="text-center text-xl font-bold text-white mt-6">
              {phase === 'finished'
                ? matchWinnerKey === myKey
                  ? 'You win the match! 🏆'
                  : `${opponentName} wins the match`
                : roundOutcomeText(lastRound.winner)}
            </p>
          </>
        ) : (
          <>
            <div className="flex items-center justify-center gap-6 sm:gap-10">
              <Hand label="You" choice={myChoice} />
              <span className="text-gray-500 font-bold">VS</span>
              <Hand label={opponentName} choice={null} />
            </div>
            <p className="text-center text-gray-300 mt-6">
              {phase === 'chosen'
                ? opponentPicked
                  ? 'Revealing...'
                  : `Waiting for ${opponentName} to choose...`
                : opponentPicked
                ? `${opponentName} has chosen. Your move!`
                : 'Make your choice'}
            </p>
          </>
        )}
      </div>

      {/* Choice buttons */}
      {room.status === 'playing' && (
        <div className="grid grid-cols-3 gap-3 mb-6">
          {CHOICES.map(choice => {
            const selected = myChoice === choice && phase === 'chosen';
            return (
              <button
                key={choice}
                onClick={() => handleChoose(choice)}
                disabled={phase !== 'choose'}
                className={`flex flex-col items-center justify-center py-4 rounded-xl border transition-all ${
                  selected
                    ? 'bg-gaming-purple border-gaming-purple text-white'
                    : phase === 'choose'
                    ? 'bg-gray-800 border-gray-700 text-white hover:bg-gray-700 hover:-translate-y-0.5'
                    : 'bg-gray-800 border-gray-800 text-gray-500 cursor-not-allowed'
                }`}
              >
                <span className="text-4xl">{CHOICE_EMOJI[choice]}</span>
                <span className="text-sm font-semibold mt-1">{CHOICE_LABEL[choice]}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Round history */}
      {gs.history.length > 0 && (
        <div className="mb-6">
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
                      {CHOICE_EMOJI[h[myKey]]} {CHOICE_LABEL[h[myKey]]}
                    </td>
                    <td className={`py-2 px-3 ${h.winner === opponentKey ? 'text-green-400 font-semibold' : ''}`}>
                      {CHOICE_EMOJI[h[opponentKey]]} {CHOICE_LABEL[h[opponentKey]]}
                    </td>
                    <td className="py-2 px-3 text-gray-400">
                      {h.winner === null ? 'Tie' : h.winner === myKey ? 'You' : opponentName}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {room.status === 'finished' && (
        <div className="text-center mb-6">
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

      <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
        <h3 className="text-sm font-bold text-white mb-1">How to play</h3>
        <p className="text-gray-400 text-sm">
          Both players pick in secret, then the hands are revealed together. Rock beats Scissors, Scissors
          beats Paper, Paper beats Rock. A tie scores nothing. First to {gs.targetWins} round wins takes the match.
        </p>
      </div>
    </div>
  );
}
