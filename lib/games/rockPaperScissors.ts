// Rock Paper Scissors: pure game logic shared by the room component.

export type Choice = 'rock' | 'paper' | 'scissors';
export type PlayerKey = 'p0' | 'p1';

export type Pick = {
  roundId: string;
  choice: Choice;
};

export type RoundSummary = {
  round: number;
  p0: Choice;
  p1: Choice;
  winner: PlayerKey | null; // null = tie
};

export type RpsGameState = {
  round: number;
  roundId: string;
  picks: Partial<Record<PlayerKey, Pick>>;
  scores: Record<PlayerKey, number>;
  history: RoundSummary[];
  targetWins: number;
};

export const TARGET_WINS = 3;
export const REVEAL_MS = 2500; // how long the previous round's hands stay on screen

export const CHOICES: Choice[] = ['rock', 'paper', 'scissors'];

export const CHOICE_EMOJI: Record<Choice, string> = {
  rock: '✊',
  paper: '✋',
  scissors: '✌️',
};

export const CHOICE_LABEL: Record<Choice, string> = {
  rock: 'Rock',
  paper: 'Paper',
  scissors: 'Scissors',
};

const BEATS: Record<Choice, Choice> = {
  rock: 'scissors',
  paper: 'rock',
  scissors: 'paper',
};

export const playerKey = (index: number): PlayerKey => (index === 0 ? 'p0' : 'p1');

// The room page reads `room.winner` as 'X' (players[0]) or 'O' (players[1]).
export const winnerSymbol = (key: PlayerKey) => (key === 'p0' ? 'X' : 'O');

const newRoundId = () => Math.random().toString(36).slice(2, 10);

export function createInitialState(): RpsGameState {
  return {
    round: 1,
    roundId: newRoundId(),
    picks: {},
    scores: { p0: 0, p1: 0 },
    history: [],
    targetWins: TARGET_WINS,
  };
}

export function decideRoundWinner(p0: Choice, p1: Choice): PlayerKey | null {
  if (p0 === p1) return null;
  return BEATS[p0] === p1 ? 'p0' : 'p1';
}

// Both picks are in: score the round and either start the next one or end the match.
export function resolveRound(state: RpsGameState): { state: RpsGameState; matchWinner: PlayerKey | null } {
  const p0 = state.picks.p0!.choice;
  const p1 = state.picks.p1!.choice;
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
      picks: matchWinner ? state.picks : {},
      scores,
      history,
    },
  };
}

// Computer opponent: mostly random, with a light habit of countering the
// opponent's previous throw, so it is not perfectly predictable either way.
export function computerChoice(history: RoundSummary[], opponentKey: PlayerKey): Choice {
  const last = history[history.length - 1];
  if (last && Math.random() < 0.35) {
    const theirLast = last[opponentKey];
    const counter = CHOICES.find(c => BEATS[c] === theirLast);
    if (counter) return counter;
  }
  return CHOICES[Math.floor(Math.random() * CHOICES.length)];
}
