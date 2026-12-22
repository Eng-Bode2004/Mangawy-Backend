// Duels: two people, the same five questions, each in their own time. More
// points (right and fast) wins. Nobody sees the other's score before both played.
import { AppError, notFound } from '../../../common/errors';
import { User } from '../../Identity_Services/Models';
import { USABLE_STATUSES } from '../../../common/constants';
import { peopleOf } from '../../Community_Services/Services/groups';
import { isOnline, tellUsers } from '../../Community_Services/Services/hub';
import { Duel, TriviaRound, XpEvent, type IDuel, type ITriviaRound, type Topic } from '../Models';
import { dayKey } from './time';
import { requireQuestions } from './questions';
import { roundDto } from './trivia';
import { DAILY, XP, award } from './xp';

const LIFE_MS = 48 * 3600_000;
const MAX_WAITING = 5;

const refuse = (reason: string, message: string) => new AppError('CONFLICT', message, { details: { reason } });
const tell = (duel: Pick<IDuel, '_id'>, ids: (string | null)[], what: 'challenge' | 'accepted' | 'played' | 'finished' | 'declined') =>
  tellUsers(ids.filter(Boolean) as string[], { type: 'arena', duelId: duel._id, what });
const mine = (userId: string) => ({ $or: [{ creator_id: userId }, { opponent_id: userId }] });
const otherOf = (d: Pick<IDuel, 'creator_id' | 'opponent_id'>, userId: string) => (d.creator_id === userId ? d.opponent_id : d.creator_id);

/** Closes this person's duels whose two days are over. */
async function closeOld(userId: string) {
  const old = await Duel.find({ ...mine(userId), state: { $in: ['OPEN', 'ACTIVE'] }, expires_at: { $lte: new Date() } }).lean();
  for (const d of old) {
    const rounds = await TriviaRound.find({ duel_id: d._id }).lean();
    // Winning by default needs an opponent who really started, or anyone could collect wins from people who are away.
    const done = rounds.filter((r) => r.finished_at);
    if (d.state === 'ACTIVE' && rounds.length === 2 && done.length === 1) await finish(d, done[0]!.user_id, done[0]!.user_id);
    else await Duel.updateOne({ _id: d._id, state: d.state }, { $set: { state: 'EXPIRED' } });
  }
}

/** Two finished rounds decide the duel; after the first, the other player is told. */
export async function settle(duelId: string) {
  const [d, rounds] = await Promise.all([Duel.findById(duelId).lean(), TriviaRound.find({ duel_id: duelId, finished_at: { $ne: null } }).lean()]);
  if (!d || d.state !== 'ACTIVE' || !rounds.length) return;
  if (rounds.length < 2) return void tell(d, [otherOf(d, rounds[0]!.user_id)], 'played');
  const [a, b] = [rounds[0]!, rounds[1]!];
  await finish(d, a.points === b.points ? null : a.points > b.points ? a.user_id : b.user_id);
}

async function finish(d: IDuel, winner: string | null, only?: string) {
  const now = new Date();
  const changed = await Duel.updateOne({ _id: d._id, state: 'ACTIVE' }, { $set: { state: 'FINISHED', winner_id: winner, finished_at: now } });
  if (!changed.modifiedCount) return;
  for (const id of [d.creator_id, d.opponent_id]) {
    if (!id || (only && id !== only)) continue;
    const other = otherOf(d, id);
    const today = await XpEvent.find({ user_id: id, kind: 'DUEL', day: dayKey(now), xp: { $gt: 0 } }, { other_id: 1 }).lean();
    // Two friends cannot trade wins all day: one duel a day with the same person gives XP.
    const counts = today.length < DAILY.duels && !today.some((e) => e.other_id === other);
    await award(id, 'DUEL', d._id, !counts ? 0 : winner === null ? XP.duelDraw : winner === id ? XP.duelWin : XP.duelLoss, now, { other_id: other });
  }
  tell(d, [d.creator_id, d.opponent_id], 'finished');
}

// ── What a player sees ──────────────────────────────────────────────────

async function dtos(duels: Omit<IDuel, 'questions'>[], userId: string) {
  const [people, rounds, events] = await Promise.all([
    peopleOf(duels.flatMap((d) => [d.creator_id, d.opponent_id])),
    TriviaRound.find({ duel_id: { $in: duels.map((d) => d._id) } }, { questions: 0 }).lean(),
    XpEvent.find({ user_id: userId, kind: 'DUEL', ref: { $in: duels.map((d) => d._id) } }, { ref: 1, xp: 1 }).lean(),
  ]);
  const xp = new Map(events.map((e) => [e.ref, e.xp]));
  return duels.map((d) => {
    const inside = d.creator_id === userId || d.opponent_id === userId;
    const otherId = inside ? otherOf(d, userId) : d.creator_id;
    const my = rounds.find((r) => r.duel_id === d._id && r.user_id === userId);
    const their = rounds.find((r) => r.duel_id === d._id && r.user_id === otherId);
    const over = d.state === 'FINISHED';
    const score = (r?: Pick<ITriviaRound, 'points' | 'correct' | 'finished_at'>) => (r?.finished_at ? { points: r.points, correct: r.correct } : null);
    const running = d.state === 'OPEN' || d.state === 'ACTIVE';
    return {
      id: d._id,
      state: d.state,
      kind: d.kind,
      topic: d.topic ?? 'mixed',
      joined: inside,
      createdByMe: d.creator_id === userId,
      other: (otherId && people.get(otherId)) || null,
      otherOnline: !!otherId && inside && isOnline(otherId),
      myTurn: inside && running && !my?.finished_at,
      started: !!my,
      me: score(my),
      // Their score would help someone who has not played yet.
      them: over ? score(their) : null,
      theyPlayed: !!their?.finished_at,
      outcome: over && inside ? (d.winner_id === null ? 'draw' : d.winner_id === userId ? 'won' : 'lost') : null,
      xp: xp.get(d._id) ?? 0,
      createdAt: d.created_at,
      expiresAt: d.expires_at,
    };
  });
}

export async function myDuels(userId: string) {
  await closeOld(userId);
  const [running, past] = await Promise.all([
    Duel.find({ ...mine(userId), state: { $in: ['OPEN', 'ACTIVE'] } }, { questions: 0 }).sort({ created_at: -1 }).limit(40).lean(),
    Duel.find({ ...mine(userId), state: { $in: ['FINISHED', 'EXPIRED'] } }, { questions: 0 }).sort({ created_at: -1 }).limit(15).lean(),
  ]);
  return dtos([...running, ...past], userId);
}

export async function duelStats(userId: string) {
  const [won, played, draws] = await Promise.all([
    Duel.countDocuments({ winner_id: userId }),
    Duel.countDocuments({ ...mine(userId), state: 'FINISHED' }),
    Duel.countDocuments({ ...mine(userId), state: 'FINISHED', winner_id: null }),
  ]);
  return { won, draws, lost: played - won - draws };
}

/** How these two did against each other, from the first one's side. */
export async function versus(userId: string, otherId: string) {
  const rows = await Duel.find({ state: 'FINISHED', $or: [{ creator_id: userId, opponent_id: otherId }, { creator_id: otherId, opponent_id: userId }] }, { winner_id: 1 }).lean();
  const of = (id: string | null) => rows.filter((r) => r.winner_id === id).length;
  return { won: of(userId), lost: of(otherId), draws: of(null) };
}

/** Duels waiting for this person to play. */
export async function turnsOf(userId: string) {
  const running = await Duel.find({ ...mine(userId), state: { $in: ['OPEN', 'ACTIVE'] }, expires_at: { $gt: new Date() } }, { _id: 1 }).lean();
  const played = await TriviaRound.countDocuments({ user_id: userId, duel_id: { $in: running.map((d) => d._id) }, finished_at: { $ne: null } });
  return running.length - played;
}

/** A duel by its link. People outside only see one they can still take. */
export async function oneDuel(duelId: string, userId: string) {
  await closeOld(userId);
  const d = await Duel.findById(duelId, { questions: 0 }).lean();
  const inside = d && (d.creator_id === userId || d.opponent_id === userId);
  if (!d || (!inside && (d.state !== 'OPEN' || d.expires_at <= new Date()))) throw notFound('Duel');
  return (await dtos([d], userId))[0]!;
}

// ── Starting and joining ────────────────────────────────────────────────

async function create(userId: string, kind: IDuel['kind'], opponentId: string | null, topic: Topic = 'mixed') {
  if ((await Duel.countDocuments({ creator_id: userId, state: { $in: ['OPEN', 'ACTIVE'] }, expires_at: { $gt: new Date() } })) >= MAX_WAITING) {
    throw refuse('TOO_MANY_DUELS', 'Finish the duels you already started first.');
  }
  return Duel.create({ creator_id: userId, opponent_id: opponentId, kind, topic, state: opponentId ? 'ACTIVE' : 'OPEN', questions: await requireQuestions({ topic }), expires_at: new Date(Date.now() + LIFE_MS) });
}

async function take(filter: object, userId: string) {
  const d = await Duel.findOneAndUpdate(
    { ...filter, state: 'OPEN', creator_id: { $nin: [userId, null] }, expires_at: { $gt: new Date() } },
    // The clock starts again: the second player gets the full two days.
    { $set: { opponent_id: userId, state: 'ACTIVE', expires_at: new Date(Date.now() + LIFE_MS) } },
    { sort: { created_at: 1 }, returnDocument: 'after' },
  ).lean();
  if (d) tell(d, [d.creator_id], 'accepted');
  return d;
}

/** Joins whoever has waited longest; with nobody waiting, waits for the next one. */
export async function findOpponent(userId: string) {
  await closeOld(userId);
  const d = (await take({ kind: 'RANDOM' }, userId)) ?? (await Duel.findOne({ creator_id: userId, kind: 'RANDOM', state: 'OPEN' }).lean()) ?? (await create(userId, 'RANDOM', null));
  return oneDuel(d._id, userId);
}

export async function linkDuel(userId: string, topic?: Topic) {
  await closeOld(userId);
  return oneDuel((await create(userId, 'LINK', null, topic))._id, userId);
}

export async function challenge(userId: string, opponentId: string, topic?: Topic) {
  if (opponentId === userId) throw refuse('SELF', 'You cannot duel yourself.');
  const other = await User.findOne({ _id: opponentId, account_status: { $in: USABLE_STATUSES } }, { _id: 1 }).lean();
  if (!other) throw notFound('Player');
  await closeOld(userId);
  const between = await Duel.findOne({ state: 'ACTIVE', $or: [{ creator_id: userId, opponent_id: opponentId }, { creator_id: opponentId, opponent_id: userId }] }).lean();
  if (between) return oneDuel(between._id, userId);
  const d = await create(userId, 'DIRECT', opponentId, topic);
  tell(d, [opponentId], 'challenge');
  return oneDuel(d._id, userId);
}

export async function accept(duelId: string, userId: string) {
  await take({ _id: duelId }, userId);
  return oneDuel(duelId, userId);
}

/** Turning down a challenge, or taking back one nobody accepted. Not once you have started playing against someone. */
export async function decline(duelId: string, userId: string) {
  const d = await Duel.findOne({ _id: duelId, ...mine(userId), state: { $in: ['OPEN', 'ACTIVE'] } }).lean();
  if (!d) throw notFound('Duel');
  if (d.state === 'ACTIVE' && (await TriviaRound.exists({ duel_id: d._id, user_id: userId }))) throw refuse('ALREADY_PLAYING', 'You already started this duel.');
  await Duel.updateOne({ _id: d._id, state: d.state }, { $set: { state: 'CANCELLED' } });
  tell(d, [otherOf(d, userId)], 'declined');
}

/** This player's round of the duel, made on first use from the duel's questions. */
export async function play(duelId: string, userId: string, apiBase: string) {
  const d = await Duel.findOne({ _id: duelId, ...mine(userId) }).lean();
  if (!d) throw notFound('Duel');
  const find = () => TriviaRound.findOne({ duel_id: d._id, user_id: userId }).lean();
  let round = await find();
  if (!round?.finished_at && (!['OPEN', 'ACTIVE'].includes(d.state) || d.expires_at <= new Date())) throw refuse('DUEL_OVER', 'This duel is over.');
  round ??= await TriviaRound.create({ user_id: userId, duel_id: d._id, questions: d.questions }).then((r) => r.toObject(), find);
  return roundDto(round!, apiBase);
}
