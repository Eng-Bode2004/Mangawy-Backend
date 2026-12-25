// The creator's studio: titles, episodes and their videos. Every function takes
// the creator, and only touches rows that belong to them.
import { env } from '../../../config/env';
import { AppError, notFound } from '../../../common/errors';
import { Anime, AnimeEpisode, AnimeEpisodeTranslation, AnimeGenre, AnimeSeason, AnimeTranslation, Genre, type IAnime } from '../../Anime_Services/Models';
import { checkMarkers, setGenres } from '../../Anime_Services/Services/admin';
import { ContentAccessRule, ContentLicense, StreamingAsset, Subtitle } from '../../Content_Access_Services/Models';
import { MediaAsset, VideoUpload, type UploadStatus } from '../../Media_Services/Models';
import { deleteEpisodeVideo } from '../../Media_Services/Services/deleteVideo';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import * as uploads from '../../Media_Services/Services/uploads/service';
import { WatchingHistory, WatchingProgress } from '../../Progress_Services/Models';
import { CreatorEpisode, CreatorTitle, TitleComment, TitleLike, type CreatorTitleKind, type ICreator, type ICreatorEpisode, type ICreatorTitle, type RightsKind } from '../Models';
import { deletePictures, ownPicture } from './pictures';
import { syncTitle } from './publishing';

export const FORMAT_OF: Record<CreatorTitleKind, IAnime['format']> = { series: 'ONA', movie: 'MOVIE', short: 'SPECIAL' };
export const AGE_RATINGS = ['ALL', '13+', '16+'] as const;
export const MAX_TITLES = 50;
const MAX_EPISODES = 500;
/** Uploads that still hold, or will need, room. */
const BUSY: UploadStatus[] = ['UPLOADING', 'UPLOADED', 'INSPECTING', 'NEEDS_REVIEW', 'QUEUED', 'PROCESSING', 'FAILED'];

export interface TitleInput {
  title: string;
  titleAr?: string | null;
  synopsis: string;
  synopsisAr?: string | null;
  genres: string[];
  tags: string[];
  ageRating: (typeof AGE_RATINGS)[number];
  finished: boolean;
  cover?: string | null;
  banner?: string | null;
}

export interface EpisodeInput {
  title?: string | null;
  titleAr?: string | null;
  synopsis?: string | null;
  thumbnail?: string | null;
  publishAt?: Date | null;
  introStart?: number | null;
  introEnd?: number | null;
  outroStart?: number | null;
  outroEnd?: number | null;
}

export function assertActive(c: ICreator) {
  if (c.status === 'suspended') throw new AppError('FORBIDDEN', 'Your studio is suspended.', { details: { reason: 'SUSPENDED' } });
}
function assertApproved(c: ICreator) {
  assertActive(c);
  if (c.status !== 'approved') throw new AppError('FORBIDDEN', 'Mangawy has to approve your studio before you can upload videos or publish.', { details: { reason: 'CREATOR_NOT_APPROVED' } });
}

async function ownTitle(c: ICreator, animeId: string): Promise<ICreatorTitle> {
  const t = await CreatorTitle.findOne({ anime_id: animeId, creator_id: c._id }).lean<ICreatorTitle>();
  if (!t) throw notFound('Title');
  return t;
}
async function ownEpisode(c: ICreator, episodeId: string): Promise<ICreatorEpisode> {
  const e = await CreatorEpisode.findOne({ episode_id: episodeId, creator_id: c._id }).lean<ICreatorEpisode>();
  if (!e) throw notFound('Episode');
  return e;
}

// ── Storage allowance ────────────────────────────────────────────────────

export const quotaOf = (c: ICreator) => c.quota_bytes ?? env.creators.quotaBytes;

/** Bytes their finished videos take, and what is on its way. */
export async function storageUsed(creatorId: string) {
  const titles = (await CreatorTitle.find({ creator_id: creatorId }, { anime_id: 1 }).lean()).map((t) => t.anime_id);
  if (!titles.length) return 0;
  const [stored, coming] = await Promise.all([
    MediaAsset.aggregate<{ n: number }>([{ $match: { $or: titles.map((id) => ({ storage_key: { $regex: `^anime/${id}/` } })) } }, { $group: { _id: null, n: { $sum: '$file_size_bytes' } } }]),
    VideoUpload.aggregate<{ n: number }>([{ $match: { 'match.anime_id': { $in: titles }, status: { $in: BUSY } } }, { $group: { _id: null, n: { $sum: '$size_bytes' } } }]),
  ]);
  return (stored[0]?.n ?? 0) + (coming[0]?.n ?? 0);
}

// ── What the studio and the admin see ────────────────────────────────────

/** Titles with their episodes, review state and video state. */
export async function titleDetails(t: ICreatorTitle, base: string) {
  const id = t.anime_id;
  const [anime, seasons, episodes, rows, translations, epTranslations, links, states, subtitles] = await Promise.all([
    Anime.findById(id).lean(),
    AnimeSeason.find({ anime_id: id }).sort({ season_number: 1 }).lean(),
    AnimeEpisode.find({ anime_id: id }).sort({ episode_number: 1 }).lean(),
    CreatorEpisode.find({ anime_id: id }).lean(),
    AnimeTranslation.findOne({ anime_id: id, language_code: 'ar' }).lean(),
    AnimeEpisode.distinct('_id', { anime_id: id }).then((ids) => AnimeEpisodeTranslation.find({ episode_id: { $in: ids as string[] }, language_code: 'ar' }).lean()),
    AnimeGenre.find({ anime_id: id }).lean(),
    uploads.episodeVideoStates(id),
    AnimeEpisode.distinct('_id', { anime_id: id }).then((ids) => Subtitle.find({ episode_id: { $in: ids as string[] } }, { episode_id: 1, language_code: 1 }).lean()),
  ]);
  if (!anime) throw notFound('Title');
  const genres = await Genre.find({ _id: { $in: links.map((g) => g.genre_id) } }, { name: 1 }).lean();
  const rowOf = new Map(rows.map((r) => [r.episode_id, r]));
  const video = new Map(states.episodes.map((e) => [e.id, e]));
  const arabic = new Map(epTranslations.map((x) => [x.episode_id as string, x as { title?: string | null }]));
  const [coverUrl, bannerUrl] = await Promise.all([publicMediaUrl(anime.cover_media_id, base), publicMediaUrl(anime.banner_media_id, base)]);
  return {
    id,
    kind: t.kind,
    status: t.status,
    reason: t.reason,
    paused: t.paused,
    live: t.live,
    rights: t.rights ? { kind: t.rights.kind, note: t.rights.note, confirmedAt: t.rights.confirmed_at } : null,
    title: anime.title,
    titleAr: translations?.title ?? null,
    synopsis: anime.synopsis ?? '',
    synopsisAr: translations?.synopsis ?? null,
    genres: genres.map((g) => g.name),
    tags: anime.tags ?? [],
    ageRating: anime.age_rating ?? 'ALL',
    finished: anime.status === 'FINISHED',
    coverUrl,
    bannerUrl,
    likes: t.like_count,
    comments: t.comment_count,
    nextPremiereAt: anime.next_episode_at,
    submittedAt: t.submitted_at,
    reviewedAt: t.reviewed_at,
    firstLiveAt: t.first_live_at,
    changedSinceReview: !!t.changed_at && !!t.reviewed_at && t.changed_at > t.reviewed_at,
    createdAt: t.created_at,
    seasons: await Promise.all(
      seasons.map(async (s) => ({
        id: s._id,
        number: s.season_number,
        title: s.title,
        episodes: await Promise.all(
          episodes
            .filter((e) => e.anime_season_id === s._id)
            .map(async (e) => {
              const r = rowOf.get(e._id);
              const v = video.get(e._id);
              return {
                id: e._id,
                number: e.episode_number,
                title: e.title,
                titleAr: arabic.get(e._id)?.title ?? null,
                synopsis: e.synopsis,
                thumbnailUrl: await publicMediaUrl(e.thumbnail_media_id, base),
                customThumbnail: !!e.thumbnail_media_id && !!(await MediaAsset.exists({ _id: e.thumbnail_media_id, storage_key: { $regex: '^creators/' } })),
                durationSeconds: e.duration_seconds,
                introStart: e.intro_start_seconds,
                introEnd: e.intro_end_seconds,
                outroStart: e.outro_start_seconds,
                outroEnd: e.outro_end_seconds,
                status: r?.status ?? 'draft',
                reason: r?.reason ?? null,
                publishAt: r?.publish_at ?? null,
                live: !!r?.live,
                video: v?.state ?? 'MISSING_VIDEO',
                videoError: v?.uploadError ?? null,
                upload: v?.upload && v.uploadId ? { id: v.uploadId, ...v.upload } : null,
                subtitles: subtitles.filter((x) => x.episode_id === e._id).map((x) => x.language_code),
              };
            }),
        ),
      })),
    ),
  };
}
export type TitleDetails = Awaited<ReturnType<typeof titleDetails>>;

export async function studioTitle(c: ICreator, animeId: string, base: string) {
  return titleDetails(await ownTitle(c, animeId), base);
}

/** Every title of a creator, without the episodes. */
export async function studioTitles(c: ICreator, base: string) {
  const titles = await CreatorTitle.find({ creator_id: c._id }).sort({ created_at: -1 }).lean<ICreatorTitle[]>();
  return Promise.all(
    titles.map(async (t) => {
      const { seasons, ...d } = await titleDetails(t, base);
      const eps = seasons.flatMap((s) => s.episodes);
      const views = await WatchingHistory.countDocuments({ anime_id: t.anime_id, user_id: { $ne: c.owner_id } });
      return { ...d, seasonCount: seasons.length, episodeCount: eps.length, liveEpisodes: eps.filter((e) => e.live).length, waitingEpisodes: eps.filter((e) => e.status === 'review').length, views };
    }),
  );
}

// ── Titles ───────────────────────────────────────────────────────────────

async function saveArabic(animeId: string, title: string | null | undefined, synopsis: string | null | undefined, fallback: string) {
  if (!title && !synopsis) await AnimeTranslation.deleteOne({ anime_id: animeId, language_code: 'ar' });
  else await AnimeTranslation.updateOne({ anime_id: animeId, language_code: 'ar' }, { $set: { title: title || fallback, synopsis: synopsis || null } }, { upsert: true });
}

const animeFields = async (c: ICreator, i: TitleInput) => ({
  title: i.title,
  synopsis: i.synopsis,
  tags: [...new Set(i.tags)],
  age_rating: i.ageRating === 'ALL' ? null : i.ageRating,
  status: (i.finished ? 'FINISHED' : 'RELEASING') as IAnime['status'],
  cover_media_id: await ownPicture(c.owner_id, i.cover, 'cover'),
  banner_media_id: await ownPicture(c.owner_id, i.banner, 'banner'),
});

const GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mahou Shoujo', 'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller'];
const NOT_FOR_CREATORS = ['Ecchi', 'Hentai'];

/** What a creator can choose from: the usual genres, even on an empty catalogue, and Mangawy's own. */
export async function studioGenres() {
  const ours = (await Genre.find({}, { name: 1 }).lean()).map((g) => g.name);
  return [...new Set([...GENRES, ...ours])].filter((g) => !NOT_FOR_CREATORS.includes(g)).sort();
}

async function knownGenres(names: string[]) {
  const known = await studioGenres();
  if (!names.every((n) => known.includes(n))) throw new AppError('VALIDATION_FAILED', 'Pick genres from the list.', { field: 'genres' });
  return [...new Set(names)];
}

export async function createTitle(c: ICreator, kind: CreatorTitleKind, input: TitleInput) {
  assertActive(c);
  if ((await CreatorTitle.countDocuments({ creator_id: c._id })) >= MAX_TITLES) throw new AppError('CONFLICT', `A studio can hold up to ${MAX_TITLES} titles.`);
  const genres = await knownGenres(input.genres);
  const anime = await Anime.create({
    ...(await animeFields(c, input)),
    format: FORMAT_OF[kind],
    source_material: 'ORIGINAL',
    studios: [c.name],
    is_published: false,
    // Nothing to fetch from AniList for it.
    enriched_at: new Date(),
  });
  try {
    await CreatorTitle.create({ anime_id: anime._id, creator_id: c._id, kind });
    await setGenres(anime._id, genres);
    await saveArabic(anime._id, input.titleAr, input.synopsisAr, input.title);
    await AnimeSeason.create({ anime_id: anime._id, season_number: 1 });
    // A film or a short is one video.
    if (kind !== 'series') await addEpisode(c, anime._id, { seasonNumber: 1, title: input.title });
  } catch (e) {
    await deleteTitle(c, anime._id, true).catch(() => undefined);
    throw e;
  }
  return anime._id;
}

export async function updateTitle(c: ICreator, animeId: string, input: TitleInput) {
  assertActive(c);
  const t = await ownTitle(c, animeId);
  const before = await Anime.findById(animeId).orFail();
  const genres = await knownGenres(input.genres);
  const fields = await animeFields(c, input);
  const old = [before.cover_media_id, before.banner_media_id];
  before.set(fields);
  const changed = before.isModified('title') || before.isModified('synopsis') || before.isModified('cover_media_id') || before.isModified('banner_media_id');
  await before.save();
  await setGenres(animeId, genres);
  await saveArabic(animeId, input.titleAr, input.synopsisAr, input.title);
  if (changed) await CreatorTitle.updateOne({ _id: t._id }, { changed_at: new Date() });
  await deletePictures(old.filter((id) => id !== fields.cover_media_id && id !== fields.banner_media_id));
  await syncTitle(animeId);
}

/** Deletes a title with its videos, pictures and everything people left on it. */
export async function deleteTitle(c: ICreator, animeId: string, force = false) {
  const t = await CreatorTitle.findOne({ anime_id: animeId, creator_id: c._id }).lean();
  if (!t && !force) throw notFound('Title');
  if (!force) assertActive(c);
  const [anime, episodes] = await Promise.all([Anime.findById(animeId).lean(), AnimeEpisode.find({ anime_id: animeId }).lean()]);
  await Anime.updateOne({ _id: animeId }, { is_published: false });
  for (const e of episodes) await removeEpisode(e._id, force);
  await Promise.all([
    AnimeSeason.deleteMany({ anime_id: animeId }),
    AnimeTranslation.deleteMany({ anime_id: animeId }),
    AnimeGenre.deleteMany({ anime_id: animeId }),
    ContentLicense.deleteMany({ content_type: 'ANIME', content_id: animeId }),
    ContentAccessRule.deleteMany({ content_type: 'ANIME', content_id: animeId }),
    WatchingHistory.deleteMany({ anime_id: animeId }),
    WatchingProgress.deleteMany({ anime_id: animeId }),
    TitleLike.deleteMany({ anime_id: animeId }),
    TitleComment.deleteMany({ anime_id: animeId }),
    deletePictures([anime?.cover_media_id, anime?.banner_media_id]),
  ]);
  await Anime.deleteOne({ _id: animeId });
  await CreatorTitle.deleteOne({ anime_id: animeId });
}

export async function setPaused(c: ICreator, animeId: string, paused: boolean) {
  assertActive(c);
  const t = await ownTitle(c, animeId);
  await CreatorTitle.updateOne({ _id: t._id }, { paused });
  await syncTitle(animeId);
}

/**
 * Sends a title, and every episode that has a video and was not reviewed yet,
 * to Mangawy. A trusted creator's work goes out at once.
 */
export async function submitTitle(c: ICreator, animeId: string, rights: { kind: RightsKind; note: string }) {
  assertApproved(c);
  const t = await ownTitle(c, animeId);
  if (t.status === 'removed') throw new AppError('FORBIDDEN', 'Mangawy removed this title, so it cannot be sent again.', { details: { reason: 'TITLE_REMOVED' } });
  const anime = await Anime.findById(animeId, { cover_media_id: 1 }).lean();
  if (!anime?.cover_media_id) throw new AppError('VALIDATION_FAILED', 'Add a cover first.', { field: 'cover', details: { reason: 'NO_COVER' } });
  // A file that is still on its way (or was given up half-way) is not a video yet.
  const states = new Map((await uploads.episodeVideoStates(animeId)).episodes.map((e) => [e.id, e.state === 'PROCESSING' && e.upload?.status === 'UPLOADING' ? 'UPLOADING' : e.state]));
  const rows = await CreatorEpisode.find({ anime_id: animeId, status: { $in: ['draft', 'rejected'] } }).lean();
  const sendable = rows.filter((r) => ['READY', 'PROCESSING'].includes(states.get(r.episode_id) ?? '')).map((r) => r.episode_id);
  const waiting = await CreatorEpisode.exists({ anime_id: animeId, status: { $in: ['review', 'approved'] } });
  if (!sendable.length && (t.status === 'approved' || t.status === 'review' || !waiting)) throw new AppError('VALIDATION_FAILED', 'Upload the video of at least one episode first.', { field: 'episodes', details: { reason: 'NO_VIDEO' } });
  const now = new Date();
  const to = c.trusted ? 'approved' : 'review';
  await CreatorEpisode.updateMany({ episode_id: { $in: sendable } }, { status: to, reason: null });
  await CreatorTitle.updateOne(
    { _id: t._id },
    {
      rights: { ...rights, confirmed_at: now },
      reason: null,
      submitted_at: now,
      ...(t.status === 'approved' ? {} : { status: to }),
      ...(c.trusted ? { reviewed_at: now, reviewed_by: null } : {}),
    },
  );
  await syncTitle(animeId);
  return { published: c.trusted, episodes: sendable.length };
}

// ── Episodes ─────────────────────────────────────────────────────────────

const markers = (i: EpisodeInput) => ({ intro_start_seconds: i.introStart ?? null, intro_end_seconds: i.introEnd ?? null, outro_start_seconds: i.outroStart ?? null, outro_end_seconds: i.outroEnd ?? null });

async function saveEpisodeArabic(episodeId: string, title: string | null | undefined) {
  if (title) await AnimeEpisodeTranslation.updateOne({ episode_id: episodeId, language_code: 'ar' }, { $set: { title } }, { upsert: true });
  else await AnimeEpisodeTranslation.deleteOne({ episode_id: episodeId, language_code: 'ar' });
}

/** Adds an episode; without a number it takes the next one. */
export async function addEpisode(c: ICreator, animeId: string, input: EpisodeInput & { seasonNumber: number; number?: number }) {
  assertActive(c);
  const t = await ownTitle(c, animeId);
  const count = await CreatorEpisode.countDocuments({ anime_id: animeId });
  if (t.kind !== 'series' && count) throw new AppError('CONFLICT', 'A film or a short holds one video.');
  if (count >= MAX_EPISODES) throw new AppError('CONFLICT', `A title can hold up to ${MAX_EPISODES} episodes.`);
  const last = await AnimeSeason.findOne({ anime_id: animeId }).sort({ season_number: -1 }).lean();
  if (input.seasonNumber > (last?.season_number ?? 0) + 1) throw new AppError('VALIDATION_FAILED', 'Add the seasons in order.', { field: 'seasonNumber' });
  const season = await AnimeSeason.findOneAndUpdate({ anime_id: animeId, season_number: input.seasonNumber }, { $setOnInsert: { anime_id: animeId, season_number: input.seasonNumber } }, { upsert: true, returnDocument: 'after' }).orFail();
  const highest = await AnimeEpisode.findOne({ anime_season_id: season._id }).sort({ episode_number: -1 }).lean();
  const number = input.number ?? Math.floor(highest?.episode_number ?? 0) + 1;
  if (await AnimeEpisode.exists({ anime_season_id: season._id, episode_number: number })) throw new AppError('CONFLICT', `Season ${input.seasonNumber} already has an episode ${number}.`, { field: 'number' });
  const fields = { ...markers(input), title: input.title || null, synopsis: input.synopsis || null };
  checkMarkers(fields);
  const ep = await AnimeEpisode.create({ ...fields, thumbnail_media_id: await ownPicture(c.owner_id, input.thumbnail, 'thumbnail'), anime_season_id: season._id, anime_id: animeId, episode_number: number, is_published: false });
  await CreatorEpisode.create({ episode_id: ep._id, anime_id: animeId, creator_id: c._id, publish_at: input.publishAt ?? null });
  await saveEpisodeArabic(ep._id, input.titleAr);
  await syncTitle(animeId);
  return ep._id;
}

export async function updateEpisode(c: ICreator, episodeId: string, input: EpisodeInput & { number?: number }) {
  assertActive(c);
  const row = await ownEpisode(c, episodeId);
  const ep = await AnimeEpisode.findById(episodeId).orFail();
  const before = ep.thumbnail_media_id;
  if (input.number !== undefined && input.number !== ep.episode_number) {
    if (await AnimeEpisode.exists({ anime_season_id: ep.anime_season_id, episode_number: input.number })) throw new AppError('CONFLICT', `There is already an episode ${input.number} in this season.`, { field: 'number' });
    ep.episode_number = input.number;
  }
  // undefined keeps the picture; null goes back to the frame taken from the video.
  const own = input.thumbnail === undefined ? before : input.thumbnail ? await ownPicture(c.owner_id, input.thumbnail, 'thumbnail') : ((await MediaAsset.findOne({ storage_key: `anime/${ep.anime_id}/${episodeId}/thumbnail.jpg` }, { _id: 1 }).lean())?._id ?? null);
  ep.set({ ...markers(input), title: input.title || null, synopsis: input.synopsis || null, thumbnail_media_id: own });
  checkMarkers(ep.toObject());
  await ep.save();
  await saveEpisodeArabic(episodeId, input.titleAr);
  // An episode people can already watch keeps its date.
  if (!row.live) await CreatorEpisode.updateOne({ _id: row._id }, { publish_at: input.publishAt ?? null });
  if (before !== own) await deletePictures([before]);
  await syncTitle(row.anime_id);
}

/** Everything of one episode. `force`: a file storage will not delete does not stop it. */
async function removeEpisode(episodeId: string, force: boolean) {
  const ep = await AnimeEpisode.findById(episodeId).lean();
  if (!ep) return;
  for (const u of await VideoUpload.find({ 'match.episode_id': episodeId, status: { $in: BUSY.filter((s) => s !== 'PROCESSING') } }, { _id: 1 }).lean()) await uploads.cancelUpload(u._id);
  if (await StreamingAsset.exists({ episode_id: episodeId, media_asset_id: { $ne: null } })) {
    await deleteEpisodeVideo(episodeId).catch((e) => {
      if (!force) throw e;
      console.error('[creators] could not delete the video of', episodeId, e);
    });
  } else if (!force && (await VideoUpload.exists({ 'match.episode_id': episodeId, status: 'PROCESSING' }))) {
    throw new AppError('CONFLICT', 'The video is being prepared. Wait until it is ready, then delete it.', { details: { reason: 'PROCESSING' } });
  }
  await Promise.all([
    StreamingAsset.deleteMany({ episode_id: episodeId, media_asset_id: null }),
    AnimeEpisodeTranslation.deleteMany({ episode_id: episodeId }),
    WatchingHistory.deleteMany({ episode_id: episodeId }),
    CreatorEpisode.deleteOne({ episode_id: episodeId }),
    deletePictures([ep.thumbnail_media_id]),
  ]);
  await AnimeEpisode.deleteOne({ _id: episodeId });
}

export async function deleteEpisode(c: ICreator, episodeId: string) {
  assertActive(c);
  const row = await ownEpisode(c, episodeId);
  const t = await ownTitle(c, row.anime_id);
  if (t.kind !== 'series') throw new AppError('CONFLICT', 'A film or a short always has its one video. Delete the title instead.');
  const season = (await AnimeEpisode.findById(episodeId, { anime_season_id: 1 }).lean())?.anime_season_id;
  await removeEpisode(episodeId, false);
  // The last episode of an added season takes the season with it.
  if (season && !(await AnimeEpisode.exists({ anime_season_id: season }))) await AnimeSeason.deleteOne({ _id: season, season_number: { $gt: 1 } });
  await syncTitle(row.anime_id);
}

// ── Videos ───────────────────────────────────────────────────────────────

export async function startUpload(c: ICreator, episodeId: string, file: { fileName: string; sizeBytes: number; lastModified?: number; mimeType?: string }) {
  assertApproved(c);
  const row = await ownEpisode(c, episodeId);
  if ((await ownTitle(c, row.anime_id)).status === 'removed') throw new AppError('FORBIDDEN', 'Mangawy removed this title.', { details: { reason: 'TITLE_REMOVED' } });
  if (file.sizeBytes > env.creators.maxFileBytes) throw new AppError('VALIDATION_FAILED', `A video can be up to ${Math.round(env.creators.maxFileBytes / 1024 ** 3)} GB.`, { field: 'sizeBytes', details: { reason: 'FILE_TOO_BIG' } });
  const working = await VideoUpload.exists({ 'match.episode_id': episodeId, status: { $in: ['UPLOADED', 'INSPECTING', 'NEEDS_REVIEW', 'QUEUED', 'PROCESSING'] } });
  if (working) throw new AppError('CONFLICT', 'This episode’s video is still being prepared.', { details: { reason: 'PROCESSING' } });

  const same = await VideoUpload.findOne({ 'match.episode_id': episodeId, uploaded_by: c.owner_id, status: 'UPLOADING', original_filename: file.fileName.slice(0, 255), size_bytes: file.sizeBytes }, { _id: 1 }).lean();
  // Another try with a different file: the unfinished one makes room.
  for (const u of await VideoUpload.find({ 'match.episode_id': episodeId, status: { $in: ['UPLOADING', 'FAILED'] }, _id: { $ne: same?._id } }, { _id: 1 }).lean()) await uploads.cancelUpload(u._id);
  if (!same && (await storageUsed(c._id)) + file.sizeBytes > quotaOf(c)) throw new AppError('CONFLICT', 'This video does not fit in the space your studio has left.', { field: 'sizeBytes', details: { reason: 'QUOTA' } });

  const out = await uploads.createUpload({ ...file, episodeId, replaceExisting: true }, c.owner_id);
  // A new video for something already reviewed has to be looked at again.
  if (!out.resumed && !c.trusted && row.status !== 'draft') {
    await CreatorEpisode.updateOne({ _id: row._id }, { status: 'draft', reason: null });
    await syncTitle(row.anime_id);
  }
  return out;
}

/** The upload, only if it is this creator's and goes to one of their episodes. */
export async function assertOwnUpload(c: ICreator, uploadId: string) {
  const u = await VideoUpload.findOne({ _id: uploadId, uploaded_by: c.owner_id }, { 'match.episode_id': 1 }).lean();
  if (!u?.match.episode_id || !(await CreatorEpisode.exists({ episode_id: u.match.episode_id, creator_id: c._id }))) throw notFound('Upload');
}

export async function deleteVideo(c: ICreator, episodeId: string) {
  assertActive(c);
  const row = await ownEpisode(c, episodeId);
  const out = await deleteEpisodeVideo(episodeId);
  if (row.status !== 'draft') await CreatorEpisode.updateOne({ _id: row._id }, { status: 'draft', reason: null });
  await syncTitle(row.anime_id);
  return out;
}
