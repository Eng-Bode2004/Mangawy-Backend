// Makes trivia questions out of the real catalogue.
import { AppError } from '../../../common/errors';
import { normalizeTitle } from '../../../common/titles';
import { Anime, AnimeCharacter, Character, Person } from '../../Anime_Services/Models';
import type { IQuestion, Level, Topic } from '../Models';

export const QUESTIONS = 5;
/** Most popular titles first: an easy question is about something nearly everyone knows. */
const REACH: Record<Level, number> = { easy: 60, normal: 180, hard: 450 };
const POOL_MS = 10 * 60_000;

type Kind = IQuestion['kind'];
const KINDS: Record<Topic, Kind[]> = {
  characters: ['characterShow', 'voiceActor', 'characterName'],
  pictures: ['cover', 'characterName', 'cover'],
  facts: ['studio', 'year', 'oldest', 'episodes'],
  mixed: ['studio', 'year', 'voiceActor', 'characterShow', 'cover', 'characterName', 'oldest', 'episodes'],
};
/** The stored subject of these is the answer. */
export const SECRET_SUBJECT: ReadonlySet<Kind> = new Set<Kind>(['cover', 'characterName', 'oldest']);

interface Title {
  id: string;
  title: string;
  /** The title without case, marks and signs, for comparing. */
  key: string;
  studios: string[];
  year: number | null;
  episodes: number | null;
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
  const rows = await Anime.find(
    { is_published: true, format: { $ne: 'MUSIC' } },
    { title: 1, studios: 1, season_year: 1, cover_media_id: 1, episode_count: 1, status: 1, format: 1 },
  ).sort({ popularity_score: -1, _id: 1 }).limit(REACH.hard).lean();
  const titles = rows.map((a) => ({
    id: a._id,
    title: a.title,
    key: normalizeTitle(a.title),
    studios: a.studios ?? [],
    year: a.season_year,
    // Only a finished series has a number of episodes that will stay right.
    episodes: a.format === 'TV' && a.status === 'FINISHED' ? a.episode_count : null,
    cover: a.cover_media_id,
  }));
  const byId = new Map(titles.map((t) => [t.id, t]));
  const links = await AnimeCharacter.find({ anime_id: { $in: titles.map((t) => t.id) }, role: 'MAIN' }, { anime_id: 1, character_id: 1, voice_actor_ids: 1 }).limit(5000).lean();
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

const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(Math.random() * list.length)];
function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}

/** "Naruto" and "Naruto Shippuden" are the same story: never offer both. */
function related(x: string, y: string) {
  if (!x || !y || x.startsWith(y) || y.startsWith(x)) return true;
  const first = x.split(' ')[0]!;
  return first.length > 3 && first === y.split(' ')[0];
}

/** Asks about something within the level's reach; the wrong options may come from the whole pool. */
function question(kind: Kind, level: Level, { titles, roles }: Pool): IQuestion | null {
  const near = titles.slice(0, REACH[level]);
  const inReach = new Set(near.map((t) => t.id));
  const known = roles.filter((r) => inReach.has(r.title.id));
  const make = (q: Pick<IQuestion, 'subject'> & Partial<IQuestion>, correct: string, others: Iterable<string>): IQuestion | null => {
    const wrong = shuffle([...new Set(others)].filter((o) => o !== correct)).slice(0, 3);
    if (wrong.length < 3) return null;
    const options = shuffle([correct, ...wrong]);
    return { show: null, image_url: null, cover_media_id: null, anime_id: null, ...q, kind, level, options, answer: options.indexOf(correct) };
  };
  const otherTitles = (t: Title, from = titles) => from.filter((x) => x.id !== t.id && !related(x.key, t.key));

  switch (kind) {
    case 'studio': {
      const t = pick(near.filter((x) => x.studios.length));
      return t ? make({ subject: t.title, cover_media_id: t.cover, anime_id: t.id }, t.studios[0]!, titles.flatMap((x) => x.studios).filter((s) => !t.studios.includes(s))) : null;
    }
    case 'year': {
      const t = pick(near.filter((x) => x.year));
      const now = new Date().getFullYear();
      return t ? make({ subject: t.title, cover_media_id: t.cover, anime_id: t.id }, String(t.year), [-5, -3, -2, -1, 1, 2, 3, 5].map((d) => t.year! + d).filter((y) => y <= now).map(String)) : null;
    }
    case 'episodes': {
      const t = pick(near.filter((x) => (x.episodes ?? 0) >= 10));
      return t ? make({ subject: t.title, cover_media_id: t.cover, anime_id: t.id }, String(t.episodes), [10, 12, 13, 24, 26, 37, 50, 64, 100].filter((n) => Math.abs(n - t.episodes!) > 1).map(String)) : null;
    }
    case 'cover': {
      const t = pick(near.filter((x) => x.cover));
      return t ? make({ subject: t.title, cover_media_id: t.cover, anime_id: t.id }, t.title, otherTitles(t, near.length > 8 ? near : titles).map((x) => x.title)) : null;
    }
    case 'oldest': {
      const t = pick(near.filter((x) => x.year));
      // At least two years apart: close ones are a matter of months.
      return t ? make({ subject: t.title, anime_id: t.id }, t.title, otherTitles(t).filter((x) => x.year && x.year >= t.year! + 2).map((x) => x.title)) : null;
    }
    case 'voiceActor': {
      const r = pick(known.filter((x) => x.voice));
      const same = new Set(roles.filter((x) => x.characterId === r?.characterId).map((x) => x.voice));
      return r ? make({ subject: r.name, show: r.title.title, image_url: r.image, anime_id: r.title.id }, r.voice!, roles.flatMap((x) => (x.voice && !same.has(x.voice) ? [x.voice] : []))) : null;
    }
    case 'characterName': {
      const r = pick(known.filter((x) => x.image));
      return r ? make({ subject: r.name, image_url: r.image, anime_id: r.title.id }, r.name, roles.filter((x) => x.characterId !== r.characterId).map((x) => x.name)) : null;
    }
    case 'characterShow': {
      const r = pick(known);
      if (!r) return null;
      const also = new Set(roles.filter((x) => x.characterId === r.characterId).map((x) => x.title.id));
      return make({ subject: r.name, image_url: r.image, anime_id: r.title.id }, r.title.title, otherTitles(r.title).filter((t) => !also.has(t.id)).map((t) => t.title));
    }
  }
}

export interface Wanted {
  topic?: Topic;
  /** One level for all, or one for each question. */
  level?: Level | ((index: number) => Level);
  count?: number;
  /** Subjects asked lately: used only when nothing else is left. */
  avoid?: ReadonlySet<string>;
}

/** null when the catalogue is too small to ask about this. */
export async function buildQuestions({ topic = 'mixed', level = 'normal', count = QUESTIONS, avoid = new Set() }: Wanted = {}): Promise<IQuestion[] | null> {
  const data = await getPool();
  const out: IQuestion[] = [];
  const asked = new Set<string>();
  const tries = count * 60;
  for (let i = 0; out.length < count && i < tries; i++) {
    const q = question(pick(KINDS[topic])!, typeof level === 'function' ? level(out.length) : level, data);
    if (!q || asked.has(q.subject) || (avoid.has(q.subject) && i < tries / 2)) continue;
    asked.add(q.subject);
    out.push(q);
  }
  return out.length === count ? out : null;
}

/** A long round may be shorter on a small catalogue, but never under five questions. */
export async function requireQuestions(want: Wanted = {}) {
  for (let count = want.count ?? QUESTIONS; ; count = Math.floor(count / 2)) {
    const q = await buildQuestions({ ...want, count: Math.max(count, QUESTIONS) });
    if (q) return q;
    if (count <= QUESTIONS) throw new AppError('CONFLICT', 'Trivia opens once the catalogue has more titles.', { details: { reason: want.topic && want.topic !== 'mixed' ? 'TOPIC_EMPTY' : 'TRIVIA_EMPTY' } });
  }
}
