// Trivia from the real catalogue. The server picks the questions, keeps the
// answers and times each one, so a score cannot be made up in the browser.
import { AppError, notFound } from '../../../common/errors';
import { normalizeTitle } from '../../../common/titles';
import { Anime, AnimeCharacter, Character, Person } from '../../Anime_Services/Models';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import { TriviaRound, XpEvent, type IAnswer, type IQuestion, type ITriviaRound } from '../Models';
import { dayKey } from './time';
import { DAILY, XP, award } from './xp';

export const QUESTIONS = 5;
export const SECONDS = 20;
export const WIN_AT = 3;
/** For the way to the server and back. */
const GRACE_MS = 3000;
const POOL_TITLES = 250;
const POOL_MS = 10 * 60_000;

interface Title {
  id: string;
  title: string;
  studios: string[];
  year: number | null;
  cover: string | null;
}
interface Role {
  title: Title;
  characterId: string;
  name: string;
  image: string | null;
  voice: string | null;
}
interface Pool {
  titles: Title[];
  roles: Role[];
}
let pool: { at: number; data: Promise<Pool> } | null = null;

async function loadPool(): Promise<Pool> {
  const rows = await Anime.find({ is_published: true, format: { $ne: 'MUSIC' } }, { title: 1, studios: 1, season_year: 1, cover_media_id: 1 }).sort({ popularity_score: -1, _id: 1 }).limit(POOL_TITLES).lean();
  const titles = rows.map((a) => ({ id: a._id, title: a.title, studios: a.studios ?? [], year: a.season_year, cover: a.cover_media_id }));
  const byId = new Map(titles.map((t) => [t.id, t]));
  const links = await AnimeCharacter.find({ anime_id: { $in: titles.map((t) => t.id) }, role: 'MAIN' }, { anime_id: 1, character_id: 1, voice_actor_ids: 1 }).limit(3000).lean();
  const [characters, people] = await Promise.all([
    Character.find({ _id: { $in: links.map((l) => l.character_id) } }, { name: 1, image_url: 1 }).lean(),
    Person.find({ _id: { $in: links.map((l) => l.voice_actor_ids[0]).filter(Boolean) as string[] } }, { name: 1 }).lean(),
  ]);
  const character = new Map(characters.map((c) => [c._id, c]));
  const person = new Map(people.map((p) => [p._id, p.name]));
  const roles = links.flatMap((l) => {
    const c = character.get(l.character_id);
    return c ? [{ title: byId.get(l.anime_id)!, characterId: c._id, name: c.name, image: c.image_url, voice: person.get(l.voice_actor_ids[0] ?? '') ?? null }] : [];
  });
  return { titles, roles };
}
function getPool() {
  if (!pool || Date.now() - pool.at > POOL_MS) {
    const entry = { at: Date.now(), data: loadPool() };
    entry.data.catch(() => pool === entry && (pool = null));
    pool = entry;
  }
  return pool.data;
}
/** After the catalogue changed (tests). */
export const forgetPool = () => void (pool = null);

const pick = <T>(list: T[]): T | undefined => list[Math.floor(Math.random() * list.length)];
function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}

/** "Naruto" and "Naruto Shippuden" are the same story: never offer both. */
function related(a: string, b: string) {
  const [x, y] = [normalizeTitle(a), normalizeTitle(b)];
  if (!x || !y || x.startsWith(y) || y.startsWith(x)) return true;
  const first = x.split(' ')[0]!;
  return first.length > 3 && first === y.split(' ')[0];
}

function question(kind: IQuestion['kind'], { titles, roles }: Pool): IQuestion | null {
  const make = (q: Omit<IQuestion, 'options' | 'answer' | 'kind'>, correct: string, others: Iterable<string>): IQuestion | null => {
    const wrong = shuffle([...new Set(others)].filter((o) => o !== correct)).slice(0, 3);
    if (wrong.length < 3) return null;
    const options = shuffle([correct, ...wrong]);
    return { kind, ...q, options, answer: options.indexOf(correct) };
  };
  if (kind === 'studio') {
    const t = pick(titles.filter((x) => x.studios.length));
    return t ? make({ subject: t.title, show: null, image_url: null, cover_media_id: t.cover }, t.studios[0]!, titles.flatMap((x) => x.studios).filter((s) => !t.studios.includes(s))) : null;
  }
  if (kind === 'year') {
    const t = pick(titles.filter((x) => x.year));
    const now = new Date().getFullYear();
    return t ? make({ subject: t.title, show: null, image_url: null, cover_media_id: t.cover }, String(t.year), [-5, -3, -2, -1, 1, 2, 3, 5].map((d) => t.year! + d).filter((y) => y <= now).map(String)) : null;
  }
  if (kind === 'voiceActor') {
    const r = pick(roles.filter((x) => x.voice));
    const same = new Set(roles.filter((x) => x.characterId === r?.characterId).map((x) => x.voice));
    return r ? make({ subject: r.name, show: r.title.title, image_url: r.image, cover_media_id: null }, r.voice!, roles.flatMap((x) => (x.voice && !same.has(x.voice) ? [x.voice] : []))) : null;
  }
  const r = pick(roles);
  if (!r) return null;
  const also = new Set(roles.filter((x) => x.characterId === r.characterId).map((x) => x.title.id));
  return make({ subject: r.name, show: null, image_url: r.image, cover_media_id: null }, r.title.title, titles.filter((t) => !also.has(t.id) && !related(t.title, r.title.title)).map((t) => t.title));
}

/** null when the catalogue is too small to ask about. */
export async function buildQuestions(): Promise<IQuestion[] | null> {
  const data = await getPool();
  const out: IQuestion[] = [];
  for (let tries = 0; out.length < QUESTIONS && tries < 300; tries++) {
    const q = question(pick(['studio', 'year', 'voiceActor', 'characterShow'] as const)!, data);
    if (q && !out.some((o) => o.subject === q.subject)) out.push(q);
  }
  return out.length === QUESTIONS ? out : null;
}
export async function requireQuestions() {
  const q = await buildQuestions();
  if (!q) throw new AppError('CONFLICT', 'Trivia opens once the catalogue has more titles.', { details: { reason: 'TRIVIA_EMPTY' } });
  return q;
}

// ── Playing ─────────────────────────────────────────────────────────────

const stale = (r: ITriviaRound) => !!r.opened_at && Date.now() - r.opened_at.getTime() > SECONDS * 1000 + GRACE_MS;

async function questionDto(q: IQuestion, apiBase: string) {
  return { kind: q.kind, subject: q.subject, show: q.show, options: q.options, imageUrl: q.image_url ?? (await publicMediaUrl(q.cover_media_id, apiBase)) };
}

/** What the player may know: never the answer to a question still ahead. */
export async function roundDto(r: ITriviaRound, apiBase: string) {
  const index = r.answers.length;
  const open = !r.finished_at && r.opened_at ? r.questions[index] : undefined;
  return {
    id: r._id,
    duelId: r.duel_id,
    total: r.questions.length,
    seconds: SECONDS,
    index,
    question: open ? await questionDto(open, apiBase) : null,
    msLeft: open ? Math.max(0, SECONDS * 1000 - (Date.now() - r.opened_at!.getTime())) : null,
    answers: r.answers.map((a, i) => ({ choice: a.choice, correct: a.correct, points: a.points, answer: r.questions[i]!.answer })),
    correct: r.correct,
    points: r.points,
    finished: !!r.finished_at,
  };
}

async function own(roundId: string, userId: string) {
  const r = await TriviaRound.findOne({ _id: roundId, user_id: userId }).lean();
  if (!r) throw notFound('Round');
  return r;
}

/** A new round, or the one left unfinished: questions cannot be swapped for easier ones. */
export async function startRound(userId: string, apiBase: string) {
  const unfinished = await TriviaRound.findOne({ user_id: userId, duel_id: null, finished_at: null }).sort({ created_at: -1 }).lean();
  if (unfinished) return roundDto(unfinished, apiBase);
  return roundDto((await TriviaRound.create({ user_id: userId, questions: await requireQuestions() })).toObject(), apiBase);
}

/** Records one answer. Returns null if another request answered it first. */
async function record(r: ITriviaRound, a: IAnswer) {
  const answers = [...r.answers, a];
  const finished = answers.length === r.questions.length;
  const next = await TriviaRound.findOneAndUpdate(
    { _id: r._id, answers: { $size: r.answers.length }, opened_at: { $ne: null } },
    { $push: { answers: a }, $set: { opened_at: null, points: r.points + a.points, correct: r.correct + (a.correct ? 1 : 0), ...(finished ? { finished_at: new Date() } : {}) } },
    { returnDocument: 'after' },
  ).lean();
  if (next && finished) await onFinished(next);
  return next;
}
const missed = (): IAnswer => ({ choice: null, correct: false, ms: SECONDS * 1000, points: 0 });

/** Shows the next question and starts its clock. Asking again does not restart it. */
export async function openQuestion(roundId: string, userId: string, apiBase: string) {
  let r = await own(roundId, userId);
  // Left while a question was open: that one is lost.
  if (!r.finished_at && stale(r)) r = (await record(r, missed())) ?? (await own(roundId, userId));
  if (!r.finished_at && !r.opened_at) {
    await TriviaRound.updateOne({ _id: r._id, opened_at: null, finished_at: null }, { $set: { opened_at: new Date() } });
    r = await own(roundId, userId);
  }
  return roundDto(r, apiBase);
}

export async function answer(roundId: string, userId: string, index: number, choice: number | null, apiBase: string) {
  const r = await own(roundId, userId);
  // Sent twice (a retry): the first one stands.
  if (index < r.answers.length) return { ...(await roundDto(r, apiBase)), xp: await xpOf(r) };
  if (r.finished_at || index !== r.answers.length || !r.opened_at) throw new AppError('CONFLICT', 'This question is not open.', { details: { reason: 'NOT_OPEN' } });
  const ms = Date.now() - r.opened_at.getTime();
  const q = r.questions[index]!;
  const inTime = ms <= SECONDS * 1000 + GRACE_MS;
  const correct = inTime && choice === q.answer;
  const left = Math.max(0, 1 - ms / (SECONDS * 1000));
  const saved = await record(r, { choice: inTime ? choice : null, correct, ms: Math.min(ms, SECONDS * 1000), points: correct ? 100 + Math.round(left * 50) : 0 });
  const now = saved ?? (await own(roundId, userId));
  return { ...(await roundDto(now, apiBase)), xp: await xpOf(now) };
}

const xpOf = async (r: ITriviaRound) => (r.finished_at ? ((await XpEvent.findOne({ user_id: r.user_id, kind: 'TRIVIA', ref: r._id }, { xp: 1 }).lean())?.xp ?? 0) : 0);

async function onFinished(r: ITriviaRound) {
  if (r.duel_id) {
    const { settle } = await import('./duels');
    return settle(r.duel_id);
  }
  const played = await XpEvent.countDocuments({ user_id: r.user_id, kind: 'TRIVIA', day: dayKey(r.finished_at!) });
  const xp = played >= DAILY.rounds ? 0 : r.correct * XP.triviaCorrect + (r.correct === r.questions.length ? XP.triviaPerfect : 0);
  await award(r.user_id, 'TRIVIA', r._id, xp, r.finished_at!);
}
