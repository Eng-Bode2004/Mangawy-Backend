import express, { Router, type Request } from 'express';
import { z } from 'zod';
import { apiBaseOf } from '../../../common/http';
import { authenticate, auth } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import { ContentProvider } from '../../Content_Access_Services/Models';
import { adapterFor } from '../../Content_Access_Services/Services/engine';
import { ExternalSource } from '../../Integrations_Services/Models';
import { ANILIST_CAPABILITIES, aniListHealth, browseAniList, importFromAniList, searchAniList } from '../../Integrations_Services/Services/anilist';
import { ANIME_FORMATS, ANIME_STATUSES, SEASONS, SOURCE_MATERIALS } from '../Models';
import * as adminCatalog from '../Services/admin';
import { animeDetails, listEpisodes, listGenres, listSeasons, searchAnime, TITLE_KIND_PARAMS, titleKindParam } from '../Services/catalog';
import * as discovery from '../Services/discover';
import { adminHome, homePage, MAX_BANNER, MAX_PLACED, saveHome } from '../Services/home';
import { HOME_SECTIONS } from '../Models/home';
import { addEpisodeEmbed, addEpisodeLink, removeEpisodeLink } from '../../Content_Access_Services/Services/links';

const uuid = z.uuid();
const idParams = z.object({ id: uuid });
const lang = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ar');
const date = z.coerce.date();

// ── /catalog (public) ────────────────────────────────────────────────────

export function catalogRouter() {
  const r = Router();
  r.use(rateLimit({ name: 'catalog', windowMs: 60_000, max: 240 }));
  r.get(
      '/anime',
      validate({
        query: z.object({
          q: z.string().trim().min(1).max(100).optional(),
          kind: z.enum(TITLE_KIND_PARAMS).transform(titleKindParam).optional(),
          available: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
          genre: z.string().trim().max(120).optional(),
          format: z.enum(ANIME_FORMATS).optional(),
          status: z.enum(ANIME_STATUSES).optional(),
          season: z.enum(SEASONS).optional(),
          year: z.coerce.number().int().min(1900).max(2200).optional(),
          sort: z.enum(['popular', 'score', 'newest', 'title']).default('popular'),
          page: z.coerce.number().int().min(1).default(1),
          limit: z.coerce.number().int().min(1).max(50).default(24),
          lang,
        }),
      }),
      async (req, res) => res.json(await searchAnime(res.locals.query, apiBaseOf(req))),
  );
  r.get('/genres', async (_req, res) => res.json({ items: await listGenres() }));
  // The Home page as admins arranged it (parts in order, with their titles).
  r.get('/home', validate({ query: z.object({ lang }) }), async (req, res) => res.json(await homePage(res.locals.query.lang, apiBaseOf(req))));

  // Advanced discovery: every filter narrows the same list.
  const csv = z
      .string()
      .trim()
      .max(600)
      .transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10))
      .optional();
  const year = z.coerce.number().int().min(1900).max(2200).optional();
  r.get(
      '/discover',
      validate({
        query: z.object({
          kind: z.enum(TITLE_KIND_PARAMS).transform(titleKindParam).optional(),
          available: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
          q: z.string().trim().min(1).max(100).optional(),
          character: z.string().trim().min(2).max(100).optional(),
          voiceActor: z.string().trim().min(2).max(100).optional(),
          studio: z.string().trim().min(2).max(100).optional(),
          genres: csv,
          themes: csv,
          year,
          yearFrom: year,
          yearTo: year,
          description: z.string().trim().min(3).max(400).optional(),
          sort: z.enum(['relevance', 'popular', 'score', 'newest', 'title']).default('relevance'),
          page: z.coerce.number().int().min(1).max(500).default(1),
          limit: z.coerce.number().int().min(1).max(50).default(24),
          lang,
        }),
      }),
      async (req, res) => res.json(await discovery.discover(res.locals.query, apiBaseOf(req))),
  );
  const suggestQ = validate({ query: z.object({ q: z.string().trim().min(2).max(100) }) });
  r.get('/discover/characters', suggestQ, async (_req, res) => res.json({ items: await discovery.characterSuggestions(res.locals.query.q) }));
  r.get('/discover/voice-actors', suggestQ, async (_req, res) => res.json({ items: await discovery.voiceActorSuggestions(res.locals.query.q) }));
  r.get('/discover/studios', suggestQ, async (_req, res) => res.json({ items: await discovery.studioSuggestions(res.locals.query.q) }));
  r.get('/discover/themes', async (_req, res) => res.json({ items: await discovery.listThemes() }));
  r.get('/discover/years', async (_req, res) => res.json(await discovery.yearRange()));
  // Visual search: the image goes to trace.moe (limited monthly quota), so few per visitor.
  r.post(
      '/discover/image',
      rateLimit({ name: 'discover-image', windowMs: 3600_000, max: 20 }),
      express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], limit: 8 * 1024 * 1024 }),
      validate({ query: z.object({ lang }) }),
      async (req, res) => res.json(await discovery.searchByImage(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.get('content-type') ?? 'image/jpeg', res.locals.query.lang, apiBaseOf(req))),
  );
  r.get('/anime/:id/cast', validate({ params: idParams }), async (req, res) => res.json({ items: await discovery.animeCast(req.params.id as string) }));
  r.get('/anime/:id', validate({ params: idParams, query: z.object({ lang }) }), async (req, res) => res.json(await animeDetails(req.params.id as string, res.locals.query.lang, apiBaseOf(req))));
  r.get('/anime/:id/seasons', validate({ params: idParams }), async (req, res) => res.json({ items: await listSeasons(req.params.id as string) }));
  r.get('/anime/:id/episodes', validate({ params: idParams, query: z.object({ seasonId: uuid.optional(), lang }) }), async (req, res) =>
      res.json({ items: await listEpisodes(req.params.id as string, res.locals.query.seasonId, res.locals.query.lang, apiBaseOf(req)) }),
  );
  return r;
}

// ── /admin/catalog ───────────────────────────────────────────────────────

const translation = z.object({ languageCode: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/), title: z.string().trim().min(1).max(255), synopsis: z.string().max(20_000).nullable().optional() });

const animeBody = z.object({
  title: z.string().trim().min(1).max(255),
  original_title: z.string().trim().max(255).nullable().optional(),
  synopsis: z.string().max(20_000).nullable().optional(),
  format: z.enum(ANIME_FORMATS),
  status: z.enum(ANIME_STATUSES),
  season: z.enum(SEASONS).nullable().optional(),
  season_year: z.number().int().min(1900).max(2200).nullable().optional(),
  episode_count: z.number().int().min(0).nullable().optional(),
  episode_duration_minutes: z.number().int().min(0).max(1000).nullable().optional(),
  source_material: z.enum(SOURCE_MATERIALS).nullable().optional(),
  age_rating: z.string().max(20).nullable().optional(),
  start_date: date.nullable().optional(),
  end_date: date.nullable().optional(),
  is_published: z.boolean().optional(),
  genres: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
  translations: z.array(translation).max(10).optional(),
});

const seconds = z.number().int().min(0).max(100_000).nullable().optional();
const episodeBody = z.object({
  episode_number: z.number().min(0).max(9999.99),
  title: z.string().trim().max(255).nullable().optional(),
  synopsis: z.string().max(10_000).nullable().optional(),
  duration_seconds: seconds,
  air_date: date.nullable().optional(),
  is_published: z.boolean().optional(),
  intro_start_seconds: seconds,
  intro_end_seconds: seconds,
  outro_start_seconds: seconds,
  outro_end_seconds: seconds,
  translations: z.array(translation.extend({ title: z.string().trim().max(255).nullable().optional() })).max(10).optional(),
});

export function adminCatalogRouter() {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access'), authorize('catalog:manage'));
  const who = (req: Request) => auth(req).userId;

  r.get(
      '/anime',
      validate({
        query: z.object({
          q: z.string().trim().max(100).optional(),
          kind: z.enum(TITLE_KIND_PARAMS).transform(titleKindParam).optional(),
          format: z.enum(ANIME_FORMATS).optional(),
          status: z.enum(ANIME_STATUSES).optional(),
          year: z.coerce.number().int().min(1900).max(2200).optional(),
          video: z.enum(['none', 'some', 'complete']).optional(),
          published: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
          sort: z.enum(['popular', 'updated', 'title', 'newest', 'year']).default('popular'),
          page: z.coerce.number().int().min(1).default(1),
          limit: z.coerce.number().int().min(1).max(100).default(25),
        }),
      }),
      async (req, res) => res.json(await adminCatalog.listAdminAnime(res.locals.query, apiBaseOf(req))),
  );
  r.get('/anime/:id', validate({ params: idParams }), async (req, res) => res.json(await adminCatalog.adminAnime(req.params.id as string, apiBaseOf(req))));

  // How the Home page and the Series and Movies lists are arranged.
  r.get('/home', async (req, res) => res.json(await adminHome('en', apiBaseOf(req))));
  r.put(
      '/home',
      validate({
        body: z.object({
          version: z.number().int().min(0),
          sections: z
              .array(z.object({ key: z.enum(HOME_SECTIONS), visible: z.boolean(), ids: z.array(uuid).max(MAX_PLACED).default([]) }))
              .min(1)
              .refine((l) => new Set(l.map((s) => s.key)).size === l.length, { message: 'Each part can appear once.' })
              .refine((l) => (l.find((s) => s.key === 'spotlight')?.ids.length ?? 0) <= MAX_BANNER, { message: `The banner takes up to ${MAX_BANNER} titles.` }),
        }),
      }),
      async (req, res) => {
        const saved = await saveHome(req.body, who(req));
        await audit(req, { action: 'catalog.home_update', targetType: 'home_layout', targetId: 'home', details: { order: saved.map((s) => s.key), hidden: saved.filter((s) => !s.visible).map((s) => s.key), placed: Object.fromEntries(saved.filter((s) => s.anime_ids.length).map((s) => [s.key, s.anime_ids.length])) } });
        res.json(await adminHome('en', apiBaseOf(req)));
      },
  );

  // Video links: a pasted URL for an episode or movie. Any host is accepted;
  // no rights confirmation is required. The URL is stored and published at once.
  r.post(
      '/episodes/:id/links',
      authorize('streaming:manage'),
      validate({
        params: idParams,
        body: z.object({
          url: z.string().trim().min(8).max(2000),
          languageCode: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ja'),
          confirmRights: z.boolean().optional(),
          rightsReference: z.string().trim().max(255).optional(),
          // More episodes of the same series that use this link too.
          episodeIds: z.array(uuid).max(2000).optional(),
        }),
      }),
      async (req, res) => {
        const out = await addEpisodeLink(req.params.id as string, req.body, who(req));
        await audit(req, { action: 'catalog.episode_link_add', targetType: 'episode', targetId: req.params.id as string, details: { host: out.source.host, protocol: out.protocol, assetId: out.assetId, playable: out.playable, episodes: out.episodes } });
        res.status(201).json(out);
      },
  );
  r.post(
      '/episodes/:id/embeds',
      authorize('streaming:manage'),
      validate({
        params: idParams,
        body: z.object({
          url: z.string().trim().min(8).max(2000),
          languageCode: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ja'),
          confirmRights: z.boolean().optional(),
          rightsReference: z.string().trim().max(255).optional(),
          // More episodes of the same series that use this link too.
          episodeIds: z.array(uuid).max(2000).optional(),
        }),
      }),
      async (req, res) => {
        const out = await addEpisodeEmbed(req.params.id as string, req.body, who(req));
        await audit(req, { action: 'catalog.episode_embed_add', targetType: 'episode', targetId: req.params.id as string, details: { host: out.source.host, assetId: out.assetId, episodes: out.episodes } });
        res.status(201).json(out);
      },
  );
  // Import from a direct stream URL (.m3u8/.mpd/.mp4) or an S3 key you own.
  r.post(
      '/episodes/:id/import-stream',
      authorize('streaming:manage'),
      validate({
        params: idParams,
        body: z.object({
          url: z.string().trim().min(8).max(2000).optional(),
          s3Key: z.string().trim().min(1).max(1024).optional(),
          languageCode: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ja'),
          headers: z.record(z.string(), z.string()).optional(),
          protocols: z.array(z.enum(['HLS', 'DASH', 'MP4'])).optional(),
        }).refine((b) => !!(b.url || b.s3Key), { message: 'Provide a url or an s3Key.' }),
      }),
      async (req, res) => {
        const { importStreamFromUrl } = await import('../../Content_Access_Services/Services/importStream');
        const job = await importStreamFromUrl({
          episodeId: req.params.id as string,
          url: req.body.url,
          s3Key: req.body.s3Key,
          languageCode: req.body.languageCode,
          headers: req.body.headers,
          protocols: req.body.protocols,
        });
        await audit(req, { action: 'catalog.episode_import_stream', targetType: 'episode', targetId: req.params.id as string, details: { url: req.body.url ?? null, s3Key: req.body.s3Key ?? null, jobId: job.id } });
        res.status(202).json({ jobId: job.id });
      },
  );
  r.get('/import-stream/:jobId', authorize('streaming:manage'), async (req, res) => {
    const { getImportJob } = await import('../../Content_Access_Services/Services/importStream');
    const job = getImportJob(req.params.jobId as string);
    if (!job) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Import job not found.' } });
    res.json(job);
  });
  r.delete('/import-stream/:jobId', authorize('streaming:manage'), async (req, res) => {
    const { cancelImportJob } = await import('../../Content_Access_Services/Services/importStream');
    res.json({ cancelled: cancelImportJob(req.params.jobId as string) });
  });
  // ?everywhere=true also removes it from the other episodes that share it.
  r.delete('/links/:id', authorize('streaming:manage'), validate({ params: idParams }), async (req, res) => {
    const out = await removeEpisodeLink(req.params.id as string, req.query.everywhere === 'true');
    await audit(req, { action: 'catalog.episode_link_remove', targetType: 'streaming_asset', targetId: out.id, details: { episodes: out.episodes } });
    res.json(out);
  });
  r.post('/anime', validate({ body: animeBody }), async (req, res) => {
    const out = await adminCatalog.createAnime(req.body);
    await audit(req, { action: 'catalog.anime_create', targetType: 'anime', targetId: out.anime._id, details: { title: out.anime.title } });
    res.status(201).json(out);
  });
  r.patch('/anime/:id', validate({ params: idParams, body: animeBody.partial() }), async (req, res) => {
    const { before, after } = await adminCatalog.updateAnime(req.params.id as string, req.body);
    await audit(req, { action: req.body.is_published !== undefined && req.body.is_published !== before.is_published ? (req.body.is_published ? 'catalog.anime_publish' : 'catalog.anime_unpublish') : 'catalog.anime_update', targetType: 'anime', targetId: before._id, details: { fields: Object.keys(req.body) } });
    res.json(after);
  });
  r.post(
      '/anime/:id/seasons',
      validate({ params: idParams, body: z.object({ season_number: z.number().int().min(0).max(1000), title: z.string().trim().max(255).nullable().optional(), start_date: date.nullable().optional(), end_date: date.nullable().optional(), episode_count: z.number().int().min(0).nullable().optional() }) }),
      async (req, res) => {
        const s = await adminCatalog.createSeason(req.params.id as string, req.body);
        await audit(req, { action: 'catalog.season_create', targetType: 'anime_season', targetId: s._id, details: { anime: s.anime_id, number: s.season_number } });
        res.status(201).json(s);
      },
  );
  r.post('/seasons/:id/episodes', validate({ params: idParams, body: episodeBody }), async (req, res) => {
    const e = await adminCatalog.createEpisode(req.params.id as string, req.body);
    await audit(req, { action: 'catalog.episode_create', targetType: 'anime_episode', targetId: e._id, details: { season: e.anime_season_id, number: e.episode_number } });
    res.status(201).json(e);
  });
  r.patch('/episodes/:id', validate({ params: idParams, body: episodeBody.partial() }), async (req, res) => {
    const { after } = await adminCatalog.updateEpisode(req.params.id as string, req.body);
    await audit(req, { action: 'catalog.episode_update', targetType: 'anime_episode', targetId: after._id, details: { fields: Object.keys(req.body) } });
    res.json(after);
  });

  // Integrations: metadata sources and content providers, with honest capabilities.
  r.get('/integrations', async (_req, res) => {
    const [sources, providers, anilist] = await Promise.all([ExternalSource.find().lean(), ContentProvider.find().lean(), aniListHealth()]);
    res.json({
      metadata: [{ key: 'anilist', name: 'AniList', baseUrl: 'https://graphql.anilist.co', capabilities: ANILIST_CAPABILITIES, health: anilist }],
      contentProviders: providers.map((p) => ({ id: p._id, name: p.name, adapter: p.adapter, isActive: p.is_active, capabilities: adapterFor(p.adapter).capabilities(p), health: p.health })),
      sources,
    });
  });
  r.get('/anilist/search', validate({ query: z.object({ q: z.string().trim().min(2).max(100), page: z.coerce.number().int().min(1).max(50).default(1) }) }), async (_req, res) =>
      res.json(await searchAniList(res.locals.query.q, res.locals.query.page)),
  );
  r.get(
      '/anilist/browse',
      validate({ query: z.object({ kind: z.enum(['TRENDING', 'POPULAR', 'UPCOMING', 'SEASONAL']).default('TRENDING'), season: z.enum(SEASONS).optional(), year: z.coerce.number().int().min(1950).max(2100).optional(), page: z.coerce.number().int().min(1).max(50).default(1) }) }),
      async (_req, res) => {
        const q = res.locals.query;
        res.json(await browseAniList(q.kind, { season: q.season, year: q.year, page: q.page }));
      },
  );
  r.post('/anilist/import', rateLimit({ name: 'anilist-import', windowMs: 60_000, max: 30 }), validate({ body: z.object({ anilistId: z.number().int().positive() }) }), async (req, res) => {
    const out = await importFromAniList(req.body.anilistId);
    await audit(req, { action: 'catalog.anilist_import', targetType: 'anime', targetId: out.animeId, details: { anilistId: req.body.anilistId, created: out.created, by: who(req) } });
    res.status(out.created ? 201 : 200).json(out);
  });

  ///--------------------------------------------New Feature { Reset } -----------------------------------------
                // Reset: permanently remove every link/embed added to a series or movie.
  r.post(
      '/anime/:id/reset-links',
      authorize('streaming:manage'),
      validate({ params: idParams }),
      async (req, res) => {
        const { resetTitleLinks } = await import('../../Content_Access_Services/Services/links');
        const out = await resetTitleLinks(req.params.id as string);
        await audit(req, {
          action: 'catalog.anime_reset_links',
          targetType: 'anime',
          targetId: req.params.id as string,
          details: out,
        });
        res.json(out);
      },
  );

  return r;
}



