// Arena module: XP, trivia rounds and duels. XP is only ever written by the
// server, for things it saw happen, one row per thing (so nothing counts twice).
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId, whenString } from '../../Identity_Services/Models/shared';

export const XP_KINDS = ['EPISODE', 'TRIVIA', 'DUEL', 'QUEST', 'SEASON'] as const;
export type XpKind = (typeof XP_KINDS)[number];

export interface IXpEvent {
  _id: string;
  user_id: string;
  kind: XpKind;
  /** What it was for: the episode, trivia round or duel id, or "quest@period". */
  ref: string;
  /** 0 when it happened but is past the daily limit. */
  xp: number;
  at: Date;
  /** The day in Egypt (YYYY-MM-DD), for streaks and daily limits. */
  day: string;
  anime_id: string | null;
  is_movie: boolean;
  /** The opponent of a duel. */
  other_id: string | null;
}

/** xp_events. Unique (user_id, kind, ref). */
const xpEventSchema = new Schema<IXpEvent>(
  {
    _id: uuidId,
    user_id: { type: String, ref: 'User', required: true },
    kind: { type: String, enum: XP_KINDS, required: true },
    ref: { type: String, required: true, maxlength: 80 },
    xp: { type: Number, required: true, min: 0 },
    at: { type: Date, required: true },
    day: { type: String, required: true },
    anime_id: { type: String, default: null },
    is_movie: { type: Boolean, default: false },
    other_id: { type: String, default: null },
  },
  tableOptions('xp_events', 'none'),
);
xpEventSchema.index({ user_id: 1, kind: 1, ref: 1 }, { unique: true });
xpEventSchema.index({ user_id: 1, at: -1 });
xpEventSchema.index({ at: 1, user_id: 1, xp: 1 });
export const XpEvent = model<IXpEvent>('XpEvent', xpEventSchema);

export interface IArenaPlayer {
  _id: string;
  user_id: string;
  /** Sum of the player's xp_events. */
  xp: number;
  /** Left out of the leaderboards by choice. */
  hidden: boolean;
  created_at: Date;
}
const playerSchema = new Schema<IArenaPlayer>(
  { _id: uuidId, user_id: { type: String, ref: 'User', required: true }, xp: { type: Number, required: true, default: 0 }, hidden: { type: Boolean, required: true, default: false } },
  tableOptions('arena_players', 'created'),
);
playerSchema.index({ user_id: 1 }, { unique: true });
playerSchema.index({ hidden: 1, xp: -1 });
export const ArenaPlayer = model<IArenaPlayer>('ArenaPlayer', playerSchema);

export const QUESTION_KINDS = ['studio', 'voiceActor', 'year', 'characterShow'] as const;
export interface IQuestion {
  kind: (typeof QUESTION_KINDS)[number];
  /** The title, or the character's name. */
  subject: string;
  /** Voice actor questions: the title the character is from. */
  show: string | null;
  image_url: string | null;
  cover_media_id: string | null;
  options: string[];
  answer: number;
}
export interface IAnswer {
  choice: number | null;
  correct: boolean;
  ms: number;
  points: number;
}
export interface ITriviaRound {
  _id: string;
  user_id: string;
  duel_id: string | null;
  questions: IQuestion[];
  answers: IAnswer[];
  /** When the current question was shown; null between questions. */
  opened_at: Date | null;
  points: number;
  correct: number;
  finished_at: Date | null;
  created_at: Date;
}
const questionSchema = new Schema<IQuestion>(
  {
    kind: { type: String, enum: QUESTION_KINDS, required: true },
    subject: { type: String, required: true },
    show: { type: String, default: null },
    image_url: { type: String, default: null },
    cover_media_id: { type: String, default: null },
    options: { type: [String], required: true },
    answer: { type: Number, required: true },
  },
  { _id: false },
);
const answerSchema = new Schema<IAnswer>({ choice: { type: Number, default: null }, correct: { type: Boolean, required: true }, ms: { type: Number, required: true }, points: { type: Number, required: true } }, { _id: false });

/** trivia_rounds: the answers stay here until the player has picked. */
const roundSchema = new Schema<ITriviaRound>(
  {
    _id: uuidId,
    user_id: { type: String, ref: 'User', required: true },
    duel_id: { type: String, default: null },
    questions: { type: [questionSchema], required: true },
    answers: { type: [answerSchema], default: [] },
    opened_at: { type: Date, default: null },
    points: { type: Number, required: true, default: 0 },
    correct: { type: Number, required: true, default: 0 },
    finished_at: { type: Date, default: null },
  },
  tableOptions('trivia_rounds', 'created'),
);
roundSchema.index({ user_id: 1, finished_at: -1 });
roundSchema.index({ duel_id: 1, user_id: 1 }, { unique: true, ...whenString('duel_id') });
export const TriviaRound = model<ITriviaRound>('TriviaRound', roundSchema);

/**
 * OPEN: waiting for anyone (or whoever has the link). ACTIVE: two players.
 * EXPIRED: nobody took it, or someone never played. CANCELLED: turned down.
 */
export const DUEL_STATES = ['OPEN', 'ACTIVE', 'FINISHED', 'EXPIRED', 'CANCELLED'] as const;
export interface IDuel {
  _id: string;
  creator_id: string | null;
  opponent_id: string | null;
  state: (typeof DUEL_STATES)[number];
  /** RANDOM: whoever looks for an opponent next. LINK: whoever has the link. DIRECT: one person. */
  kind: 'RANDOM' | 'LINK' | 'DIRECT';
  questions: IQuestion[];
  /** null with FINISHED: a draw. */
  winner_id: string | null;
  finished_at: Date | null;
  expires_at: Date;
  created_at: Date;
}
const duelSchema = new Schema<IDuel>(
  {
    _id: uuidId,
    creator_id: ref('User', false),
    opponent_id: ref('User', false),
    state: { type: String, enum: DUEL_STATES, required: true },
    kind: { type: String, enum: ['RANDOM', 'LINK', 'DIRECT'], required: true },
    questions: { type: [questionSchema], required: true },
    winner_id: { type: String, default: null },
    finished_at: { type: Date, default: null },
    expires_at: { type: Date, required: true },
  },
  tableOptions('duels', 'created'),
);
duelSchema.index({ state: 1, kind: 1, created_at: 1 });
duelSchema.index({ winner_id: 1, finished_at: -1 });
export const Duel = model<IDuel>('Duel', duelSchema);

export const arenaModels = [XpEvent, ArenaPlayer, TriviaRound, Duel];
