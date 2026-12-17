// catalog.enrich: themes (AniList tags), main characters and their Japanese
// voice actors for every title, 50 titles per AniList request, plus the story
// text used by "search by description". Titles are done most popular first;
// new titles are picked up by the next scheduled run.
import type { AnyBulkWriteOperation } from 'mongoose';
import type { JobContext } from '../../../infrastructure/queue/jobs';
import { logger } from '../../../infrastructure/observability';
import { Anime, AnimeCharacter, AnimeGenre, AnimeStory, Character, Genre, nameTokens, Person, type ICharacter, type IPerson } from '../../Anime_Services/Models';
import { ExternalContentId } from '../Models';
import { aniListSourceId, fetchCastBatch, type AniCastMedia, type AniName } from './anilist';

const log = logger('catalog-enrich');

/** Only AniList's image CDN is stored (other hosts are dropped). */
const anilistImage = (url: string | null | undefined) => {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'anilist.co' || u.hostname.endsWith('.anilist.co')) ? u.toString().slice(0, 500) : null;
  } catch {
    return null;
  }
};

const names = (n: AniName, fallback: string) => {
  const name = (n.full ?? n.native ?? fallback).trim().slice(0, 255);
  const native = n.native?.trim().slice(0, 255) || null;
  const alternative = [...new Set((n.alternative ?? []).filter((a): a is string => !!a?.trim()).map((a) => a.trim().slice(0, 255)))].slice(0, 10);
  return { name, native_name: native, alternative_names: alternative, name_tokens: nameTokens([name, native, ...alternative]) };
};

/** Themes worth showing: no spoilers, no adult tags, and AniList voters agree (rank ≥ 50%). */
export function themesOf(m: Pick<AniCastMedia, 'tags'>): string[] {
  return (m.tags ?? [])
    .filter((t) => !t.isMediaSpoiler && !t.isGeneralSpoiler && !t.isAdult && (t.rank ?? 0) >= 50)
    .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))
    .slice(0, 15)
    .map((t) => t.name.slice(0, 60));
}

async function upsertByAniListId<T extends ICharacter | IPerson>(
  model: typeof Character | typeof Person,
  rows: { anilist_id: number; set: Partial<T> }[],
): Promise<Map<number, string>> {
  if (!rows.length) return new Map();
  const ops = rows.map((r) => ({
    updateOne: { filter: { anilist_id: r.anilist_id }, update: { $set: r.set, $setOnInsert: { _id: crypto.randomUUID(), anilist_id: r.anilist_id } }, upsert: true },
  }));
  await (model as typeof Character).bulkWrite(ops as AnyBulkWriteOperation<ICharacter>[], { ordered: false });
  const found = await (model as typeof Character).find({ anilist_id: { $in: rows.map((r) => r.anilist_id) } }, { anilist_id: 1 }).lean();
  return new Map(found.map((f) => [f.anilist_id, f._id]));
}

/** Saves one title's themes and cast, then its story text. */
export async function applyCast(animeId: string, m: AniCastMedia) {
  const edges = (m.characters?.edges ?? []).filter((e) => e.node);
  const vaById = new Map<number, NonNullable<(typeof edges)[number]['voiceActors']>[number]>();
  for (const e of edges) for (const va of (e.voiceActors ?? []).slice(0, 2)) vaById.set(va.id, va);

  const [characterIds, personIds] = await Promise.all([
    upsertByAniListId<ICharacter>(
      Character,
      edges.map((e) => ({ anilist_id: e.node!.id, set: { ...names(e.node!.name, `Character ${e.node!.id}`), image_url: anilistImage(e.node!.image?.medium), favourites: e.node!.favourites ?? 0 } })),
    ),
    upsertByAniListId<IPerson>(
      Person,
      [...vaById.values()].map((va) => ({ anilist_id: va.id, set: { ...names(va.name, `Person ${va.id}`), image_url: anilistImage(va.image?.medium), favourites: va.favourites ?? 0, language: va.languageV2?.slice(0, 40) ?? null } })),
    ),
  ]);

  const links = edges
    .map((e, i) => ({
      character_id: characterIds.get(e.node!.id),
      role: (e.role ?? 'SUPPORTING') as 'MAIN' | 'SUPPORTING' | 'BACKGROUND',
      sort_order: i,
      voice_actor_ids: (e.voiceActors ?? []).slice(0, 2).map((va) => personIds.get(va.id)).filter((id): id is string => !!id),
    }))
    .filter((l): l is typeof l & { character_id: string } => !!l.character_id);
  if (links.length) {
    await AnimeCharacter.bulkWrite(
      links.map((l) => ({
        updateOne: {
          filter: { anime_id: animeId, character_id: l.character_id },
          update: { $set: { role: l.role, sort_order: l.sort_order, voice_actor_ids: l.voice_actor_ids }, $setOnInsert: { _id: crypto.randomUUID(), anime_id: animeId, character_id: l.character_id } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
  await AnimeCharacter.deleteMany({ anime_id: animeId, character_id: { $nin: links.map((l) => l.character_id) } });
  await Anime.updateOne({ _id: animeId }, { $set: { tags: themesOf(m), enriched_at: new Date() } });
  await refreshStory(animeId);
}

/** Rebuilds the text "search by description" looks in: synopsis, themes, genres, studios and main characters. */
export async function refreshStory(animeId: string) {
  const a = await Anime.findById(animeId, { title: 1, synopsis: 1, tags: 1, studios: 1 }).lean();
  if (!a) return;
  const [genreLinks, cast] = await Promise.all([
    AnimeGenre.find({ anime_id: animeId }, { genre_id: 1 }).lean(),
    AnimeCharacter.find({ anime_id: animeId, role: 'MAIN' }, { character_id: 1 }).lean(),
  ]);
  const [genres, characters] = await Promise.all([
    Genre.find({ _id: { $in: genreLinks.map((g) => g.genre_id) } }, { name: 1 }).lean(),
    Character.find({ _id: { $in: cast.map((c) => c.character_id) } }, { name: 1 }).lean(),
  ]);
  const text = [a.synopsis ?? '', (a.tags ?? []).join('. '), genres.map((g) => g.name).join('. '), (a.studios ?? []).join('. '), characters.map((c) => c.name).join('. ')]
    .filter(Boolean)
    .join('\n')
    .slice(0, 30_000);
  await AnimeStory.updateOne({ anime_id: animeId }, { $set: { text }, $setOnInsert: { _id: crypto.randomUUID(), anime_id: animeId } }, { upsert: true });
}

export interface EnrichPayload {
  /** Most titles to do in this run (default: all that are waiting). */
  limit?: number;
  /** Redo titles enriched before this run started, too. */
  force?: boolean;
}

export interface EnrichTally {
  discovered: number;
  created: number;
  updated: number;
  episodesCreated: number;
  episodesTitled: number;
  failed: number;
  duplicatesMerged: number;
  requests: number;
}

/** The job body (wrapped in a sync record by catalogSync). */
export async function enrichCatalogue(ctx: JobContext<EnrichPayload>, t: EnrichTally) {
  const src = await aniListSourceId();
  const startedAt = new Date();
  const limit = Math.min(ctx.payload.limit ?? 100_000, 100_000);
  const filter = ctx.payload.force ? { $or: [{ enriched_at: null }, { enriched_at: { $lt: startedAt } }] } : { enriched_at: null };
  const waiting = await Anime.countDocuments(filter);
  const total = Math.min(waiting, limit);
  await ctx.progress({ current: 0, total, message: `${total} titles to enrich` });
  let done = 0;
  while (done < limit) {
    if (ctx.signal.aborted) throw new Error('Cancelled');
    const batch = await Anime.find(filter, { _id: 1 }).sort({ popularity_score: -1, _id: 1 }).limit(Math.min(50, limit - done)).lean();
    if (!batch.length) break;
    const ids = batch.map((b) => b._id);
    const maps = await ExternalContentId.find({ source_id: src, content_type: 'ANIME', internal_content_id: { $in: ids } }, { external_id: 1, internal_content_id: 1 }).lean();
    const anilistOf = new Map(maps.map((m) => [m.internal_content_id as string, Number(m.external_id)]));
    const media = await fetchCastBatch([...new Set(anilistOf.values())].filter(Number.isFinite), { signal: ctx.signal });
    t.requests++;
    const byAniList = new Map(media.map((m) => [m.id, m]));
    for (const id of ids) {
      const m = byAniList.get(anilistOf.get(id) ?? -1);
      try {
        if (m) {
          await applyCast(id, m);
          t.updated++;
        } else {
          // Not on AniList (added by hand, or removed there): story text only.
          await refreshStory(id);
          await Anime.updateOne({ _id: id }, { $set: { enriched_at: new Date() } });
        }
      } catch (e) {
        t.failed++;
        log.warn('Enriching a title failed', { animeId: id, error: (e as Error).message });
        // Marked anyway so one bad record cannot stop the queue; a forced run retries it.
        await Anime.updateOne({ _id: id }, { $set: { enriched_at: new Date() } });
      }
    }
    done += batch.length;
    t.discovered += batch.length;
    await ctx.progress({ current: done, total, message: `${done} of ${total} titles: cast and themes` });
  }
  return { enriched: done };
}
