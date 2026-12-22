// A player's page and the leaderboards. Everyone listed is a real account.
import { USABLE_STATUSES } from '../../../common/constants';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { ChatMember } from '../../Community_Services/Models';
import { peopleOf } from '../../Community_Services/Services/groups';
import { isOnline, tellUsers } from '../../Community_Services/Services/hub';
import { User } from '../../Identity_Services/Models';
import { ArenaPlayer, Duel, TriviaRound, XpEvent } from '../Models';
import { duelStats, turnsOf } from './duels';
import { PLAYED, SEASON_BADGES, quests } from './quests';
import { dayKey, dayOf, seasonOf, streakOf, weekOf, type SeasonName } from './time';
import { QUESTIONS, WIN_AT, buildQuestions } from './trivia';
import { DAILY, XP, syncWatching } from './xp';

const sumSince = async (userId: string, from: Date) =>
  (await XpEvent.aggregate<{ xp: number }>([{ $match: { user_id: userId, at: { $gte: from } } }, { $group: { _id: null, xp: { $sum: '$xp' } } }]))[0]?.xp ?? 0;

/** What the badges need, and how far along the player is. */
async function badges(userId: string, duelsWon: number, bestStreak: number) {
  const [watched, perfect, triviaWins, seasons] = await Promise.all([
    XpEvent.aggregate<{ _id: boolean; n: number }>([{ $match: { user_id: userId, kind: 'EPISODE' } }, { $group: { _id: '$is_movie', n: { $sum: 1 } } }]),
    TriviaRound.countDocuments({ user_id: userId, finished_at: { $ne: null }, correct: QUESTIONS }),
    TriviaRound.countDocuments({ user_id: userId, duel_id: null, finished_at: { $ne: null }, correct: { $gte: WIN_AT } }),
    XpEvent.find({ user_id: userId, kind: 'SEASON' }, { ref: 1 }).sort({ at: 1 }).lean(),
  ]);
  const movies = watched.find((w) => w._id)?.n ?? 0;
  const episodes = watched.reduce((s, w) => s + w.n, 0);
  const list = (
    [
      ['first-episode', '🎬', episodes, 1],
      ['episodes-10', '🍿', episodes, 10],
      ['episodes-50', '📺', episodes, 50],
      ['episodes-200', '🌌', episodes, 200],
      ['movies-5', '🎞️', movies, 5],
      ['trivia-perfect', '🎯', perfect, 1],
      ['trivia-25', '🧠', triviaWins, 25],
      ['duel-1', '⚔️', duelsWon, 1],
      ['duel-10', '🏆', duelsWon, 10],
      ['streak-7', '🔥', bestStreak, 7],
      ['streak-30', '☄️', bestStreak, 30],
    ] as const
  ).map(([id, emoji, value, target]) => ({ id: id as string, emoji: emoji as string, value: Math.min(value, target), target: target as number, earned: value >= target }));
  for (const s of seasons) {
    const [name, year] = s.ref.split('-') as [SeasonName, string];
    list.push({ id: `season-${name}-${year}`, emoji: SEASON_BADGES[name], value: 1, target: 1, earned: true });
  }
  return { badges: list, episodes, movies, triviaWins };
}

/** The last things that gave XP, with the title for episodes. */
async function recent(userId: string) {
  const rows = await XpEvent.find({ user_id: userId, xp: { $gt: 0 } }).sort({ at: -1, _id: 1 }).limit(12).lean();
  const [titles, episodes, people] = await Promise.all([
    Anime.find({ _id: { $in: rows.map((r) => r.anime_id).filter(Boolean) as string[] } }, { title: 1 }).lean(),
    AnimeEpisode.find({ _id: { $in: rows.filter((r) => r.kind === 'EPISODE').map((r) => r.ref) } }, { episode_number: 1 }).lean(),
    peopleOf(rows.map((r) => r.other_id)),
  ]);
  const title = new Map(titles.map((a) => [a._id, a.title]));
  const number = new Map(episodes.map((e) => [e._id, e.episode_number]));
  return rows.map((r) => ({
    kind: r.kind,
    xp: r.xp,
    at: r.at,
    quest: r.kind === 'QUEST' ? r.ref.split('@')[0]! : null,
    anime: r.anime_id && title.has(r.anime_id) ? { id: r.anime_id, title: title.get(r.anime_id)!, episode: r.is_movie ? null : (number.get(r.ref) ?? null) } : null,
    other: (r.other_id && people.get(r.other_id)?.name) || null,
  }));
}

export async function overview(userId: string) {
  await syncWatching(userId);
  const now = new Date();
  const [player, weekXp, seasonXp, days, goals, duels, turns, roundsToday, latest, open] = await Promise.all([
    ArenaPlayer.findOne({ user_id: userId }).lean(),
    sumSince(userId, weekOf(now).start),
    sumSince(userId, seasonOf(now).start),
    XpEvent.distinct('day', { user_id: userId, kind: { $in: PLAYED } }),
    quests(userId, now),
    duelStats(userId),
    turnsOf(userId),
    XpEvent.countDocuments({ user_id: userId, kind: 'TRIVIA', day: dayKey(now) }),
    recent(userId),
    buildQuestions(),
  ]);
  const streak = streakOf(days as string[], dayKey(now));
  const { badges: earned, ...totals } = await badges(userId, duels.won, streak.best);
  return {
    xp: player?.xp ?? 0,
    weekXp,
    seasonXp,
    streak,
    ...goals,
    badges: earned,
    stats: { ...totals, duels },
    trivia: { open: !!open, xpRoundsLeft: Math.max(0, DAILY.rounds - roundsToday), resetsAt: dayOf(now).end },
    duelsWaiting: turns,
    recent: latest,
    hidden: player?.hidden ?? false,
    rules: { ...XP, daily: DAILY },
  };
}

// ── Leaderboards ────────────────────────────────────────────────────────

export type Span = 'week' | 'season' | 'all';
const TOP = 50;

interface Row {
  id: string;
  xp: number;
}

/** Most XP first. Hidden players and closed or banned accounts are left out. */
async function ranking(from: Date | null, to: Date | null, only: string[] | null, limit: number): Promise<Row[]> {
  const people = only ? { user_id: { $in: only } } : {};
  const rows = await (from
    ? XpEvent.aggregate<Row>([
        { $match: { at: { $gte: from, ...(to ? { $lt: to } : {}) }, xp: { $gt: 0 }, ...people } },
        { $group: { _id: '$user_id', xp: { $sum: '$xp' } } },
        { $lookup: { from: ArenaPlayer.collection.name, localField: '_id', foreignField: 'user_id', as: 'player' } },
        { $match: { 'player.hidden': { $ne: true } } },
        ...usable('$_id'),
        { $sort: { xp: -1, _id: 1 } },
        { $limit: limit },
        { $project: { _id: 0, id: '$_id', xp: 1 } },
      ])
    : ArenaPlayer.aggregate<Row>([
        { $match: { hidden: false, xp: { $gt: 0 }, ...people } },
        ...usable('$user_id'),
        { $sort: { xp: -1, user_id: 1 } },
        { $limit: limit },
        { $project: { _id: 0, id: '$user_id', xp: 1 } },
      ]));
  return rows;
}
const usable = (field: string) => [
  { $lookup: { from: User.collection.name, let: { id: field }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$id'] }, account_status: { $in: [...USABLE_STATUSES] } } }, { $project: { _id: 1 } }], as: 'account' } },
  { $match: { 'account.0': { $exists: true } } },
];

/** Everyone asks for the same few lists: work each out at most every few seconds. */
const kept = new Map<string, { at: number; rows: Promise<Row[]> }>();
const KEEP_MS = process.env.NODE_ENV === 'test' ? 0 : 10_000;
function shared(key: string, load: () => Promise<Row[]>) {
  const had = kept.get(key);
  if (had && Date.now() - had.at < KEEP_MS) return had.rows;
  const rows = load();
  kept.set(key, { at: Date.now(), rows });
  rows.catch(() => kept.delete(key));
  return rows;
}

export async function leaderboard(userId: string, span: Span, group: 'everyone' | 'groups') {
  const now = new Date();
  const from = span === 'week' ? weekOf(now).start : span === 'season' ? seasonOf(now).start : null;
  let only: string[] | null = null;
  if (group === 'groups') {
    const places = await ChatMember.distinct('group_id', { user_id: userId, state: 'ACTIVE' });
    only = [...new Set([...((await ChatMember.distinct('user_id', { group_id: { $in: places }, state: 'ACTIVE' })) as string[]), userId])];
  }
  // One list long enough for the player's own place too; far down, the place is left out.
  const load = () => ranking(from, null, only, 5000);
  const rows = await (only ? load() : shared(span, load));
  const last = weekOf(now, 1);
  const champions = span === 'week' && !only ? await shared(`won-${last.key}`, () => ranking(last.start, last.end, null, 3)) : [];
  const top = rows.slice(0, TOP);
  const place = rows.findIndex((r) => r.id === userId);
  const mine = rows[place];
  const shown = place >= TOP ? [...top, mine!] : top;
  const [people, totals] = await Promise.all([
    peopleOf([...shown, ...champions].map((r) => r.id)),
    ArenaPlayer.find({ user_id: { $in: shown.map((r) => r.id) } }, { user_id: 1, xp: 1 }).lean(),
  ]);
  const total = new Map(totals.map((p) => [p.user_id, p.xp]));
  const dto = (r: Row, i: number) => ({ rank: i + 1, ...people.get(r.id)!, xp: r.xp, totalXp: total.get(r.id) ?? r.xp, online: isOnline(r.id), me: r.id === userId });
  return {
    items: top.map(dto).filter((r) => r.id),
    me: mine ? dto(mine, place) : null,
    players: rows.length,
    champions: champions.flatMap((r, i) => (people.has(r.id) ? [{ rank: i + 1, name: people.get(r.id)!.name, xp: r.xp }] : [])),
    endsAt: span === 'week' ? weekOf(now).end : span === 'season' ? seasonOf(now).end : null,
  };
}

export async function setHidden(userId: string, hidden: boolean) {
  await ArenaPlayer.updateOne({ user_id: userId }, { $set: { hidden } }, { upsert: true });
  kept.clear();
}

/** A closed account's running duels end. With `erase` (deleted for good) everything it did here goes too. */
export async function removeUserArenaData(userId: string, erase: boolean) {
  const mine = { $or: [{ creator_id: userId }, { opponent_id: userId }] };
  const running = await Duel.find({ ...mine, state: { $in: ['OPEN', 'ACTIVE'] } }, { questions: 0 }).lean();
  await Duel.updateMany({ _id: { $in: running.map((d) => d._id) } }, { $set: { state: 'CANCELLED' } });
  tellUsers(running.flatMap((d) => [d.creator_id, d.opponent_id]).filter((id): id is string => !!id && id !== userId), { type: 'arena', duelId: null, what: 'declined' });
  kept.clear();
  if (!erase) return 0;
  await Promise.all([
    ArenaPlayer.deleteMany({ user_id: userId }),
    TriviaRound.deleteMany({ user_id: userId }),
    XpEvent.updateMany({ other_id: userId }, { $set: { other_id: null } }),
    // The other player keeps the result, without the name.
    Duel.updateMany({ creator_id: userId }, { $set: { creator_id: null } }),
    Duel.updateMany({ opponent_id: userId }, { $set: { opponent_id: null } }),
    Duel.updateMany({ winner_id: userId }, { $set: { winner_id: 'deleted' } }),
  ]);
  return (await XpEvent.deleteMany({ user_id: userId })).deletedCount ?? 0;
}
