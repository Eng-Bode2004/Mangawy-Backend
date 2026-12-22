// Playing trivia. The server picks the questions, keeps the answers and times
// each one, so a score cannot be made up in the browser.
//   CLASSIC   5 questions, own topic and level. Also what a duel is made of.
//   DAILY     7 questions, the same for everyone that day, once, no helps.
//   SURVIVAL  up to 40 questions that get harder, until the third mistake.
import { AppError, notFound } from '../../../common/errors';
import { peopleOf } from '../../Community_Services/Services/groups';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import { ArenaPlayer, TriviaDay, TriviaRound, XpEvent, type Help, type IAnswer, type IQuestion, type ITriviaRound, type Level, type RoundMode, type Topic } from '../Models';
import { SECRET_SUBJECT, buildQuestions, requireQuestions } from './questions';
import { dayKey, dayOf, weekOf } from './time';
import { DAILY, XP, award } from './xp';

export const DAILY_QUESTIONS = 7;
export const SURVIVAL_QUESTIONS = 40;
export const LIVES = 3;
export const SECONDS: Record<Level, number> = { easy: 25, normal: 20, hard: 12 };
/** Right answers that make a round a win. */
export const WIN_AT: Record<RoundMode, number> = { CLASSIC: 3, DAILY: 5, SURVIVAL: 10 };
const WORTH: Record<Level, number> = { easy: 0.8, normal: 1, hard: 1.5 };
const MORE_TIME_MS = 10_000;
/** For the way to the server and back. */
const GRACE_MS = 3000;

const modeOf = (r: Pick<ITriviaRound, 'mode'>): RoundMode => r.mode ?? 'CLASSIC';
/** Rounds from before there were modes have none. */
const inMode = (mode: RoundMode) => ({ mode: mode === 'CLASSIC' ? { $nin: ['DAILY', 'SURVIVAL'] as RoundMode[] } : { $in: [mode] } });
/** A round that counts as won. */
export const WON = { $or: [{ won: true }, { won: { $exists: false }, correct: { $gte: WIN_AT.CLASSIC } }] };

const secondsOf = (q: IQuestion | undefined) => SECONDS[q?.level ?? 'normal'];
const current = (r: ITriviaRound) => r.questions[r.answers.length];
const timeFor = (r: ITriviaRound) => secondsOf(current(r)) * 1000 + (r.extra_ms ?? 0);
const stale = (r: ITriviaRound) => !!r.opened_at && Date.now() - r.opened_at.getTime() > timeFor(r) + GRACE_MS;
const mistakes = (answers: IAnswer[]) => answers.filter((a) => !a.correct).length;
/** Right answers in a row, up to now. */
const runOf = (answers: IAnswer[]) => answers.length - 1 - answers.findLastIndex((a) => !a.correct);

async function questionDto(q: IQuestion, apiBase: string) {
  return { kind: q.kind, subject: SECRET_SUBJECT.has(q.kind) ? '' : q.subject, show: q.show, options: q.options, imageUrl: q.image_url ?? (await publicMediaUrl(q.cover_media_id, apiBase)) };
}

/** What the player may know: never the answer to a question still ahead. */
export async function roundDto(r: ITriviaRound, apiBase: string) {
  const index = r.answers.length;
  const mode = modeOf(r);
  const open = !r.finished_at && r.opened_at ? r.questions[index] : undefined;
  return {
    id: r._id,
    duelId: r.duel_id,
    mode,
    topic: r.topic ?? 'mixed',
    level: r.level ?? 'normal',
    total: r.questions.length,
    /** For this question, or the one coming next. */
    seconds: secondsOf(r.questions[Math.min(index, r.questions.length - 1)]) + (open ? (r.extra_ms ?? 0) / 1000 : 0),
    lives: mode === 'SURVIVAL' ? Math.max(0, LIVES - mistakes(r.answers)) : null,
    index,
    question: open ? await questionDto(open, apiBase) : null,
    msLeft: open ? Math.max(0, timeFor(r) - (Date.now() - r.opened_at!.getTime())) : null,
    hidden: open ? (r.hidden ?? []) : [],
    helps: r.duel_id || mode === 'DAILY' ? null : { fifty: !r.helps?.includes('fifty'), time: !r.helps?.includes('time'), swap: !r.helps?.includes('swap') },
    answers: r.answers.map((a, i) => ({ choice: a.choice, correct: a.correct, points: a.points, answer: r.questions[i]!.answer })),
    combo: runOf(r.answers),
    correct: r.correct,
    points: r.points,
    finished: !!r.finished_at,
    review: r.finished_at ? await Promise.all(r.questions.slice(0, index).map(async (q) => ({ ...(await questionDto(q, apiBase)), animeId: q.anime_id ?? null }))) : null,
  };
}

async function own(roundId: string, userId: string) {
  const r = await TriviaRound.findOne({ _id: roundId, user_id: userId }).lean();
  if (!r) throw notFound('Round');
  return r;
}

/** What this player was asked about lately, so new rounds bring something else. */
async function askedLately(userId: string) {
  const rounds = await TriviaRound.find({ user_id: userId }, { 'questions.subject': 1 }).sort({ created_at: -1 }).limit(12).lean();
  return new Set(rounds.flatMap((r) => r.questions.map((q) => q.subject)));
}

/** Today's questions, made by whoever comes first. */
async function questionsOfDay(day: string) {
  const had = await TriviaDay.findById(day).lean();
  if (had) return had.questions;
  const questions = await requireQuestions({ count: DAILY_QUESTIONS, level: (i) => (i < 2 ? 'easy' : i < 5 ? 'normal' : 'hard') });
  const made = await TriviaDay.findOneAndUpdate({ _id: day }, { $setOnInsert: { questions } }, { upsert: true, returnDocument: 'after' })
    .lean()
    .catch(() => TriviaDay.findById(day).lean()); // Two people came at the same moment.
  return made!.questions;
}

/** A new round, or the one left unfinished: questions cannot be swapped for easier ones. */
export async function startRound(userId: string, apiBase: string, want: { mode?: RoundMode; topic?: Topic; level?: Level } = {}) {
  const { mode = 'CLASSIC', topic = 'mixed', level = 'normal' } = want;
  if (mode === 'DAILY') {
    const day = dayKey(new Date());
    const find = () => TriviaRound.findOne({ user_id: userId, day }).lean();
    const round = (await find()) ?? (await TriviaRound.create({ user_id: userId, mode, day, questions: await questionsOfDay(day) }).then((r) => r.toObject(), find));
    return withXp(round!, apiBase);
  }
  const unfinished = await TriviaRound.findOne({ user_id: userId, duel_id: null, finished_at: null, ...inMode(mode) }).sort({ created_at: -1 }).lean();
  if (unfinished) return roundDto(unfinished, apiBase);
  const avoid = await askedLately(userId);
  const questions =
    mode === 'SURVIVAL'
      ? await requireQuestions({ avoid, count: SURVIVAL_QUESTIONS, level: (i) => (i < 5 ? 'easy' : i < 15 ? 'normal' : 'hard') })
      : await requireQuestions({ avoid, topic, level });
  return roundDto((await TriviaRound.create({ user_id: userId, mode, ...(mode === 'CLASSIC' ? { topic, level } : {}), questions })).toObject(), apiBase);
}

/** Records one answer. Returns null if another request answered it first. */
async function record(r: ITriviaRound, a: IAnswer) {
  const answers = [...r.answers, a];
  const mode = modeOf(r);
  const correct = r.correct + (a.correct ? 1 : 0);
  const finished = answers.length === r.questions.length || (mode === 'SURVIVAL' && mistakes(answers) >= LIVES);
  const next = await TriviaRound.findOneAndUpdate(
    { _id: r._id, answers: { $size: r.answers.length }, opened_at: { $ne: null } },
    { $push: { answers: a }, $set: { opened_at: null, hidden: [], extra_ms: 0, points: r.points + a.points, correct, ...(finished ? { finished_at: new Date(), won: correct >= WIN_AT[mode] } : {}) } },
    { returnDocument: 'after' },
  ).lean();
  if (next && finished) await onFinished(next);
  return next;
}
const missed = (r: ITriviaRound): IAnswer => ({ choice: null, correct: false, ms: timeFor(r), points: 0 });

/** Shows the next question and starts its clock. Asking again does not restart it. */
export async function openQuestion(roundId: string, userId: string, apiBase: string) {
  let r = await own(roundId, userId);
  // Left while a question was open: that one is lost.
  if (!r.finished_at && stale(r)) r = (await record(r, missed(r))) ?? (await own(roundId, userId));
  if (!r.finished_at && !r.opened_at) {
    await TriviaRound.updateOne({ _id: r._id, opened_at: null, finished_at: null }, { $set: { opened_at: new Date() } });
    r = await own(roundId, userId);
  }
  return withXp(r, apiBase);
}

const notOpen = () => new AppError('CONFLICT', 'This question is not open.', { details: { reason: 'NOT_OPEN' } });

export async function answer(roundId: string, userId: string, index: number, choice: number | null, apiBase: string) {
  const r = await own(roundId, userId);
  // Sent twice (a retry): the first one stands.
  if (index < r.answers.length) return withXp(r, apiBase);
  if (r.finished_at || index !== r.answers.length || !r.opened_at) throw notOpen();
  const ms = Date.now() - r.opened_at.getTime();
  const q = r.questions[index]!;
  const limit = timeFor(r);
  const inTime = ms <= limit + GRACE_MS;
  const correct = inTime && choice === q.answer;
  const left = Math.max(0, 1 - ms / limit);
  // Right 100, fast up to 50 more, and 10 more for each right answer in a row before it (50 at most).
  const full = (100 + left * 50) * WORTH[q.level ?? 'normal'] * (r.hidden?.length ? 0.5 : 1) + Math.min(5, runOf(r.answers)) * 10;
  const saved = await record(r, { choice: inTime ? choice : null, correct, ms: Math.min(ms, limit), points: correct ? Math.round(full) : 0 });
  return withXp(saved ?? (await own(roundId, userId)), apiBase);
}

/** 50:50, ten more seconds, or another question: each once a round, never in duels or the daily challenge. */
export async function help(roundId: string, userId: string, kind: Help, apiBase: string) {
  const r = await own(roundId, userId);
  if (r.duel_id || modeOf(r) === 'DAILY') throw new AppError('CONFLICT', 'No helps in this round.', { details: { reason: 'NO_HELPS' } });
  if (r.finished_at || !r.opened_at || stale(r)) throw notOpen();
  if (r.helps?.includes(kind)) return roundDto(r, apiBase);
  const q = current(r)!;
  const at = r.answers.length;
  let set: Record<string, unknown>;
  if (kind === 'fifty') {
    const wrong = q.options.map((_, i) => i).filter((i) => i !== q.answer);
    wrong.splice(Math.floor(Math.random() * wrong.length), 1);
    set = { hidden: wrong };
  } else if (kind === 'time') set = { extra_ms: MORE_TIME_MS };
  else {
    const asked = new Set([...(await askedLately(userId)), ...r.questions.map((x) => x.subject)]);
    const [fresh] = (await buildQuestions({ topic: r.topic, level: q.level, count: 1, avoid: asked })) ?? [];
    if (!fresh) throw new AppError('CONFLICT', 'There is no other question to ask.', { details: { reason: 'NO_OTHER' } });
    set = { [`questions.${at}`]: fresh, opened_at: new Date(), hidden: [], extra_ms: 0 };
  }
  const saved = await TriviaRound.findOneAndUpdate({ _id: r._id, answers: { $size: at }, opened_at: { $ne: null }, helps: { $ne: kind } }, { $push: { helps: kind }, $set: set }, { returnDocument: 'after' }).lean();
  return roundDto(saved ?? (await own(roundId, userId)), apiBase);
}

// ── XP ──────────────────────────────────────────────────────────────────

const DAILY_REF = 'daily@';
const refOf = (r: ITriviaRound) => (r.day ? `${DAILY_REF}${r.day}` : r._id);
const withXp = async (r: ITriviaRound, apiBase: string) => ({
  ...(await roundDto(r, apiBase)),
  xp: r.finished_at && !r.duel_id ? ((await XpEvent.findOne({ user_id: r.user_id, kind: 'TRIVIA', ref: refOf(r) }, { xp: 1 }).lean())?.xp ?? 0) : 0,
});

/** Rounds that used up one of the day's XP rounds (the daily challenge is on top of those). */
export const roundsToday = (userId: string, day: string) => XpEvent.countDocuments({ user_id: userId, kind: 'TRIVIA', day, ref: { $not: new RegExp(`^${DAILY_REF}`) } });

async function onFinished(r: ITriviaRound) {
  if (r.duel_id) {
    const { settle } = await import('./duels');
    return settle(r.duel_id);
  }
  const mode = modeOf(r);
  const perfect = r.correct === r.questions.length;
  let xp: number;
  if (mode === 'DAILY') xp = r.correct * XP.dailyCorrect + (perfect ? XP.dailyPerfect : 0);
  else if ((await roundsToday(r.user_id, dayKey(r.finished_at!))) >= DAILY.rounds) xp = 0;
  else if (mode === 'SURVIVAL') xp = Math.min(XP.survivalMost, r.correct * XP.survivalCorrect);
  else xp = r.correct * XP.byLevel[r.level ?? 'normal'] + (perfect ? XP.triviaPerfect : 0);
  await award(r.user_id, 'TRIVIA', refOf(r), xp, r.finished_at!);
}

// ── Standings ───────────────────────────────────────────────────────────

interface Standing {
  id: string;
  correct: number;
  points: number;
}
/** Each player's best round, best first; points settle a tie, then the faster player. Hidden players are left out. */
async function standings(match: object): Promise<Standing[]> {
  const rows = await TriviaRound.aggregate<Standing>([
    { $match: { finished_at: { $ne: null }, correct: { $gt: 0 }, ...match } },
    { $project: { user_id: 1, correct: 1, points: 1, ms: { $sum: '$answers.ms' } } },
    { $sort: { correct: -1, points: -1, ms: 1 } },
    { $group: { _id: '$user_id', correct: { $first: '$correct' }, points: { $first: '$points' }, ms: { $first: '$ms' } } },
    { $lookup: { from: ArenaPlayer.collection.name, localField: '_id', foreignField: 'user_id', as: 'player' } },
    { $match: { 'player.hidden': { $ne: true } } },
    { $sort: { correct: -1, points: -1, ms: 1, _id: 1 } },
    { $limit: 2000 },
    { $project: { _id: 0, id: '$_id', correct: 1, points: 1 } },
  ]);
  return rows;
}

/** Today's challenge, or this week's best survival rounds. */
export async function triviaBoard(userId: string, mode: 'DAILY' | 'SURVIVAL') {
  const now = new Date();
  const period = mode === 'DAILY' ? dayOf(now) : weekOf(now);
  const rows = await standings(mode === 'DAILY' ? { day: period.key } : { mode, finished_at: { $gte: period.start } });
  const place = rows.findIndex((r) => r.id === userId);
  const shown = [...rows.slice(0, 10), ...(place >= 10 ? [rows[place]!] : [])];
  const people = await peopleOf(shown.map((r) => r.id));
  return {
    items: shown.flatMap((r) => (people.has(r.id) ? [{ ...people.get(r.id)!, rank: rows.indexOf(r) + 1, correct: r.correct, points: r.points, me: r.id === userId }] : [])),
    players: rows.length,
    endsAt: period.end,
  };
}

/** What the Play page shows about this player's trivia. */
export async function triviaOf(userId: string, now = new Date()) {
  const day = dayOf(now);
  const [open, used, today, best, bestWeek] = await Promise.all([
    buildQuestions(),
    roundsToday(userId, day.key),
    TriviaRound.findOne({ user_id: userId, day: day.key }, { correct: 1, points: 1, finished_at: 1, answers: 1 }).lean(),
    TriviaRound.findOne({ user_id: userId, mode: 'SURVIVAL', finished_at: { $ne: null } }, { correct: 1 }).sort({ correct: -1 }).lean(),
    TriviaRound.findOne({ user_id: userId, mode: 'SURVIVAL', finished_at: { $gte: weekOf(now).start } }, { correct: 1 }).sort({ correct: -1 }).lean(),
  ]);
  return {
    open: !!open,
    xpRoundsLeft: Math.max(0, DAILY.rounds - used),
    resetsAt: day.end,
    daily: { total: DAILY_QUESTIONS, started: !!today, finished: !!today?.finished_at, correct: today?.correct ?? 0, points: today?.points ?? 0 },
    survival: { best: best?.correct ?? 0, bestThisWeek: bestWeek?.correct ?? 0 },
  };
}
