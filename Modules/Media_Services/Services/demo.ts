// "Mangawy Test Signal": a short original title Mangawy owns outright
// (generated colour bars + tones), published through the real pipeline —
// provider with a verified agreement, worldwide license, access rules,
// HLS/DASH/MP4 packages and Arabic/English subtitles. Used by the integration
// tests and the local demo (DEMO=1 bun run dev:memory). Not fake data: every
// file is real, playable media.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Anime, AnimeEpisode, AnimeEpisodeTranslation, AnimeGenre, AnimeSeason, AnimeTranslation, Genre } from '../../Anime_Services/Models';
import { ContentAccessRule, ContentLicense, ContentProvider } from '../../Content_Access_Services/Models';
import { PlanFeature, SubscriptionPlan } from '../../Subscription_Services';
import { ingestEpisodeVideo, ingestSubtitle } from './ingest';
import { generateTestSignal } from './packager';
import { mediaRoot } from './storage';

export const DEMO_PROVIDER = 'Mangawy Studio';
export const DEMO_TITLE = 'Mangawy Test Signal';

const vtt = (lines: [string, string, string][]) => 'WEBVTT\n\n' + lines.map(([a, b, t]) => `${a} --> ${b}\n${t}`).join('\n\n') + '\n';

function subtitles(ep: number, seconds: number, language: 'ar' | 'en') {
  const text =
    language === 'ar'
      ? [`إشارة اختبار مانجاوي — الحلقة ${ep}`, 'هذه ترجمة عربية حقيقية من ملف WebVTT', 'نهاية الحلقة']
      : [`Mangawy Test Signal — episode ${ep}`, 'These are real English WebVTT subtitles', 'End of episode'];
  const t = (s: number) => `00:00:${String(Math.floor(s)).padStart(2, '0')}.000`;
  const third = Math.floor(seconds / 3);
  return vtt([
    [t(0.5), t(third), text[0]!],
    [t(third), t(third * 2), text[1]!],
    [t(third * 2), t(seconds - 0.5), text[2]!],
  ]);
}

export interface DemoOptions {
  episodes?: number;
  seconds?: number;
  /** Episode numbers that get every protocol (others get HLS only). */
  fullEpisodes?: number[];
  /** Episode numbers that need Premium. */
  premiumEpisodes?: number[];
  /** Episode numbers without subtitles. */
  noSubtitleEpisodes?: number[];
}

export async function seedDemoTitle(opts: DemoOptions = {}) {
  const count = opts.episodes ?? 3;
  const seconds = opts.seconds ?? 30;
  const now = new Date();
  const tenYears = new Date(now.getTime() + 10 * 365 * 86_400_000);

  const provider = await ContentProvider.findOneAndUpdate(
    { name: DEMO_PROVIDER },
    {
      $setOnInsert: { name: DEMO_PROVIDER, provider_type: 'INTERNAL', adapter: 'MANGAWY_STORAGE', configuration: { languages: ['ja', 'ar'], protocols: ['HLS', 'DASH', 'MP4'] }, priority: 60 },
      $set: {
        is_active: true,
        agreement: {
          reference: 'MANGAWY-ORIGINAL-CONTENT',
          territories: ['WW'],
          distribution_types: ['STREAMING', 'DOWNLOAD'],
          commercial_use: true,
          starts_at: new Date(now.getTime() - 86_400_000),
          expires_at: tenYears,
          verified_at: now,
          verified_by: 'system',
          notes: 'Content produced and owned by Mangawy (generated test signal).',
        },
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).orFail();

  let anime = await Anime.findOne({ title: DEMO_TITLE });
  if (!anime) {
    anime = await Anime.create({
      title: DEMO_TITLE,
      original_title: 'マンガウィ・テストシグナル',
      synopsis: 'A short original test broadcast made by Mangawy to verify streaming end to end: colour bars, a running clock, two audio languages and subtitles.',
      format: 'ONA',
      status: 'FINISHED',
      season: 'WINTER',
      season_year: now.getUTCFullYear(),
      episode_count: count,
      episode_duration_minutes: 1,
      source_material: 'ORIGINAL',
      age_rating: 'G',
      start_date: now,
      average_score: 8.5,
      popularity_score: 1000,
      is_published: true,
    });
    await AnimeTranslation.create({ anime_id: anime._id, language_code: 'ar', title: 'إشارة اختبار مانجاوي', synopsis: 'بث اختباري أصلي قصير من مانجاوي للتحقق من البث من البداية للنهاية.' });
    await AnimeTranslation.create({ anime_id: anime._id, language_code: 'en', title: DEMO_TITLE });
    const g = await Genre.findOneAndUpdate({ name: 'Sci-Fi' }, { $setOnInsert: { name: 'Sci-Fi', slug: 'sci-fi' } }, { upsert: true, returnDocument: 'after' }).orFail();
    await AnimeGenre.create({ anime_id: anime._id, genre_id: g._id });
  }
  const season = await AnimeSeason.findOneAndUpdate(
    { anime_id: anime._id, season_number: 1 },
    { $setOnInsert: { anime_id: anime._id, season_number: 1, title: 'Season 1', episode_count: count } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();

  await ContentLicense.findOneAndUpdate(
    { provider_id: provider._id, content_type: 'ANIME', content_id: anime._id, license_reference: 'MANGAWY-ORIGINAL-CONTENT' },
    { $set: { territory_codes: ['WW'], distribution_type: 'STREAMING', starts_at: new Date(now.getTime() - 86_400_000), ends_at: tenYears, status: 'ACTIVE' } },
    { upsert: true },
  );
  await ContentAccessRule.findOneAndUpdate({ content_type: 'ANIME', content_id: anime._id, is_active: true }, { $set: { access_type: 'FREE' } }, { upsert: true });

  const plan = await SubscriptionPlan.findOneAndUpdate(
    { name: 'Mangawy Premium' },
    { $setOnInsert: { name: 'Mangawy Premium', description: 'All premium episodes', billing_interval: 'MONTHLY', price_amount_minor: 9900, currency_code: 'EGP', trial_days: 7, is_active: true } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  await PlanFeature.updateOne({ plan_id: plan._id, feature_key: 'tier' }, { $setOnInsert: { plan_id: plan._id, feature_key: 'tier', feature_value: 1 } }, { upsert: true });

  const work = path.join(mediaRoot(), '.sources');
  await mkdir(work, { recursive: true });
  const episodes = [];
  for (let n = 1; n <= count; n++) {
    const ep = await AnimeEpisode.findOneAndUpdate(
      { anime_season_id: season._id, episode_number: n },
      {
        $setOnInsert: { anime_season_id: season._id, anime_id: anime._id, episode_number: n },
        $set: {
          title: `Signal ${n}`,
          synopsis: `Test broadcast number ${n}.`,
          is_published: true,
          duration_seconds: seconds,
          intro_start_seconds: 0,
          intro_end_seconds: Math.max(3, Math.floor(seconds * 0.15)),
          outro_start_seconds: Math.floor(seconds * 0.85),
          outro_end_seconds: seconds,
        },
      },
      { upsert: true, returnDocument: 'after' },
    ).orFail();
    await AnimeEpisodeTranslation.updateOne({ episode_id: ep._id, language_code: 'ar' }, { $set: { title: `الإشارة ${n}` } }, { upsert: true });
    const source = await generateTestSignal(path.join(work, `episode-${n}.mp4`), { seconds, hue: (n - 1) * 120, audioLanguages: ['ja', 'ar'] });
    const protocols: Array<'HLS' | 'DASH' | 'MP4'> = (opts.fullEpisodes ?? [1]).includes(n) ? ['HLS', 'DASH', 'MP4'] : ['HLS'];
    const assets = await ingestEpisodeVideo({ episodeId: ep._id, providerId: provider._id, sourceFile: source, protocols, audioLanguages: ['ja', 'ar'] });
    if (!(opts.noSubtitleEpisodes ?? []).includes(n)) {
      await ingestSubtitle({ episodeId: ep._id, content: subtitles(n, seconds, 'ar'), languageCode: 'ar', isDefault: true });
      await ingestSubtitle({ episodeId: ep._id, content: subtitles(n, seconds, 'en'), languageCode: 'en' });
    }
    if ((opts.premiumEpisodes ?? []).includes(n)) {
      await ContentAccessRule.findOneAndUpdate({ content_type: 'EPISODE', content_id: ep._id, is_active: true }, { $set: { access_type: 'PREMIUM', minimum_plan_id: plan._id } }, { upsert: true });
    }
    episodes.push({ episode: ep.toObject(), assets });
  }
  await rm(work, { recursive: true, force: true });
  return { provider: provider.toObject(), anime: anime.toObject(), season: season.toObject(), plan: plan.toObject(), episodes };
}
