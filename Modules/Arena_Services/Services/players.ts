// A player's page and the leaderboards. Everyone listed is a real account.
import { USABLE_STATUSES } from '../../../common/constants';
import { AppError, notFound } from '../../../common/errors';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { ChatGroup, ChatMember } from '../../Community_Services/Models';
import { peopleOf } from '../../Community_Services/Services/groups';
import { isOnline, tellUsers } from '../../Community_Services/Services/hub';
import { photoUrl } from '../../Community_Services/Services/images';
import { User } from '../../Identity_Services/Models';
import { ArenaPlayer, Duel, TriviaRound, XpEvent } from '../Models';
import { duelStats, turnsOf, versus } from './duels';
import { PLAYED, SEASON_BADGES, quests, targetOf } from './quests';
import { dayKey, seasonOf, streakOf, weekOf, type SeasonName } from './time';
import { WON, triviaOf } from './trivia';
import { DAILY, XP, syncWatching } from './xp';

const sumSince = async (userId: string, from: Date) =>
  (await XpEvent.aggregate<{ xp: number }>([{ $match: { user_id: userId, at: { $gte: from } } }, { $group: { _id: null, xp: { $sum: '$xp' } } }]))[0]?.xp ?? 0;

/** Every badge with how far along the player is, and the totals behind them. */
async function badges(userId: string, duelsWon: number, bestStreak: number) {
  const [watched, triviaWins, [rounds], seasons] = await Promise.all([
    XpEvent.aggregate<{ _id: boolean; n: number }>([{ $match: { user_id: userId, kind: 'EPISODE' } }, { $group: { _id: '$is_movie', n: { $sum: 1 } } }]),
    TriviaRound.countDocuments({ user_id: userId, duel_id: null, finished_at: { $ne: null }, ...WON }),
    TriviaRound.aggregate<{ right: number; perfect: number; dailies: number; survival: number; hard: number }>([
      { $match: { user_id: userId, finished_at: { $ne: null } } },
      { $set: { perfect: { $eq: ['$correct', { $size: '$questions' }] } } },
      {
        $group: {
          _id: null,
          right: { $sum: '$correct' },
          perfect: { $sum: { $cond: ['$perfect', 1, 0] } },
          hard: { $sum: { $cond: [{ $and: ['$perfect', { $eq: ['$level', 'hard'] }] }, 1, 0] } },
          dailies: { $sum: { $cond: [{ $eq: ['$mode', 'DAILY'] }, 1, 0] } },
          survival: { $max: { $cond: [{ $eq: ['$mode', 'SURVIVAL'] }, '$correct', 0] } },
        },
      },
    ]),
    XpEvent.find({ user_id: userId, kind: 'SEASON' }, { ref: 1 }).sort({ at: 1 }).lean(),
  ]);
  const movies = watched.find((w) => w._id)?.n ?? 0;
  const episodes = watched.reduce((s, w) => s + w.n, 0);
  const { right = 0, perfect = 0, dailies = 0, survival = 0, hard = 0 } = rounds ?? {};
  const value: Record<string, number> = { episodes, movies, right, perfect, dailies, survival, hard, triviaWins, duelsWon, bestStreak };
  const list = BADGES.map(({ id, emoji, of, target }) => ({ id, emoji, value: Math.min(value[of]!, target), target, earned: value[of]! >= target }));
  for (const s of seasons) list.push({ id: `season-${s.ref}`, emoji: emojiOf(`season-${s.ref}`)!, value: 1, target: 1, earned: true });
  return { badges: list, episodes, movies, triviaWins, right, survival, dailies };
}

const BADGES = [
  { id: 'first-episode', emoji: '🎬', of: 'episodes', target: 1 },
  { id: 'episodes-10', emoji: '🍿', of: 'episodes', target: 10 },
  { id: 'episodes-50', emoji: '📺', of: 'episodes', target: 50 },
  { id: 'episodes-200', emoji: '🌌', of: 'episodes', target: 200 },
  { id: 'movies-5', emoji: '🎞️', of: 'movies', target: 5 },
  { id: 'trivia-perfect', emoji: '🎯', of: 'perfect', target: 1 },
  { id: 'trivia-hard', emoji: '💎', of: 'hard', target: 1 },
  { id: 'trivia-25', emoji: '🧠', of: 'triviaWins', target: 25 },
  { id: 'right-100', emoji: '📚', of: 'right', target: 100 },
  { id: 'right-1000', emoji: '🎓', of: 'right', target: 1000 },
  { id: 'daily-7', emoji: '📅', of: 'dailies', target: 7 },
  { id: 'daily-30', emoji: '🗓️', of: 'dailies', target: 30 },
  { id: 'survival-10', emoji: '❤️‍🔥', of: 'survival', target: 10 },
  { id: 'survival-25', emoji: '🐉', of: 'survival', target: 25 },
  { id: 'duel-1', emoji: '⚔️', of: 'duelsWon', target: 1 },
  { id: 'duel-10', emoji: '🏆', of: 'duelsWon', target: 10 },
  { id: 'duel-50', emoji: '👑', of: 'duelsWon', target: 50 },
  { id: 'streak-7', emoji: '🔥', of: 'bestStreak', target: 7 },
  { id: 'streak-30', emoji: '☄️', of: 'bestStreak', target: 30 },
];
const emojiOf = (id: string | null | undefined) => (id?.startsWith('season-') ? SEASON_BADGES[id.split('-')[1] as SeasonName] : BADGES.find((b) => b.id === id)?.emoji) ?? null;
const worn = (id: string | null | undefined) => (emojiOf(id) ? { id: id!, emoji: emojiOf(id)! } : null);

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
    questTarget: r.kind === 'QUEST' ? targetOf(r.ref.split('@')[0]!) : null,
    anime: r.anime_id && title.has(r.anime_id) ? { id: r.anime_id, title: title.get(r.anime_id)!, episode: r.is_movie ? null : (number.get(r.ref) ?? null) } : null,
    other: (r.other_id && people.get(r.other_id)?.name) || null,
  }));
}

const CALENDAR_WEEKS = 12;
/** What was done on each of the last twelve weeks' days (days with nothing are left out). */
async function activity(userId: string, now: Date) {
  const from = weekOf(now, CALENDAR_WEEKS - 1);
  const days = await XpEvent.aggregate<{ day: string; n: number }>([
    { $match: { user_id: userId, kind: { $in: PLAYED }, at: { $gte: from.start } } },
    { $group: { _id: '$day', n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, day: '$_id', n: 1 } },
  ]);
  return { from: from.key, today: dayKey(now), days };
}

const daysPlayed = (userId: string) => XpEvent.distinct('day', { user_id: userId, kind: { $in: PLAYED } }) as Promise<string[]>;

export async function overview(userId: string) {
  await syncWatching(userId);
  const now = new Date();
  const [player, weekXp, seasonXp, days, goals, duels, turns, trivia, latest, calendar] = await Promise.all([
    ArenaPlayer.findOne({ user_id: userId }).lean(),
    sumSince(userId, weekOf(now).start),
    sumSince(userId, seasonOf(now).start),
    daysPlayed(userId),
    quests(userId, now),
    duelStats(userId),
    turnsOf(userId),
    triviaOf(userId, now),
    recent(userId),
    activity(userId, now),
  ]);
  const streak = streakOf(days, dayKey(now));
  const { badges: earned, ...totals } = await badges(userId, duels.won, streak.best);
  return {
    xp: player?.xp ?? 0,
    weekXp,
    seasonXp,
    streak,
    ...goals,
    badges: earned,
    badge: worn(player?.badge),
    stats: { ...totals, duels },
    trivia,
    duelsWaiting: turns,
    recent: latest,
    activity: calendar,
    hidden: player?.hidden ?? false,
    rules: { ...XP, daily: DAILY },
  };
}

/** What anyone in the Arena may see of a player. */
export async function playerCard(userId: string, viewerId: string) {
  const [people, player, account] = await Promise.all([peopleOf([userId]), ArenaPlayer.findOne({ user_id: userId }).lean(), User.exists({ _id: userId, account_status: { $in: [...USABLE_STATUSES] } })]);
  const person = people.get(userId);
  if (!person || !account) throw notFound('Player');
  if (player?.hidden && userId !== viewerId) throw new AppError('FORBIDDEN', 'This player keeps their Arena page hidden.', { details: { reason: 'PLAYER_HIDDEN' } });
  const now = new Date();
  const [weekXp, days, duels, against] = await Promise.all([sumSince(userId, weekOf(now).start), daysPlayed(userId), duelStats(userId), versus(viewerId, userId)]);
  const { current, best } = streakOf(days, dayKey(now));
  const { badges: all, ...totals } = await badges(userId, duels.won, best);
  return {
    ...person,
    me: userId === viewerId,
    online: isOnline(userId),
    xp: player?.xp ?? 0,
    weekXp,
    streak: { current, best },
    badge: worn(player?.badge),
    badges: all.filter((b) => b.earned).map(({ id, emoji }) => ({ id, emoji })),
    stats: { ...totals, duels },
    versus: against,
  };
}

export async function updatePlayer(userId: string, patch: { hidden?: boolean; badge?: string | null }) {
  if (patch.badge) {
    const [duels, days] = await Promise.all([duelStats(userId), daysPlayed(userId)]);
    const { badges: all } = await badges(userId, duels.won, streakOf(days, dayKey(new Date())).best);
    if (!all.some((b) => b.id === patch.badge && b.earned)) throw new AppError('CONFLICT', 'You have not earned this badge yet.', { details: { reason: 'BADGE_LOCKED' } });
  }
  const player = await ArenaPlayer.findOneAndUpdate({ user_id: userId }, { $set: patch }, { upsert: true, returnDocument: 'after' }).lean();
  kept.clear();
  return { hidden: player!.hidden, badge: worn(player!.badge) };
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
    ArenaPlayer.find({ user_id: { $in: shown.map((r) => r.id) } }, { user_id: 1, xp: 1, badge: 1 }).lean(),
  ]);
  const about = new Map(totals.map((p) => [p.user_id, p]));
  const dto = (r: Row, i: number) => ({ rank: i + 1, ...people.get(r.id)!, xp: r.xp, totalXp: about.get(r.id)?.xp ?? r.xp, badge: worn(about.get(r.id)?.badge)?.emoji ?? null, online: isOnline(r.id), me: r.id === userId });
  return {
    items: top.map(dto).filter((r) => r.id),
    me: mine ? dto(mine, place) : null,
    players: rows.length,
    champions: champions.flatMap((r, i) => (people.has(r.id) ? [{ rank: i + 1, name: people.get(r.id)!.name, xp: r.xp }] : [])),
    endsAt: span === 'week' ? weekOf(now).end : span === 'season' ? seasonOf(now).end : null,
  };
}

/** Group against group: what the ten best players of each earned. Public groups, and the private ones this person is in. */
const GROUP_PLAYERS = 10;
export async function groupBoard(userId: string, span: Exclude<Span, 'all'>, apiBase: string) {
  const now = new Date();
  const { start, end } = span === 'week' ? weekOf(now) : seasonOf(now);
  const [rows, myPlaces] = await Promise.all([shared(span, () => ranking(start, null, null, 5000)), ChatMember.distinct('group_id', { user_id: userId, state: 'ACTIVE' }) as Promise<string[]>]);
  const xp = new Map(rows.map((r) => [r.id, r.xp]));
  // Only groups where someone earned something can be on the list.
  const members = await ChatMember.aggregate<{ _id: string; users: string[] }>([
    { $match: { user_id: { $in: rows.map((r) => r.id) }, state: 'ACTIVE' } },
    { $group: { _id: '$group_id', users: { $push: '$user_id' } } },
  ]);
  const groups = await ChatGroup.find({ $and: [{ _id: { $in: members.map((m) => m._id) } }, { $or: [{ visibility: 'PUBLIC' }, { _id: { $in: myPlaces } }] }] }).lean();
  const playersOf = new Map(members.map((m) => [m._id, m.users]));
  const scored = groups
    .map((g) => {
      const best = playersOf.get(g._id)!.map((id) => ({ id, xp: xp.get(id)! })).sort((a, b) => b.xp - a.xp).slice(0, GROUP_PLAYERS);
      return { g, best, xp: best.reduce((n, p) => n + p.xp, 0) };
    })
    .sort((a, b) => b.xp - a.xp || a.g.member_count - b.g.member_count)
    .slice(0, 50);
  const people = await peopleOf(scored.flatMap((s) => s.best.slice(0, 3).map((p) => p.id)));
  return {
    items: scored.map(({ g, best, xp: total }, i) => ({
      rank: i + 1,
      id: g._id,
      name: g.name,
      emoji: g.emoji,
      photo: photoUrl(g.photo_media_id, apiBase),
      members: g.member_count,
      xp: total,
      mine: myPlaces.includes(g._id),
      best: best.slice(0, 3).flatMap((p) => people.get(p.id)?.name ?? []),
    })),
    endsAt: end,
  };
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
