'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '@/components/auth/AuthProvider';
import { updateRoom, subscribeToRoom } from '@/lib/firebase/firestore';
import { getGameStats, updateBestScore } from '@/lib/storage';
import {
  createInitialState,
  correctPrefixLength,
  calcWpm,
  calcAccuracy,
  rankPlayers,
  playerKey,
  COUNTDOWN_MS,
  PROGRESS_INTERVAL_MS,
  HOST_GRACE_MS,
  type PlayerKey,
  type Progress,
  type TypingRaceState,
} from '@/lib/games/typingRace';
import { GameRoom } from '@/types';

interface TypingRaceGameProps {
  gameId: string;
  roomId: string;
}

type Phase = 'loading' | 'countdown' | 'racing' | 'done' | 'finished';

const MAX_UNFIXED_ERRORS = 8;

const formatTime = (ms: number | null) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)}s`);

export default function TypingRaceGame({ gameId, roomId }: TypingRaceGameProps) {
  const { user } = useAuth();
  const [room, setRoom] = useState<GameRoom | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [countdown, setCountdown] = useState(3);
  const [typed, setTyped] = useState('');
  const [liveWpm, setLiveWpm] = useState(0);
  const [timeLeft, setTimeLeft] = useState(0);
  const [newBest, setNewBest] = useState(false);
  const [bestWpm, setBestWpm] = useState<number | undefined>(undefined);
  const [error, setError] = useState('');
  const [isResetting, setIsResetting] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const raceTimers = useRef<(ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>)[]>([]);
  const hostTimers = useRef<(ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>)[]>([]);
  const stateRef = useRef<TypingRaceState | null>(null);
  const roomRef = useRef<GameRoom | null>(null);
  const phaseRef = useRef<Phase>('loading');
  const typedRef = useRef('');
  const keystrokes = useRef({ total: 0, correct: 0 });
  const startTimeRef = useRef(0);
  const lastSentCharsRef = useRef(-1);
  const doneRaceRef = useRef<string | null>(null);
  const resolvedRaceRef = useRef<string | null>(null);
  const initRequestedRef = useRef(false);

  const gs: TypingRaceState | null = room?.gameState?.raceId ? (room.gameState as TypingRaceState) : null;
  stateRef.current = gs;
  roomRef.current = room;

  const myIndex = room && user ? room.players.findIndex(p => p.uid === user.uid) : -1;
  const myKey: PlayerKey | null = myIndex >= 0 ? playerKey(myIndex) : null;
  // players[0] is always the human host; their client ends the race.
  const isController = myIndex === 0;
  // Played alone (the lobby's Play button), Typing Race is solo practice: the room's
  // computer player is ignored and there is no opponent or winner.
  const isPractice = !!room?.hasComputer;

  const changePhase = (p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  };

  const clearTimers = (timers: typeof raceTimers) => {
    timers.current.forEach(t => {
      clearTimeout(t as ReturnType<typeof setTimeout>);
      clearInterval(t as ReturnType<typeof setInterval>);
    });
    timers.current = [];
  };

  useEffect(() => {
    setBestWpm(getGameStats(gameId).bestScore);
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

  // Host sets up the race once it has started
  useEffect(() => {
    if (!room || !isController || room.status !== 'playing' || gs) return;
    if (initRequestedRef.current) return;
    initRequestedRef.current = true;
    updateRoom(roomId, { gameState: createInitialState(), winner: null })
      .catch((err: any) => setError(err.message || 'Failed to start the race'))
      .finally(() => {
        initRequestedRef.current = false;
      });
  }, [room, isController, gs, roomId]);

  const buildProgress = useCallback((finished: boolean, done: boolean): Progress | null => {
    const state = stateRef.current;
    if (!state) return null;
    const elapsed = performance.now() - startTimeRef.current;
    const chars = correctPrefixLength(typedRef.current, state.passage);
    return {
      raceId: state.raceId,
      chars,
      wpm: calcWpm(chars, elapsed),
      accuracy: calcAccuracy(keystrokes.current.correct, keystrokes.current.total),
      finished,
      done,
      timeMs: finished ? Math.round(elapsed) : null,
    };
  }, []);

  const sendProgress = useCallback(
    async (progress: Progress) => {
      if (!myKey) return;
      try {
        await updateRoom(roomId, { [`gameState.progress.${myKey}`]: progress });
      } catch (err: any) {
        setError(err.message || 'Failed to send your progress');
      }
    },
    [myKey, roomId]
  );

  const endMyRace = useCallback(
    (finished: boolean) => {
      const state = stateRef.current;
      if (!state || doneRaceRef.current === state.raceId) return;
      doneRaceRef.current = state.raceId;
      clearTimers(raceTimers);

      const progress = buildProgress(finished, true);
      if (!progress) return;
      setLiveWpm(progress.wpm);
      changePhase('done');

      if (finished) {
        const isBest = updateBestScore(gameId, progress.wpm, 'highest');
        setNewBest(isBest);
        if (isBest) setBestWpm(progress.wpm);
      }
      sendProgress(progress);
    },
    [buildProgress, sendProgress, gameId]
  );

  // Local race flow: countdown -> typing -> done (finished or out of time)
  const raceId = gs?.raceId;
  const status = room?.status;
  useEffect(() => {
    clearTimers(raceTimers);
    const state = stateRef.current;
    if (!state || !myKey) return;

    if (status === 'finished') {
      changePhase('finished');
      return;
    }
    if (status !== 'playing') return;

    const existing = state.progress[myKey];
    if (existing && existing.raceId === state.raceId && existing.done) {
      doneRaceRef.current = state.raceId;
      setLiveWpm(existing.wpm);
      changePhase('done');
      return;
    }

    typedRef.current = '';
    setTyped('');
    keystrokes.current = { total: 0, correct: 0 };
    lastSentCharsRef.current = -1;
    setLiveWpm(0);
    setNewBest(false);
    setTimeLeft(Math.round(state.timeLimitMs / 1000));
    setCountdown(Math.ceil(COUNTDOWN_MS / 1000));
    changePhase('countdown');

    const countdownStart = performance.now();
    raceTimers.current.push(
      setInterval(() => {
        const left = Math.ceil((COUNTDOWN_MS - (performance.now() - countdownStart)) / 1000);
        setCountdown(Math.max(left, 1));
      }, 200)
    );

    raceTimers.current.push(
      setTimeout(() => {
        clearTimers(raceTimers);
        startTimeRef.current = performance.now();
        changePhase('racing');
        setTimeout(() => inputRef.current?.focus(), 0);

        // Send progress and refresh the clock while typing
        raceTimers.current.push(
          setInterval(() => {
            const elapsed = performance.now() - startTimeRef.current;
            setTimeLeft(Math.max(0, Math.ceil((state.timeLimitMs - elapsed) / 1000)));
            const progress = buildProgress(false, false);
            if (!progress) return;
            setLiveWpm(progress.wpm);
            if (progress.chars !== lastSentCharsRef.current) {
              lastSentCharsRef.current = progress.chars;
              sendProgress(progress);
            }
          }, PROGRESS_INTERVAL_MS)
        );

        raceTimers.current.push(setTimeout(() => endMyRace(false), state.timeLimitMs));
      }, COUNTDOWN_MS)
    );

    return () => clearTimers(raceTimers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raceId, status, myKey]);

  const finishRace = useCallback(() => {
    const state = stateRef.current;
    const currentRoom = roomRef.current;
    if (!state || !currentRoom || resolvedRaceRef.current === state.raceId) return;
    resolvedRaceRef.current = state.raceId;
    clearTimers(hostTimers);

    const standings = rankPlayers(
      currentRoom.players.map(p => ({
        uid: p.uid,
        name: p.name || p.email?.split('@')[0] || 'Player',
        isComputer: p.isComputer,
      })),
      state.progress,
      state.raceId
    );
    updateRoom(roomId, {
      'gameState.standings': standings,
      status: 'finished',
      winner: currentRoom.hasComputer ? null : standings[0]?.uid ?? null,
    }).catch((err: any) => {
      resolvedRaceRef.current = null;
      setError(err.message || 'Failed to end the race');
    });
  }, [roomId]);

  // Host: end the race when everyone is done
  useEffect(() => {
    if (!gs || !room || !isController || room.status !== 'playing') return;
    const allDone = room.players.every((p, i) => {
      if (p.isComputer) return true;
      const pr = gs.progress[playerKey(i)];
      return pr?.raceId === gs.raceId && pr.done;
    });
    if (allDone) finishRace();
  }, [gs, room, isController, finishRace]);

  // Host: safety net in case someone drops out mid-race
  useEffect(() => {
    clearTimers(hostTimers);
    const state = stateRef.current;
    if (!state || !isController || status !== 'playing') return;
    const thisRace = state.raceId;

    hostTimers.current.push(
      setTimeout(() => {
        if (stateRef.current?.raceId === thisRace) finishRace();
      }, COUNTDOWN_MS + state.timeLimitMs + HOST_GRACE_MS)
    );

    return () => clearTimers(hostTimers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raceId, status, isController, finishRace]);

  useEffect(
    () => () => {
      clearTimers(raceTimers);
      clearTimers(hostTimers);
    },
    []
  );

  const handleInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const state = stateRef.current;
    if (!state || phaseRef.current !== 'racing') return;
    const value = e.target.value;
    if (value.length > state.passage.length) return;

    const prev = typedRef.current;
    // Stop running far ahead of an uncorrected mistake
    if (value.length > prev.length && value.length - correctPrefixLength(value, state.passage) > MAX_UNFIXED_ERRORS) {
      return;
    }
    if (value.length > prev.length) {
      for (let i = prev.length; i < value.length; i++) {
        keystrokes.current.total += 1;
        if (value[i] === state.passage[i]) keystrokes.current.correct += 1;
      }
    }
    typedRef.current = value;
    setTyped(value);

    if (value === state.passage) endMyRace(true);
  };

  const handlePlayAgain = async () => {
    if (isResetting) return;
    setIsResetting(true);
    try {
      await updateRoom(roomId, { gameState: createInitialState(), status: 'playing', winner: null });
    } catch (err: any) {
      setError(err.message || 'Failed to start a new race');
    } finally {
      setIsResetting(false);
    }
  };

  if (!room || !myKey) {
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
        <p className="text-gray-400">Waiting for the race to start...</p>
      </div>
    );
  }

  if (!gs) {
    return (
      <div className="text-center py-8">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-gaming-purple mx-auto mb-4"></div>
        <p className="text-gray-400">Setting up the race...</p>
      </div>
    );
  }

  const passage = gs.passage;
  const correctChars = correctPrefixLength(typed, passage);
  const nameOf = (i: number) => {
    const p = room.players[i];
    if (!p) return 'Player';
    if (p.uid === user?.uid) return 'You';
    if (p.isComputer) return 'Computer';
    return p.name || p.email?.split('@')[0] || 'Player';
  };

  const lanes = room.players.flatMap((p, i) => {
    if (p.isComputer) return [];
    const key = playerKey(i);
    const pr = gs.progress[key]?.raceId === gs.raceId ? gs.progress[key] : undefined;
    const isMe = key === myKey;
    const chars = isMe && phase === 'racing' ? correctChars : pr?.chars ?? 0;
    return [{
      key,
      name: nameOf(i),
      isMe,
      pct: Math.min(100, Math.round((chars / passage.length) * 100)),
      wpm: isMe && phase === 'racing' ? liveWpm : pr?.wpm ?? 0,
      finished: !!pr?.finished,
      done: !!pr?.done,
    }];
  });

  const standings = gs.standings;
  const winnerIsMe = room.status === 'finished' && room.winner === user?.uid;
  const everyoneElseDone = lanes.filter(l => !l.isMe).every(l => l.done);

  return (
    <div className="w-full max-w-3xl mx-auto">
      {error && (
        <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded-lg text-sm mb-4">
          {error}
        </div>
      )}

      {/* Race track */}
      <div className="bg-gray-800/60 rounded-lg p-4 mb-4 space-y-3">
        {lanes.map(lane => (
          <div key={lane.key}>
            <div className="flex justify-between text-xs sm:text-sm mb-1">
              <span className={lane.isMe ? 'text-white font-semibold' : 'text-gray-300'}>
                {lane.name}
                {lane.finished && ' 🏁'}
                {lane.done && !lane.finished && ' ⏱️'}
              </span>
              <span className="text-gray-400">{lane.wpm} WPM</span>
            </div>
            <div className="h-3 bg-gray-700 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  lane.isMe ? 'bg-gaming-purple' : 'bg-blue-500'
                }`}
                style={{ width: `${lane.pct}%` }}
              />
            </div>
          </div>
        ))}
      </div>

      {room.status === 'finished' && standings && isPractice ? (
        (() => {
          const me = standings.find(s => s.uid === user?.uid);
          return (
            <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6 text-center">
              <p className="text-2xl font-bold text-white mb-1">
                {me?.finished ? 'Practice complete! ✍️' : "Time's up!"}
              </p>
              {newBest && <p className="text-yellow-300 text-sm font-semibold mb-2">New personal best!</p>}
              <div className="grid grid-cols-3 gap-3 my-6">
                <div className="bg-gray-800/60 rounded-lg p-3">
                  <p className="text-gray-400 text-xs">Speed</p>
                  <p className="text-2xl font-bold text-white">{me?.wpm ?? 0}</p>
                  <p className="text-gray-500 text-xs">WPM</p>
                </div>
                <div className="bg-gray-800/60 rounded-lg p-3">
                  <p className="text-gray-400 text-xs">Accuracy</p>
                  <p className="text-2xl font-bold text-white">{me?.accuracy ?? 0}%</p>
                  <p className="text-gray-500 text-xs">correct keystrokes</p>
                </div>
                <div className="bg-gray-800/60 rounded-lg p-3">
                  <p className="text-gray-400 text-xs">{me?.finished ? 'Time' : 'Completed'}</p>
                  <p className="text-2xl font-bold text-white">
                    {me?.finished ? formatTime(me.timeMs) : `${Math.round(((me?.chars ?? 0) / passage.length) * 100)}%`}
                  </p>
                  <p className="text-gray-500 text-xs">{me?.finished ? 'to finish' : 'of the passage'}</p>
                </div>
              </div>
              <button
                onClick={handlePlayAgain}
                disabled={isResetting}
                className="px-6 py-3 bg-gaming-purple hover:bg-gaming-purple/90 text-white font-bold rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isResetting ? 'Starting...' : 'Practice Again'}
              </button>
              <p className="text-gray-400 text-sm mt-2">You&apos;ll get a new passage</p>
            </div>
          );
        })()
      ) : room.status === 'finished' && standings ? (
        <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6">
          <p className="text-2xl font-bold text-white text-center mb-4">
            {winnerIsMe ? 'You won the race! 🏆' : `${standings[0]?.uid === user?.uid ? 'You' : standings[0]?.name} won the race`}
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-gray-400 text-xs">
                <th className="py-2 px-2 text-left">Place</th>
                <th className="py-2 px-2 text-left">Player</th>
                <th className="py-2 px-2 text-left">Time</th>
                <th className="py-2 px-2 text-left">WPM</th>
                <th className="py-2 px-2 text-left">Accuracy</th>
              </tr>
            </thead>
            <tbody>
              {standings.map((s, i) => (
                <tr
                  key={s.uid}
                  className={`border-t border-gray-800 ${s.uid === user?.uid ? 'text-white font-semibold' : 'text-gray-300'}`}
                >
                  <td className="py-2 px-2">{['🥇', '🥈', '🥉'][i] ?? i + 1}</td>
                  <td className="py-2 px-2">{s.uid === user?.uid ? 'You' : s.name}</td>
                  <td className="py-2 px-2">
                    {s.finished ? formatTime(s.timeMs) : `${Math.round((s.chars / passage.length) * 100)}% done`}
                  </td>
                  <td className="py-2 px-2">{s.wpm}</td>
                  <td className="py-2 px-2">{s.accuracy}%</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="text-center mt-6">
            <button
              onClick={handlePlayAgain}
              disabled={isResetting}
              className="px-6 py-3 bg-gaming-purple hover:bg-gaming-purple/90 text-white font-bold rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isResetting ? 'Starting...' : 'Race Again'}
            </button>
            <p className="text-gray-400 text-sm mt-2">Starts a new race for everyone in the room</p>
          </div>
        </div>
      ) : (
        <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 sm:p-6 mb-6">
          <div className="flex justify-between items-center mb-4 text-sm">
            <span className="text-gray-400">
              {phase === 'racing' ? `Time left: ${timeLeft}s` : phase === 'countdown' ? 'Get ready...' : 'Race over for you'}
            </span>
            <span className="text-white font-semibold">{liveWpm} WPM</span>
          </div>

          {phase === 'countdown' ? (
            <div className="h-40 flex flex-col items-center justify-center">
              <p className="text-6xl font-extrabold text-white">{countdown}</p>
              <p className="text-gray-400 text-sm mt-2">Race starts soon</p>
            </div>
          ) : (
            <p
              className="font-mono text-base sm:text-lg leading-relaxed bg-gray-800/60 rounded-lg p-4 select-none cursor-text"
              onClick={() => inputRef.current?.focus()}
            >
              {passage.split('').map((ch, i) => {
                let cls = 'text-gray-500';
                if (i < correctChars) cls = 'text-green-400';
                else if (i < typed.length) cls = 'text-white bg-red-500/70 rounded-sm';
                else if (i === typed.length && phase === 'racing') cls = 'text-gray-200 underline decoration-gaming-purple decoration-2';
                return (
                  <span key={i} className={cls}>
                    {ch}
                  </span>
                );
              })}
            </p>
          )}

          {phase === 'racing' && (
            <input
              ref={inputRef}
              value={typed}
              onChange={handleInput}
              onPaste={e => e.preventDefault()}
              onDrop={e => e.preventDefault()}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="Start typing here..."
              className="mt-4 w-full bg-gray-800 border border-gray-700 focus:border-gaming-purple rounded-lg px-4 py-3 text-white font-mono outline-none"
            />
          )}

          {phase === 'done' && (
            <div className="mt-4 text-center">
              <p className="text-white font-semibold">
                {gs.progress[myKey]?.finished ? 'Finished! ' : 'Time is up. '}
                {liveWpm} WPM
              </p>
              {newBest && <p className="text-yellow-300 text-sm font-semibold mt-1">New personal best!</p>}
              <p className="text-gray-400 text-sm mt-1">
                {isPractice || everyoneElseDone ? 'Calculating results...' : 'Waiting for the other racers...'}
              </p>
            </div>
          )}
        </div>
      )}

      <p className="text-center text-gray-500 text-xs mb-6">
        Your best: {bestWpm !== undefined ? `${bestWpm} WPM` : '—'}
      </p>

      <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
        <h3 className="text-sm font-bold text-white mb-1">How to play</h3>
        <p className="text-gray-400 text-sm">
          When the countdown ends, type the passage exactly as shown. Mistakes turn red; fix them with
          Backspace to keep going.{' '}
          {isPractice
            ? 'Aim for both speed and accuracy, then try to beat your best WPM.'
            : 'The first to finish wins; if time runs out, whoever got furthest ranks higher.'}{' '}
          You have {Math.round(gs.timeLimitMs / 1000)} seconds.
        </p>
      </div>
    </div>
  );
}
