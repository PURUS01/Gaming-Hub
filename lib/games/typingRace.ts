// Typing Race: pure game logic shared by the room component.
// Each player's time is measured on their own device from the moment the race
// starts on *their* screen, so network latency does not decide the result.

import { getRandomPassage } from './typingPassages';

export type PlayerKey = 'p0' | 'p1' | 'p2' | 'p3';

export type Progress = {
  raceId: string;
  chars: number; // correctly typed characters from the start of the passage
  wpm: number;
  accuracy: number; // 0-100
  finished: boolean; // typed the whole passage
  done: boolean; // finished, or ran out of time
  timeMs: number | null; // time to finish, when finished
};

export type Standing = {
  key: PlayerKey;
  uid: string;
  name: string;
  finished: boolean;
  timeMs: number | null;
  wpm: number;
  accuracy: number;
  chars: number;
};

export type TypingRaceState = {
  raceId: string;
  passage: string;
  progress: Partial<Record<PlayerKey, Progress>>;
  standings: Standing[] | null; // set when the race is over
  timeLimitMs: number;
};

export const COUNTDOWN_MS = 3000;
export const TIME_LIMIT_MS = 120000;
export const PROGRESS_INTERVAL_MS = 700; // how often progress is sent while typing
// If a player drops out mid-race, the host ends the race this long after the time limit.
export const HOST_GRACE_MS = 6000;

export const playerKey = (index: number): PlayerKey => `p${index}` as PlayerKey;

const newRaceId = () => Math.random().toString(36).slice(2, 10);

export function createInitialState(): TypingRaceState {
  return {
    raceId: newRaceId(),
    passage: getRandomPassage(),
    progress: {},
    standings: null,
    timeLimitMs: TIME_LIMIT_MS,
  };
}

// Number of characters matching the passage from the start.
export function correctPrefixLength(typed: string, passage: string): number {
  let i = 0;
  while (i < typed.length && i < passage.length && typed[i] === passage[i]) i++;
  return i;
}

// Standard WPM: five characters count as one word.
export function calcWpm(correctChars: number, elapsedMs: number): number {
  if (elapsedMs <= 0) return 0;
  return Math.round(correctChars / 5 / (elapsedMs / 60000));
}

export function calcAccuracy(correctKeystrokes: number, totalKeystrokes: number): number {
  if (totalKeystrokes === 0) return 100;
  return Math.round((correctKeystrokes / totalKeystrokes) * 100);
}

// Finishers first (fastest time), then everyone else by how far they got.
export function rankPlayers(
  players: { uid: string; name: string; isComputer?: boolean }[],
  progress: Partial<Record<PlayerKey, Progress>>,
  raceId: string
): Standing[] {
  // Keys follow each player's position in the room, so number them before dropping computer seats.
  const standings: Standing[] = players
    .map((p, i) => ({ p, key: playerKey(i) }))
    .filter(({ p }) => !p.isComputer)
    .map(({ p, key }) => {
      const pr = progress[key]?.raceId === raceId ? progress[key] : undefined;
      return {
        key,
        uid: p.uid,
        name: p.name,
        finished: !!pr?.finished,
        timeMs: pr?.timeMs ?? null,
        wpm: pr?.wpm ?? 0,
        accuracy: pr?.accuracy ?? 0,
        chars: pr?.chars ?? 0,
      };
    });

  return standings.sort((a, b) => {
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    if (a.finished && b.finished) return (a.timeMs ?? 0) - (b.timeMs ?? 0);
    if (a.chars !== b.chars) return b.chars - a.chars;
    return b.wpm - a.wpm;
  });
}
