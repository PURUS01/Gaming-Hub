// Reaction Battle: pure game logic shared by the room component.
// Each player's reaction time is measured on their own device (from the moment
// the signal appears on *their* screen), so network latency does not decide rounds.

export type PlayerKey = 'p0' | 'p1';

export type ReactionResult = {
  roundId: string;
  ms: number | null; // null = no valid reaction (false start or timed out)
  falseStart: boolean;
};

export type RoundSummary = {
  round: number;
  p0: ReactionResult;
  p1: ReactionResult;
  winner: PlayerKey | null; // null = nobody scored this round
};

export type ReactionGameState = {
  round: number;
  roundId: string;
  delayMs: number; // wait before the signal, after the "get ready" phase begins
  results: Partial<Record<PlayerKey, ReactionResult>>;
  scores: Record<PlayerKey, number>;
  history: RoundSummary[];
  targetWins: number;
};

export const TARGET_WINS = 3;
export const RESULT_PAUSE_MS = 2500; // time the previous round's result stays on screen
export const REACTION_TIMEOUT_MS = 2000; // no click within this after the signal = miss
const MIN_DELAY_MS = 1500;
const MAX_DELAY_MS = 4500;

export const playerKey = (index: number): PlayerKey => (index === 0 ? 'p0' : 'p1');

// The room page reads `room.winner` as 'X' (players[0]) or 'O' (players[1]).
export const winnerSymbol = (key: PlayerKey) => (key === 'p0' ? 'X' : 'O');

const newRoundId = () => Math.random().toString(36).slice(2, 10);
const randomDelay = () => MIN_DELAY_MS + Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS));

export function createInitialState(): ReactionGameState {
  return {
    round: 1,
    roundId: newRoundId(),
    delayMs: randomDelay(),
    results: {},
    scores: { p0: 0, p1: 0 },
    history: [],
    targetWins: TARGET_WINS,
  };
}

export function isValid(r: ReactionResult | undefined): r is ReactionResult & { ms: number } {
  return !!r && !r.falseStart && r.ms !== null;
}

export function decideRoundWinner(p0: ReactionResult, p1: ReactionResult): PlayerKey | null {
  const v0 = isValid(p0);
  const v1 = isValid(p1);
  if (v0 && v1) {
    if (p0.ms === p1.ms) return null;
    return p0.ms < p1.ms ? 'p0' : 'p1';
  }
  if (v0) return 'p0';
  if (v1) return 'p1';
  return null;
}

// Both results are in: score the round and either start the next one or end the match.
export function resolveRound(state: ReactionGameState): {
  state: ReactionGameState;
  matchWinner: PlayerKey | null;
} {
  const p0 = state.results.p0!;
  const p1 = state.results.p1!;
  const winner = decideRoundWinner(p0, p1);
  const scores = { ...state.scores };
  if (winner) scores[winner] += 1;

  const history = [...state.history, { round: state.round, p0, p1, winner }];
  const matchWinner: PlayerKey | null =
    scores.p0 >= state.targetWins ? 'p0' : scores.p1 >= state.targetWins ? 'p1' : null;

  return {
    matchWinner,
    state: {
      ...state,
      round: matchWinner ? state.round : state.round + 1,
      roundId: matchWinner ? state.roundId : newRoundId(),
      delayMs: randomDelay(),
      results: matchWinner ? state.results : {},
      scores,
      history,
    },
  };
}

// Computer opponent: a decent human-like reaction, with the odd false start.
export function computerReaction(): { falseStart: boolean; ms: number } {
  if (Math.random() < 0.08) return { falseStart: true, ms: 0 };
  return { falseStart: false, ms: 210 + Math.floor(Math.random() * 190) };
}

export function describeResult(r: ReactionResult | undefined): string {
  if (!r) return '—';
  if (r.falseStart) return 'False start';
  if (r.ms === null) return 'Too slow';
  return `${r.ms} ms`;
}
