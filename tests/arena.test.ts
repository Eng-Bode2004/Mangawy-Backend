// The Arena: XP only for what really happened, trivia nobody can cheat, duels
// between two people, and leaderboards of real accounts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { Anime, AnimeCharacter, AnimeEpisode, AnimeSeason, Character, Person } from '../Modules/Anime_Services/Models';
import { ArenaPlayer, Duel, TriviaRound, XpEvent, arenaModels } from '../Modules/Arena_Services/Models';
import { leaderboard, overview, removeUserArenaData } from '../Modules/Arena_Services/Services/players';
import { forgetPool } from '../Modules/Arena_Services/Services/questions';
import { DAILY_LISTS, claim, dailyFor, weeklyFor } from '../Modules/Arena_Services/Services/quests';
import { dayKey, dayOf, seasonOf, streakOf, weekOf } from '../Modules/Arena_Services/Services/time';
import { award, backfillArena, syncWatching } from '../Modules/Arena_Services/Services/xp';
import { initIdentity } from '../Modules/Identity_Services';
import { User } from '../Modules/Identity_Services/Models';
import { WatchingHistory } from '../Modules/Progress_Services/Models';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
type Json = any;
type Who = { id: string; token: string; name: string };

async function api(method: string, url: string, body?: unknown, who?: Who) {
  const res = await fetch(`${base}/api/v1${url}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${who.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
let n = 0;
async function account(name = `player_${++n}`): Promise<Who> {
  const r = await api('POST', '/auth/register', { username: name, email: `${name}@example.com`, password: 'correct-horse-1', accountType: 'USER' });
  expect(r.status).toBe(201);
  return { id: r.body.me.user.id, token: r.body.accessToken, name };
}
const MIN = 60_000;
/** An episode played for `minutes` of real time, finished at `end`. */
async function watched(who: Who, episode: { _id: string; anime_id: string }, minutes = 20, end = new Date(), seconds = minutes * 60) {
  await WatchingHistory.create({ user_id: who.id, anime_id: episode.anime_id, episode_id: episode._id, started_at: new Date(end.getTime() - minutes * MIN), completed_at: end, client_updated_at: end, watched_seconds: seconds, duration_seconds: 1440, completion_percentage: 100 });
}
let titles: { anime: Json; episodes: Json[] }[] = [];
let movie: { anime: Json; episodes: Json[] };
async function title(name: string, i: number, format: 'TV' | 'MOVIE' = 'TV') {
  const anime = await Anime.create({ title: name, format, status: 'FINISHED', is_published: true, popularity_score: 1000 - i, studios: [`Studio ${i}`], season_year: 2001 + i, episode_duration_minutes: format === 'MOVIE' ? 100 : 24 });
  const season = await AnimeSeason.create({ anime_id: anime._id, season_number: 1 });
  const episodes = [];
  for (let e = 1; e <= (format === 'MOVIE' ? 1 : 6); e++) episodes.push(await AnimeEpisode.create({ anime_season_id: season._id, anime_id: anime._id, episode_number: e, is_published: true, duration_seconds: format === 'MOVIE' ? 6000 : 1440 }));
  const actor = await Person.create({ anilist_id: 100 + i, name: `Actor ${i}`, name_tokens: [] });
  const character = await Character.create({ anilist_id: 200 + i, name: `Hero ${i}`, name_tokens: [] });
  await AnimeCharacter.create({ anime_id: anime._id, character_id: character._id, role: 'MAIN', voice_actor_ids: [actor._id] });
  return { anime, episodes };
}
/** Plays a round, getting the first `right` questions right. */
async function playRound(who: Who, roundId: string, right: number) {
  const { questions } = (await TriviaRound.findById(roundId).lean())!;
  let last: Json;
  for (let i = 0; i < questions.length && !last?.body.finished; i++) {
    expect((await api('POST', `/arena/rounds/${roundId}/question`, {}, who)).status).toBe(200);
    const a = questions[i]!.answer;
    last = await api('POST', `/arena/rounds/${roundId}/answer`, { index: i, choice: i < right ? a : (a + 1) % 4 }, who);
    expect(last.status).toBe(200);
  }
  return last.body as Json;
}
const playDuel = async (who: Who, duelId: string, right: number) => playRound(who, (await api('POST', `/arena/duels/${duelId}/play`, {}, who)).body.id, right);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('arena'));
  await initIdentity();
  for (const m of arenaModels) await (m as unknown as { syncIndexes(): Promise<unknown> }).syncIndexes();
  const names = ['Bleach', 'Monster', 'Trigun', 'Haikyuu', 'Gintama', 'Berserk', 'Dororo', 'Akira'];
  for (const [i, name] of names.entries()) titles.push(await title(name, i));
  movie = await title('Paprika', 9, 'MOVIE');
  server = createApp({ mailer: new MemoryMailer(), oauth: { verify: async () => { throw new Error('unused'); } } as never }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await disconnectMongo();
  await mongo.stop();
});

describe('time in Egypt', () => {
  test('days, weeks and seasons start at midnight in Cairo, summer time included', () => {
    expect(dayKey(new Date('2026-12-22T21:59:59Z'))).toBe('2026-12-22');
    expect(dayKey(new Date('2026-12-22T22:00:00Z'))).toBe('2026-12-23');
    expect(dayOf(new Date('2026-07-10T12:00:00Z')).start.toISOString()).toBe('2026-07-09T21:00:00.000Z');
    const week = weekOf(new Date('2026-12-22T10:00:00Z'));
    expect([week.key, week.start.toISOString(), week.end.toISOString()]).toEqual(['2026-12-21', '2026-12-20T22:00:00.000Z', '2026-12-27T22:00:00.000Z']);
    expect(weekOf(new Date('2027-01-01T10:00:00Z'), 1).key).toBe('2026-12-21');
    // The clock goes back on the last Thursday of October: that week is an hour longer.
    const long = weekOf(new Date('2026-10-28T10:00:00Z'));
    expect((long.end.getTime() - long.start.getTime()) / 3600_000).toBe(169);
    expect(seasonOf(new Date('2027-01-15T00:00:00Z'))).toMatchObject({ name: 'winter', key: 'winter-2026', start: new Date('2026-11-30T22:00:00Z') });
  });
  test('streaks', () => {
    expect(streakOf(['2026-12-20', '2026-12-21', '2026-12-22'], '2026-12-22')).toEqual({ current: 3, best: 3, today: true });
    expect(streakOf(['2026-12-20', '2026-12-21'], '2026-12-22')).toEqual({ current: 2, best: 2, today: false });
    expect(streakOf(['2026-02-28', '2026-03-01', '2026-03-05'], '2026-12-22')).toEqual({ current: 0, best: 2, today: false });
    expect(streakOf([], '2026-12-22')).toEqual({ current: 0, best: 0, today: false });
  });
});

describe('XP for watching', () => {
  test('a new account starts at zero, with nobody invented', async () => {
    const a = await account();
    const me = (await api('GET', '/arena/me', undefined, a)).body;
    expect(me).toMatchObject({ xp: 0, weekXp: 0, streak: { current: 0 }, recent: [], stats: { episodes: 0 } });
    expect((await api('GET', '/arena/leaderboard?span=all', undefined, a)).body).toMatchObject({ items: [], me: null, champions: [] });
    expect((await api('GET', '/arena/me')).status).toBe(401);
  });

  test('a watched episode gives XP once; pressing "watched" without watching gives none', async () => {
    const a = await account();
    const [one, two, three] = titles[0]!.episodes;
    await watched(a, one!);
    await watched(a, one!);
    await syncWatching(a.id);
    await syncWatching(a.id);
    expect((await overview(a.id)).xp).toBe(10);
    // The button alone.
    expect((await api('POST', `/progress/episodes/${two!._id}/complete`, {}, a)).body.completed).toBe(true);
    // Says it played 24 minutes, in one minute.
    await watched(a, three!, 1, new Date(), 1440);
    // Open for a long time without playing.
    await watched(a, titles[1]!.episodes[0]!, 60, new Date(), 30);
    expect((await overview(a.id)).xp).toBe(10);
    // Really watched later: counts then.
    await watched(a, two!, 15);
    expect((await overview(a.id)).xp).toBe(20);
  });

  test('films give more, days are capped, and history from before the Arena counts', async () => {
    const a = await account();
    await watched(a, movie.episodes[0]!, 90);
    await backfillArena();
    expect(await ArenaPlayer.findOne({ user_id: a.id }).lean()).toMatchObject({ xp: 30 });
    const now = new Date();
    for (let i = 0; i < 24; i++) await award(a.id, 'EPISODE', `other-${i}`, 10, now);
    await watched(a, titles[0]!.episodes[0]!);
    await syncWatching(a.id);
    expect(await XpEvent.findOne({ user_id: a.id, ref: titles[0]!.episodes[0]!._id }).lean()).toMatchObject({ xp: 0 });
  });
});

describe('quests', () => {
  test('count what happened, pay once, and refuse when unfinished', async () => {
    const a = await account();
    expect((await api('POST', '/arena/quests/weekly-episodes/claim', {}, a)).body.error.details.reason).toBe('NOT_FINISHED');
    expect((await api('POST', '/arena/quests/nope/claim', {}, a)).status).toBe(404);
    for (const e of titles[2]!.episodes.slice(0, 5)) await watched(a, e);
    const before = await overview(a.id);
    expect(before.xp).toBe(50);
    // The first quest of the day is always about watching.
    expect(before.daily.items[0]).toMatchObject({ id: dailyFor(a.id, dayKey(new Date()))[0]!.id, claimed: false });
    expect(before.daily.items[0]!.value).toBeGreaterThan(0);
    expect(before.weekly.items.find((q) => q.id === 'weekly-episodes')).toMatchObject({ value: 5, target: 5, claimed: false });
    expect(before.weekly.items.find((q) => q.id === 'weekly-new-series')).toMatchObject({ value: 1 });
    await Promise.all([1, 2, 3].map(() => api('POST', '/arena/quests/weekly-episodes/claim', {}, a)));
    const after = await overview(a.id);
    expect(after.xp).toBe(110);
    expect(after.weekly.items.find((q) => q.id === 'weekly-episodes')!.claimed).toBe(true);
    expect(after.season.tasks.find((t) => t.id === 'season-quests')!.value).toBe(1);
    expect((await claim(a.id, 'season').catch((e) => e)).details).toEqual({ reason: 'NOT_FINISHED' });
  });

  test('every player gets one from each list, others tomorrow, and the week changes', () => {
    const day = dailyFor('someone', '2026-12-22');
    expect(day.map((q, i) => DAILY_LISTS[i]!.includes(q))).toEqual([true, true, true]);
    expect(dailyFor('someone', '2026-12-22')).toEqual(day);
    const seen = new Set(Array.from({ length: 30 }, (_, i) => dailyFor('someone', `2026-11-${i + 1}`).map((q) => q.id)).flat());
    expect(seen.size).toBe(9);
    const weeks = Array.from({ length: 12 }, (_, i) => weeklyFor(`2026-w${i}`));
    expect(weeks.every((w) => new Set(w.map((q) => q.id)).size === 6)).toBe(true);
    expect(new Set(weeks.flat().map((q) => q.id)).size).toBe(10);
  });

  test('one swap a day, and collecting everything opens the bonus once', async () => {
    const a = await account();
    const items = async () => (await api('GET', '/arena/me', undefined, a)).body.daily;
    const before = await items();
    expect(before.canSwap).toBe(true);
    const [, second, third] = before.items.map((q: Json) => q.id);
    const both = await Promise.all([second, third].map((id) => api('POST', `/arena/quests/${id}/swap`, {}, a)));
    expect(both.some((r) => r.status === 200)).toBe(true);
    const after = await items();
    expect(after.canSwap).toBe(false);
    expect(after.items.filter((q: Json, i: number) => q.id !== before.items[i].id)).toHaveLength(1);
    expect((await api('POST', `/arena/quests/${after.items[1].id}/swap`, {}, a)).body.error.details.reason).toBe('SWAPPED');

    // Enough of everything for whatever three quests this player was given.
    for (const e of [...titles[4]!.episodes.slice(0, 2), titles[5]!.episodes[0]!]) await watched(a, e);
    await playRound(a, (await api('POST', '/arena/trivia', { mode: 'DAILY' }, a)).body.id, 7);
    await playRound(a, (await api('POST', '/arena/trivia', { mode: 'SURVIVAL' }, a)).body.id, 99);
    await playRound(a, (await api('POST', '/arena/trivia', {}, a)).body.id, 5);
    const b = await account();
    const d = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
    await playDuel(a, d.id, 5);
    await playDuel(b, d.id, 0);
    expect((await items()).bonus).toMatchObject({ value: 0, target: 3, claimed: false });
    const xp = (await overview(a.id)).xp;
    const got = (await api('POST', '/arena/quests/claim-all', {}, a)).body;
    expect((await items()).bonus).toMatchObject({ value: 3, claimed: true });
    expect(got.count).toBeGreaterThanOrEqual(4);
    expect((await overview(a.id)).xp).toBe(xp + got.xp);
    expect((await api('POST', '/arena/quests/claim-all', {}, a)).body).toEqual({ xp: 0, count: 0 });
  });

  test('a series started before this week is not new', async () => {
    const a = await account();
    await watched(a, titles[3]!.episodes[0]!, 20, new Date(Date.now() - 9 * 24 * 60 * MIN));
    await watched(a, titles[3]!.episodes[1]!);
    expect((await overview(a.id)).weekly.items.find((q) => q.id === 'weekly-new-series')!.value).toBe(0);
  });
});

describe('trivia', () => {
  test('questions are fair, answers stay on the server, and XP follows the score', async () => {
    const a = await account();
    const round = (await api('POST', '/arena/trivia', {}, a)).body;
    expect(round).toMatchObject({ total: 5, index: 0, question: null, finished: false });
    const saved = (await TriviaRound.findById(round.id).lean())!;
    for (const q of saved.questions) {
      expect(new Set(q.options).size).toBe(4);
      const t = titles.concat(movie).find((x) => x.anime.title === (q.show ?? q.subject) || x.anime.title === q.options[q.answer])!;
      if (q.kind === 'year') expect(q.options[q.answer]).toBe(String(t.anime.season_year));
      if (q.kind === 'oldest') expect(Math.min(...q.options.map((o) => titles.concat(movie).find((x) => x.anime.title === o)!.anime.season_year))).toBe(t.anime.season_year);
      if (q.kind === 'studio') expect(q.options[q.answer]).toBe(t.anime.studios[0]);
      if (q.kind === 'voiceActor') expect(q.options[q.answer]!.split(' ')[1]).toBe(q.subject.split(' ')[1]!);
    }
    const open = await api('POST', `/arena/rounds/${round.id}/question`, {}, a);
    expect(JSON.stringify(open.body.question)).not.toContain('answer');
    expect(open.body.review).toBeNull();
    expect(open.body.msLeft).toBeGreaterThan(15_000);
    // Starting again gives the same round, not easier questions.
    expect((await api('POST', '/arena/trivia', {}, a)).body.id).toBe(round.id);
    // Not someone else's, and not a question that is not open.
    const b = await account();
    expect((await api('POST', `/arena/rounds/${round.id}/answer`, { index: 0, choice: 0 }, b)).status).toBe(404);
    expect((await api('POST', `/arena/rounds/${round.id}/answer`, { index: 1, choice: 0 }, a)).status).toBe(409);
    const end = await playRound(a, round.id, 5);
    expect(end).toMatchObject({ finished: true, correct: 5, xp: 35 });
    expect(end.points).toBeGreaterThan(600);
    const me = await overview(a.id);
    expect(me).toMatchObject({ xp: 35, streak: { current: 1, today: true }, trivia: { xpRoundsLeft: 4 } });
    expect(me.badges.find((x) => x.id === 'trivia-perfect')!.earned).toBe(true);
  });

  test('an answer counts once, and a late one is wrong', async () => {
    const a = await account();
    const { id } = (await api('POST', '/arena/trivia', {}, a)).body;
    const { questions } = (await TriviaRound.findById(id).lean())!;
    await api('POST', `/arena/rounds/${id}/question`, {}, a);
    const right = questions[0]!.answer;
    const both = await Promise.all([right, (right + 1) % 4].map((choice) => api('POST', `/arena/rounds/${id}/answer`, { index: 0, choice }, a)));
    expect(both.every((r) => r.body.answers.length === 1)).toBe(true);
    await api('POST', `/arena/rounds/${id}/question`, {}, a);
    await TriviaRound.updateOne({ _id: id }, { $set: { opened_at: new Date(Date.now() - 60_000) } });
    const late = (await api('POST', `/arena/rounds/${id}/answer`, { index: 1, choice: questions[1]!.answer }, a)).body;
    expect(late.answers[1]).toMatchObject({ correct: false, points: 0 });
    // Left the page: the open question is lost, the next one opens.
    await api('POST', `/arena/rounds/${id}/question`, {}, a);
    await TriviaRound.updateOne({ _id: id }, { $set: { opened_at: new Date(Date.now() - 60_000) } });
    expect((await api('POST', `/arena/rounds/${id}/question`, {}, a)).body).toMatchObject({ index: 3 });
  });

  test('after five rounds a day it is for fun', async () => {
    const a = await account();
    const xp = [];
    for (let i = 0; i < 6; i++) xp.push((await playRound(a, (await api('POST', '/arena/trivia', {}, a)).body.id, 2)).xp);
    expect(xp).toEqual([10, 10, 10, 10, 10, 0]);
  });
});

describe('trivia modes', () => {
  const start = async (who: Who, want: object) => (await api('POST', '/arena/trivia', want, who)).body;

  test('daily challenge: same questions for everyone, once, without helps, with its own board', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    const rounds = await Promise.all([a, b, c].map((w) => start(w, { mode: 'DAILY' })));
    expect(rounds[0]).toMatchObject({ mode: 'DAILY', total: 7, helps: null, lives: null });
    const stored = await TriviaRound.find({ _id: { $in: rounds.map((r) => r.id) } }).lean();
    expect(stored[1]!.questions).toEqual(stored[0]!.questions);
    expect(stored[2]!.questions).toEqual(stored[0]!.questions);
    await api('POST', `/arena/rounds/${rounds[0].id}/question`, {}, a);
    expect((await api('POST', `/arena/rounds/${rounds[0].id}/help`, { kind: 'fifty' }, a)).body.error.details.reason).toBe('NO_HELPS');
    expect(await playRound(a, rounds[0].id, 7)).toMatchObject({ finished: true, correct: 7, xp: 7 * 8 + 15 });
    await playRound(b, rounds[1].id, 3);
    await playRound(c, rounds[2].id, 6);
    // Coming back shows the result, not a second try. It does not use up a normal round either.
    expect(await start(a, { mode: 'DAILY' })).toMatchObject({ id: rounds[0].id, finished: true, xp: 71 });
    expect((await overview(a.id)).trivia).toMatchObject({ xpRoundsLeft: 5, daily: { finished: true, correct: 7, total: 7 } });
    await api('PATCH', '/arena/me', { hidden: true }, c);
    const { items } = (await api('GET', '/arena/trivia/board?mode=DAILY', undefined, b)).body;
    const place = (w: Who) => items.findIndex((p: Json) => p.id === w.id);
    expect(place(a)).toBeGreaterThanOrEqual(0);
    expect(place(b)).toBeGreaterThan(place(a));
    expect(place(c)).toBe(-1);
    expect(items[place(b)]).toMatchObject({ me: true, correct: 3 });
  });

  test('survival ends at the third mistake', async () => {
    const a = await account();
    const round = await start(a, { mode: 'SURVIVAL' });
    expect(round).toMatchObject({ mode: 'SURVIVAL', lives: 3 });
    const { questions } = (await TriviaRound.findById(round.id).lean())!;
    expect(questions[0]!.level).toBe('easy');
    let last: Json;
    for (const [i, right] of [true, false, true, false, false].entries()) {
      await api('POST', `/arena/rounds/${round.id}/question`, {}, a);
      last = (await api('POST', `/arena/rounds/${round.id}/answer`, { index: i, choice: right ? questions[i]!.answer : null }, a)).body;
    }
    expect(last).toMatchObject({ finished: true, lives: 0, correct: 2, xp: 4 });
    expect(last.review).toHaveLength(5);
    expect((await overview(a.id)).trivia.survival).toEqual({ best: 2, bestThisWeek: 2 });
    expect((await start(a, { mode: 'SURVIVAL' })).id).not.toBe(round.id);
  });

  test('topics and levels: harder is quicker and worth more; an empty topic says so', async () => {
    const a = await account();
    const hard = await start(a, { topic: 'facts', level: 'hard' });
    expect(hard).toMatchObject({ topic: 'facts', level: 'hard', seconds: 12 });
    const kinds = (await TriviaRound.findById(hard.id).lean())!.questions.map((q) => q.kind);
    expect(kinds.every((k) => ['studio', 'year', 'oldest', 'episodes'].includes(k))).toBe(true);
    expect(await playRound(a, hard.id, 5)).toMatchObject({ xp: 5 * 7 + 10 });
    expect((await overview(a.id)).badges.find((x) => x.id === 'trivia-hard')!.earned).toBe(true);
    // The test catalogue has no pictures.
    expect((await api('POST', '/arena/trivia', { topic: 'pictures' }, a)).body.error.details.reason).toBe('TOPIC_EMPTY');
    expect((await api('POST', '/arena/trivia', { topic: 'nope' }, a)).status).toBe(400);
  });

  test('helps: each once, and none gives the answer away', async () => {
    const a = await account();
    const round = await start(a, {});
    const use = (kind: string) => api('POST', `/arena/rounds/${round.id}/help`, { kind }, a);
    expect((await use('fifty')).body.error.details.reason).toBe('NOT_OPEN');
    await api('POST', `/arena/rounds/${round.id}/question`, {}, a);
    const stored = async () => (await TriviaRound.findById(round.id).lean())!;
    const first = (await use('fifty')).body;
    expect(first.hidden).toHaveLength(2);
    expect(first.hidden).not.toContain((await stored()).questions[0]!.answer);
    expect(first.helps).toEqual({ fifty: false, time: true, swap: true });
    expect((await use('fifty')).body.hidden).toEqual(first.hidden);
    const longer = (await use('time')).body;
    expect(longer.seconds).toBe(30);
    expect(longer.msLeft).toBeGreaterThan(20_000);
    const old = (await stored()).questions[0]!.subject;
    const swapped = (await use('swap')).body;
    expect((await stored()).questions[0]!.subject).not.toBe(old);
    expect(swapped).toMatchObject({ index: 0, hidden: [], seconds: 20, helps: { fifty: false, time: false, swap: false } });
    // The subject is the answer here, so it must not be sent before answering.
    await TriviaRound.updateOne({ _id: round.id }, { $set: { 'questions.0.kind': 'oldest' } });
    expect((await api('POST', `/arena/rounds/${round.id}/question`, {}, a)).body.question.subject).toBe('');
  });
});

describe('players and groups', () => {
  test('a card shows badges and results against you, unless hidden', async () => {
    const [a, b] = [await account(), await account()];
    await watched(a, titles[0]!.episodes[0]!);
    await syncWatching(a.id);
    const d = (await api('POST', '/arena/duels/challenge', { userId: b.id, topic: 'facts' }, a)).body;
    expect(d.topic).toBe('facts');
    await playDuel(a, d.id, 5);
    await playDuel(b, d.id, 1);
    expect((await api('PATCH', '/arena/me', { badge: 'duel-50' }, a)).body.error.details.reason).toBe('BADGE_LOCKED');
    expect((await api('PATCH', '/arena/me', { badge: 'duel-1' }, a)).body).toEqual({ hidden: false, badge: { id: 'duel-1', emoji: '⚔️' } });
    const card = (await api('GET', `/arena/players/${a.id}`, undefined, b)).body;
    expect(card).toMatchObject({ username: a.name, me: false, badge: { id: 'duel-1' }, versus: { won: 0, lost: 1, draws: 0 }, stats: { episodes: 1, duels: { won: 1 } } });
    expect(card.badges.map((x: Json) => x.id)).toContain('first-episode');
    expect(JSON.stringify(card)).not.toContain('@example.com');
    await api('PATCH', '/arena/me', { hidden: true }, a);
    expect((await api('GET', `/arena/players/${a.id}`, undefined, b)).status).toBe(403);
    expect((await api('GET', `/arena/players/${a.id}`, undefined, a)).status).toBe(200);
    expect((await api('GET', `/arena/players/${crypto.randomUUID()}`, undefined, a)).status).toBe(404);
  });

  test('groups are ranked by what members earned; private ones only for members', async () => {
    const [a, b] = [await account(), await account()];
    await award(a.id, 'QUEST', 'g', 40_000);
    await award(b.id, 'QUEST', 'g', 30_000);
    const make = async (name: string, visibility: string) => (await api('POST', '/community/groups', { name, emoji: '⚔️', visibility }, a)).body;
    const [open, secret] = [await make('Open crew', 'PUBLIC'), await make('Secret crew', 'PRIVATE')];
    await api('POST', `/community/groups/${open.id}/join`, {}, b);
    const board = async (w: Who) => (await api('GET', '/arena/groups?span=season', undefined, w)).body.items as Json[];
    const mine = await board(a);
    expect(mine[0]).toMatchObject({ id: open.id, rank: 1, xp: 70_000, mine: true, members: 2 });
    expect(mine.find((g) => g.id === secret.id)).toMatchObject({ xp: 40_000 });
    expect((await board(b)).some((g) => g.id === secret.id)).toBe(false);
    // Their points would lead the leaderboards below.
    for (const w of [a, b]) await removeUserArenaData(w.id, true);
  });
});

describe('duels', () => {
  test('two people looking for an opponent meet, and the better score wins', async () => {
    const [a, b] = [await account(), await account()];
    const waiting = (await api('POST', '/arena/duels/find', {}, a)).body;
    expect(waiting).toMatchObject({ state: 'OPEN', myTurn: true, other: null });
    // Looking again does not start a second one, or a duel with yourself.
    expect((await api('POST', '/arena/duels/find', {}, a)).body.id).toBe(waiting.id);
    await playDuel(a, waiting.id, 4);
    const joined = (await api('POST', '/arena/duels/find', {}, b)).body;
    expect(joined).toMatchObject({ id: waiting.id, state: 'ACTIVE', myTurn: true, theyPlayed: true, them: null, other: { username: a.name } });
    expect((await api('GET', '/arena/me', undefined, b)).body.duelsWaiting).toBe(1);
    await playDuel(b, joined.id, 2);
    const mine = (await api('GET', `/arena/duels/${joined.id}`, undefined, a)).body;
    expect(mine).toMatchObject({ state: 'FINISHED', outcome: 'won', xp: 30, me: { correct: 4 }, them: { correct: 2 } });
    expect((await api('GET', '/arena/duels', undefined, b)).body.items[0]).toMatchObject({ outcome: 'lost', xp: 5 });
    expect((await overview(a.id)).stats.duels).toEqual({ won: 1, lost: 0, draws: 0 });
    // Both had the same questions.
    const [x, y] = await TriviaRound.find({ duel_id: joined.id }).lean();
    expect(x!.questions).toEqual(y!.questions);
    expect((await api('POST', `/arena/duels/${joined.id}/play`, {}, a)).body.finished).toBe(true);
  });

  test('a link is for one person; outsiders cannot look in or play', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    const d = (await api('POST', '/arena/duels/link', {}, a)).body;
    expect((await api('GET', `/arena/duels/${d.id}`, undefined, b)).body).toMatchObject({ joined: false, other: { username: a.name }, state: 'OPEN' });
    expect((await api('POST', `/arena/duels/${d.id}/play`, {}, b)).status).toBe(404);
    // Someone looking for a random opponent is not put into a private one.
    expect((await api('POST', '/arena/duels/find', {}, c)).body.id).not.toBe(d.id);
    const taken = await Promise.all([b, c].map((w) => api('POST', `/arena/duels/${d.id}/accept`, {}, w)));
    expect(taken.map((r) => r.status).sort()).toEqual([200, 404]);
    const outsider = taken[0]!.status === 200 ? c : b;
    expect((await api('GET', `/arena/duels/${d.id}`, undefined, outsider)).status).toBe(404);
  });

  test('a challenge can be turned down, and friends cannot farm XP', async () => {
    const [a, b] = [await account(), await account()];
    expect((await api('POST', '/arena/duels/challenge', { userId: a.id }, a)).body.error.details.reason).toBe('SELF');
    const d = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
    expect((await api('POST', '/arena/duels/challenge', { userId: a.id }, b)).body.id).toBe(d.id);
    expect((await api('POST', `/arena/duels/${d.id}/decline`, {}, b)).status).toBe(200);
    const xp = [];
    for (let i = 0; i < 2; i++) {
      const x = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
      await playDuel(a, x.id, 5);
      expect((await api('POST', `/arena/duels/${x.id}/decline`, {}, a)).body.error.details.reason).toBe('ALREADY_PLAYING');
      await playDuel(b, x.id, 0);
      xp.push((await api('GET', `/arena/duels/${x.id}`, undefined, a)).body.xp);
    }
    expect(xp).toEqual([30, 0]);
  });

  test('after two days: no win over someone who never came, but one over someone who gave up', async () => {
    const [a, b] = [await account(), await account()];
    const old = { expires_at: new Date(Date.now() - 1000) };
    const never = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
    await playDuel(a, never.id, 5);
    await Duel.updateOne({ _id: never.id }, { $set: old });
    expect((await api('GET', `/arena/duels/${never.id}`, undefined, a)).body).toMatchObject({ state: 'EXPIRED', outcome: null, xp: 0 });
    const left = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
    await playDuel(a, left.id, 1);
    await api('POST', `/arena/duels/${left.id}/play`, {}, b);
    await Duel.updateOne({ _id: left.id }, { $set: old });
    expect((await api('GET', `/arena/duels/${left.id}`, undefined, a)).body).toMatchObject({ state: 'FINISHED', outcome: 'won', xp: 30 });
  });
});

describe('leaderboards', () => {
  test('real accounts by XP: this week, all time, my groups; hidden and banned people are left out', async () => {
    const [a, b, c, d] = [await account('zoro_1'), await account('nami_1'), await account('sanji_1'), await account('robin_1')];
    const week = weekOf(new Date());
    await award(a.id, 'QUEST', 'x', 5000);
    await award(b.id, 'QUEST', 'x', 6000);
    await award(b.id, 'QUEST', 'old', 3000, new Date(week.start.getTime() - 3600_000));
    await award(c.id, 'QUEST', 'x', 8000);
    await award(d.id, 'QUEST', 'old', 20000, new Date(week.start.getTime() - 3600_000));
    const names = (l: Json) => l.items.map((p: Json) => p.username).filter((u: string) => /_1$/.test(u) && !u.startsWith('player'));
    const get = async (q: string, who = a) => (await api('GET', `/arena/leaderboard?${q}`, undefined, who)).body;
    let board = await get('span=week');
    expect(names(board)).toEqual(['sanji_1', 'nami_1', 'zoro_1']);
    expect(board.me).toMatchObject({ rank: 3, xp: 5000, me: true });
    expect(board.champions[0]).toMatchObject({ rank: 1, name: 'robin_1', xp: 20000 });
    expect(names(await get('span=all'))).toEqual(['robin_1', 'nami_1', 'sanji_1', 'zoro_1']);
    // Hidden by choice; banned by an admin.
    expect((await api('PATCH', '/arena/me', { hidden: true }, c)).body.hidden).toBe(true);
    await User.updateOne({ _id: d.id }, { $set: { account_status: 'BANNED' } });
    expect(names(await get('span=week'))).toEqual(['nami_1', 'zoro_1']);
    expect(names(await get('span=all'))).toEqual(['nami_1', 'zoro_1']);
    expect((await get('span=week', c)).me).toBeNull();
    // My groups: only people I share a group with, and me.
    expect(names(await get('span=week&group=groups'))).toEqual(['zoro_1']);
    const g = (await api('POST', '/community/groups', { name: 'Crew', emoji: '⚔️', visibility: 'PUBLIC' }, a)).body;
    await api('POST', `/community/groups/${g.id}/join`, {}, b);
    expect(names(await get('span=week&group=groups'))).toEqual(['nami_1', 'zoro_1']);
  });

  test('deleting an account removes what it did here; the opponent keeps the result', async () => {
    const [a, b] = [await account(), await account()];
    const x = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
    await playDuel(a, x.id, 5);
    await playDuel(b, x.id, 1);
    const running = (await api('POST', '/arena/duels/challenge', { userId: b.id }, a)).body;
    await removeUserArenaData(a.id, true);
    expect(await XpEvent.countDocuments({ user_id: a.id })).toBe(0);
    expect(await TriviaRound.countDocuments({ user_id: a.id })).toBe(0);
    expect((await api('GET', `/arena/duels/${x.id}`, undefined, b)).body).toMatchObject({ outcome: 'lost', other: null });
    expect((await Duel.findById(running.id).lean())!.state).toBe('CANCELLED');
    expect((await leaderboard(b.id, 'all', 'everyone')).items.some((p) => p.id === a.id)).toBe(false);
  });
});

test('trivia says so when the catalogue is too small', async () => {
  const a = await account();
  await Anime.updateMany({}, { $set: { is_published: false } });
  forgetPool();
  expect((await api('POST', '/arena/trivia', {}, a)).body.error.details.reason).toBe('TRIVIA_EMPTY');
  expect((await overview(a.id)).trivia.open).toBe(false);
});
