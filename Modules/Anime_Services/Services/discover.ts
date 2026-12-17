// Advanced discovery: find titles by character, voice actor, studio, genres,
// themes, release year, story description or a screenshot (visual search).
// Every filter narrows the same result list, so they combine freely.
import { AppError } from '../../../common/errors';
import { TtlCache } from '../../../common/resilience';
import { normalizeTitle } from '../../../common/titles';
import { logger } from '../../../infrastructure/observability';
import { ExternalContentId } from '../../Integrations_Services/Models';
import { aniListSourceId } from '../../Integrations_Services/Services/anilist';
import { Anime, AnimeCharacter, AnimeGenre, AnimeStory, AnimeTranslation, Character, Genre, Person, type IAnime } from '../Models';
import { arabicTitleOf } from './arabicTitles';
import { animeIdsWithVideo, cards, kindFilter, type TitleKind } from './catalog';

const log = logger('discover');
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface DiscoverQuery {
  kind?: TitleKind;
  /** Only titles that can be watched now. */
  available?: boolean;
  /** Title (any language). */
  q?: string;
  character?: string;
  voiceActor?: string;
  studio?: string;
  /** Genre slugs; a title must have all of them. */
  genres?: string[];
  /** Themes (AniList tags); a title must have all of them. */
  themes?: string[];
  year?: number;
  yearFrom?: number;
  yearTo?: number;
  /** Words from the story ("a boy who wants to become a pirate king"). */
  description?: string;
  sort: 'relevance' | 'popular' | 'score' | 'newest' | 'title';
  page: number;
  limit: number;
  lang: string;
}

const SORTS: Record<Exclude<DiscoverQuery['sort'], 'relevance'>, Record<string, 1 | -1>> = {
  popular: { popularity_score: -1, _id: 1 },
  score: { average_score: -1, popularity_score: -1, _id: 1 },
  newest: { season_year: -1, start_date: -1, _id: 1 },
  title: { title: 1, _id: 1 },
};

/** Words of a name query; each must start a word of the name ("mon luf" finds Monkey D. Luffy). */
const tokensOf = (q: string) => normalizeTitle(q).split(' ').filter(Boolean).slice(0, 6);
const nameFilter = (q: string) => {
  const tokens = tokensOf(q);
  if (!tokens.length) return null;
  return { $and: tokens.map((t) => ({ name_tokens: { $regex: `^${escape(t)}` } })) };
};

export async function findCharacters(q: string, limit = 20) {
  const f = nameFilter(q);
  return f ? Character.find(f).sort({ favourites: -1, _id: 1 }).limit(limit).lean() : [];
}

export async function findPeople(q: string, limit = 20) {
  const f = nameFilter(q);
  return f ? Person.find(f).sort({ favourites: -1, _id: 1 }).limit(limit).lean() : [];
}

type Hit = { characters?: { name: string; imageUrl: string | null; role: string; voiceActors: string[] }[]; storyScore?: number };

export async function discover(q: DiscoverQuery, apiBase: string) {
  const filter: Record<string, unknown> = { is_published: true, ...(q.kind ? kindFilter(q.kind) : {}) };
  const and: Record<string, unknown>[] = [];
  const hits = new Map<string, Hit>();
  const hit = (id: string) => hits.get(id) ?? (hits.set(id, {}), hits.get(id)!);
  const matchedNames: { characters: string[]; voiceActors: string[] } = { characters: [], voiceActors: [] };

  // Characters and voice actors → the titles they appear in.
  if (q.character || q.voiceActor) {
    const [chars, people] = await Promise.all([q.character ? findCharacters(q.character, 200) : null, q.voiceActor ? findPeople(q.voiceActor, 50) : null]);
    const linkFilter: Record<string, unknown> = {};
    if (chars) linkFilter.character_id = { $in: chars.map((c) => c._id) };
    if (people) linkFilter.voice_actor_ids = { $in: people.map((p) => p._id) };
    const links = chars?.length === 0 || people?.length === 0 ? [] : await AnimeCharacter.find(linkFilter).limit(5000).lean();
    and.push({ _id: { $in: [...new Set(links.map((l) => l.anime_id))] } });
    // What matched, shown on each result ("Luffy · voiced by Mayumi Tanaka").
    const charById = new Map((chars ?? (await Character.find({ _id: { $in: links.map((l) => l.character_id) } }).lean())).map((c) => [c._id, c]));
    const vaIds = [...new Set(links.flatMap((l) => l.voice_actor_ids))];
    const vaById = new Map((people ?? (await Person.find({ _id: { $in: vaIds } }, { name: 1 }).lean())).map((p) => [p._id, p.name]));
    for (const l of links) {
      const c = charById.get(l.character_id);
      if (!c) continue;
      const h = hit(l.anime_id);
      (h.characters ??= []).push({ name: c.name, imageUrl: c.image_url, role: l.role, voiceActors: l.voice_actor_ids.map((id) => vaById.get(id)).filter((n): n is string => !!n) });
    }
    matchedNames.characters = (chars ?? []).slice(0, 5).map((c) => c.name);
    matchedNames.voiceActors = (people ?? []).slice(0, 5).map((p) => p.name);
  }
  if (q.studio) and.push({ studios: { $regex: escape(q.studio.trim()), $options: 'i' } });
  if (q.genres?.length) {
    const gs = await Genre.find({ slug: { $in: q.genres.map((g) => g.toLowerCase()) } }, { _id: 1 }).lean();
    if (gs.length < q.genres.length) and.push({ _id: { $in: [] } });
    for (const g of gs) and.push({ _id: { $in: (await AnimeGenre.find({ genre_id: g._id }, { anime_id: 1 }).lean()).map((x) => x.anime_id) } });
  }
  if (q.themes?.length) and.push({ tags: { $all: q.themes } });
  if (q.year) filter.season_year = q.year;
  else if (q.yearFrom || q.yearTo) filter.season_year = { ...(q.yearFrom ? { $gte: q.yearFrom } : {}), ...(q.yearTo ? { $lte: q.yearTo } : {}) };
  if (q.q) {
    const rx = new RegExp(escape(q.q.trim()), 'i');
    const viaTranslation = await AnimeTranslation.find({ title: rx }, { anime_id: 1 }).limit(500).lean();
    const or: Record<string, unknown>[] = [{ title: rx }, { original_title: rx }, { alternative_titles: rx }, { _id: { $in: viaTranslation.map((t) => t.anime_id) } }];
    // Arabic names people use ("هجوم العمالقة") for titles AniList only has in Latin script.
    const known = arabicTitleOf(q.q);
    if (known) {
      const krx = new RegExp(escape(known), 'i');
      or.push({ title: krx }, { original_title: krx }, { alternative_titles: krx });
    }
    and.push({ $or: or });
  }
  let storyOrder: string[] | null = null;
  if (q.description) {
    const stories = await AnimeStory.find({ $text: { $search: q.description } }, { anime_id: 1, score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(500)
      .lean<{ anime_id: string; score: number }[]>();
    storyOrder = stories.map((s) => s.anime_id);
    for (const s of stories) hit(s.anime_id).storyScore = Math.round(s.score * 100) / 100;
    and.push({ _id: { $in: storyOrder } });
  }
  if (q.available) and.push({ _id: { $in: await animeIdsWithVideo() } });
  if (and.length) filter.$and = and;

  const sort = q.sort === 'relevance' ? (storyOrder ? null : SORTS.popular) : SORTS[q.sort];
  let rows: IAnime[];
  let total: number;
  if (!sort && storyOrder) {
    // Best story match first: order the matching ids by text score, then page.
    const ids = (await Anime.find(filter, { _id: 1 }).lean()).map((a) => a._id);
    const allowed = new Set(ids);
    const ordered = storyOrder.filter((id) => allowed.has(id));
    total = ordered.length;
    const pageIds = ordered.slice((q.page - 1) * q.limit, q.page * q.limit);
    const byId = new Map((await Anime.find({ _id: { $in: pageIds } }).lean()).map((a) => [a._id, a]));
    rows = pageIds.flatMap((id) => {
      const a = byId.get(id);
      return a ? [a as IAnime] : [];
    });
  } else {
    [total, rows] = await Promise.all([Anime.countDocuments(filter), Anime.find(filter).sort(sort!).skip((q.page - 1) * q.limit).limit(q.limit).lean()]);
  }
  const items = (await cards(rows, q.lang, apiBase)).map((c) => {
    const h = hits.get(c.id);
    return { ...c, studios: rows.find((r) => r._id === c.id)?.studios ?? [], themes: rows.find((r) => r._id === c.id)?.tags ?? [], match: h ? { characters: h.characters?.slice(0, 3) ?? [], storyScore: h.storyScore ?? null } : null };
  });
  return { items, page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit), matched: matchedNames };
}

// ── Suggestions for the search boxes ───────────────────────────────────

export async function characterSuggestions(q: string) {
  const chars = await findCharacters(q, 12);
  const links = await AnimeCharacter.find({ character_id: { $in: chars.map((c) => c._id) } }, { character_id: 1, anime_id: 1 }).lean();
  const titles = new Map((await Anime.find({ _id: { $in: [...new Set(links.map((l) => l.anime_id))] }, is_published: true }, { title: 1, popularity_score: 1 }).lean()).map((a) => [a._id, a]));
  return chars.map((c) => ({
    id: c._id,
    name: c.name,
    nativeName: c.native_name,
    imageUrl: c.image_url,
    anime: links
      .filter((l) => l.character_id === c._id && titles.has(l.anime_id))
      .map((l) => titles.get(l.anime_id)!)
      .sort((a, b) => b.popularity_score - a.popularity_score)
      .slice(0, 3)
      .map((a) => ({ id: a._id, title: a.title })),
  }));
}

export async function voiceActorSuggestions(q: string) {
  const people = await findPeople(q, 12);
  const counts = await AnimeCharacter.aggregate<{ _id: string; n: number }>([{ $match: { voice_actor_ids: { $in: people.map((p) => p._id) } } }, { $unwind: '$voice_actor_ids' }, { $group: { _id: '$voice_actor_ids', n: { $sum: 1 } } }]);
  const n = new Map(counts.map((c) => [c._id, c.n]));
  return people.map((p) => ({ id: p._id, name: p.name, nativeName: p.native_name, imageUrl: p.image_url, roles: n.get(p._id) ?? 0 }));
}

const listCache = new TtlCache<{ name: string; count: number }[]>(10);

export async function studioSuggestions(q: string) {
  const rx = new RegExp(escape(q.trim()), 'i');
  return Anime.aggregate<{ name: string; count: number }>([
    { $match: { is_published: true, studios: rx } },
    { $unwind: '$studios' },
    { $match: { studios: rx } },
    { $group: { _id: '$studios', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 12 },
    { $project: { _id: 0, name: '$_id', count: 1 } },
  ]);
}

/** Every theme in use, most common first (cached 10 minutes). */
export async function listThemes() {
  return listCache.wrap('themes', 10 * 60_000, () =>
    Anime.aggregate<{ name: string; count: number }>([
      { $match: { is_published: true, 'tags.0': { $exists: true } } },
      { $unwind: '$tags' },
      { $group: { _id: '$tags', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 400 },
      { $project: { _id: 0, name: '$_id', count: 1 } },
    ]),
  );
}

/** Year range of published titles (cached). */
export async function yearRange() {
  const r = await listCache.wrap('years', 10 * 60_000, async () => {
    const [min, max] = await Promise.all([
      Anime.findOne({ is_published: true, season_year: { $ne: null } }, { season_year: 1 }).sort({ season_year: 1 }).lean(),
      Anime.findOne({ is_published: true, season_year: { $ne: null } }, { season_year: 1 }).sort({ season_year: -1 }).lean(),
    ]);
    return [{ name: 'min', count: min?.season_year ?? 1960 }, { name: 'max', count: max?.season_year ?? new Date().getFullYear() }];
  });
  return { min: r[0]!.count, max: r[1]!.count };
}

/** A title's cast: characters (main first) with their Japanese voice actors. */
export async function animeCast(animeId: string) {
  const links = await AnimeCharacter.find({ anime_id: animeId }).sort({ sort_order: 1 }).lean();
  const [chars, people] = await Promise.all([
    Character.find({ _id: { $in: links.map((l) => l.character_id) } }).lean(),
    Person.find({ _id: { $in: [...new Set(links.flatMap((l) => l.voice_actor_ids))] } }).lean(),
  ]);
  const c = new Map(chars.map((x) => [x._id, x]));
  const p = new Map(people.map((x) => [x._id, x]));
  return links
    .filter((l) => c.has(l.character_id))
    .map((l) => ({
      id: l.character_id,
      name: c.get(l.character_id)!.name,
      nativeName: c.get(l.character_id)!.native_name,
      imageUrl: c.get(l.character_id)!.image_url,
      role: l.role,
      voiceActors: l.voice_actor_ids.map((id) => p.get(id)).filter(Boolean).map((v) => ({ id: v!._id, name: v!.name, nativeName: v!.native_name, imageUrl: v!.image_url })),
    }));
}

// ── Visual search (trace.moe) ──────────────────────────────────────────

const TRACE_ENDPOINT = 'https://api.trace.moe/search?cutBorders';

interface TraceResult {
  anilist: number;
  episode: number | number[] | string | null;
  from: number;
  to: number;
  similarity: number;
  image: string;
}

/**
 * Finds the anime a screenshot comes from with trace.moe (scene search),
 * then returns the matching Mangawy titles. trace.moe allows 100 searches a
 * month without a key; set TRACE_MOE_API_KEY for more.
 */
export async function searchByImage(image: Buffer, mimeType: string, lang: string, apiBase: string) {
  if (!image.length) throw new AppError('VALIDATION_FAILED', 'Send an image.', { field: 'image' });
  const key = process.env.TRACE_MOE_API_KEY;
  let res: Response;
  try {
    res = await fetch(TRACE_ENDPOINT, { method: 'POST', headers: { 'content-type': mimeType, ...(key ? { 'x-trace-key': key } : {}) }, body: new Uint8Array(image), signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    log.warn('trace.moe unreachable', { error: (e as Error).message });
    throw new AppError('PROVIDER_NOT_CONFIGURED', 'Image search is not reachable right now. Try again in a minute.');
  }
  if (res.status === 402 || res.status === 429) throw new AppError('RATE_LIMITED', 'Image search has reached its limit for now. Try again later.');
  const body = (await res.json().catch(() => ({}))) as { error?: string; result?: TraceResult[] };
  if (!res.ok || body.error) throw new AppError('VALIDATION_FAILED', `Image search could not read this picture${body.error ? `: ${body.error}` : '.'}`, { field: 'image' });
  const results = (body.result ?? []).filter((r) => r.similarity >= 0.8);
  const best = new Map<number, TraceResult>();
  for (const r of results) if (!best.has(r.anilist)) best.set(r.anilist, r);
  const maps = await ExternalContentId.find({ source_id: await aniListSourceId(), content_type: 'ANIME', external_id: { $in: [...best.keys()].map(String) } }, { external_id: 1, internal_content_id: 1 }).lean();
  const animeOf = new Map(maps.map((m) => [Number(m.external_id), m.internal_content_id as string]));
  const rows = await Anime.find({ _id: { $in: [...animeOf.values()] }, is_published: true }).lean();
  const byId = new Map(rows.map((r) => [r._id, r]));
  const ordered = [...best.values()].flatMap((r) => {
    const a = byId.get(animeOf.get(r.anilist) ?? '');
    return a ? [{ r, a: a as IAnime }] : [];
  });
  const cardList = await cards(ordered.map((x) => x.a), lang, apiBase);
  return {
    items: ordered.map((x, i) => ({
      ...cardList[i]!,
      match: { similarity: Math.round(x.r.similarity * 1000) / 10, episode: typeof x.r.episode === 'number' ? x.r.episode : null, atSeconds: Math.round(x.r.from), sceneImageUrl: x.r.image },
    })),
  };
}
