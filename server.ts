import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { AppError } from './common/errors';
import { errorHandler, notFoundHandler } from './common/http';
import { communityRouter } from './Modules/Community_Services/Routes';
import { identityRouter, type IdentityDeps } from './Modules/Identity_Services';
import { appRouter } from './Modules/App_Services/Routes';
import { creatorRouter } from './Modules/Creator_Services/Routes';
import { mangaRouter } from './Modules/Manga_Services/Routes';
import { shopRouter } from './Modules/Shop_Services/Routes';
import { streamingRouter } from './Modules/streaming';

/** Where start-up is. `failed` keeps retrying; `step` and `error` say what failed. */
export interface StartupStatus {
  state: 'starting' | 'ready' | 'failed';
  step?: string;
  error?: string;
  /** Steps that failed without stopping the API (an index build, the media folder). */
  warnings?: string[];
}

export interface AppOptions {
  /** Until it says `ready`, every route except /health answers 503 STARTING. */
  status?: () => StartupStatus;
}

/** Builds the HTTP app (no listening, no database), so tests can use it too. */
export function createApp(deps: IdentityDeps, opts: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxy);
  app.use(helmet());

  // ── Kawaii Embed Proxy framing exception ──────────────────────────────
  // The /stream/proxy/embed route serves partner HTML pages that must be
  // loadable inside an iframe on Mangawy's website. Helmet adds
  // X-Frame-Options: SAMEORIGIN (and possibly CSP frame-ancestors 'self')
  // to every response; that would make the browser refuse to frame the
  // proxy URL. We strip those headers ONLY for this route and keep every
  // other helmet protection intact for everything else.
  //
  // This middleware runs after helmet (so it can remove the header helmet
  // added) and before the routers (so the route handler's headers are not
  // overwritten). It is a no-op for every other path.
  app.use((req, res, next) => {
    if (req.path === '/api/v1/stream/proxy/embed' || req.path.startsWith('/api/v1/stream/proxy/embed?')) {
      // Remove the headers helmet set (they are read at response time, so
      // overriding them here is enough).
      res.removeHeader('X-Frame-Options');
      // Rewrite CSP frame-ancestors to allow framing from anywhere (the
      // proxy content is partner HTML; it is not Mangawy's own page).
      const csp = res.getHeader('Content-Security-Policy');
      if (csp) {
        res.setHeader(
            'Content-Security-Policy',
            String(csp).replace(/frame-ancestors[^;]*/g, 'frame-ancestors *'),
        );
      }
      // Also remove any other framing-related header helmet may add.
      res.removeHeader('X-Frame-Options');
    }
    next();
  });
  // ──────────────────────────────────────────────────────────────────────

  // API calls: only the listed web origins. Signed playback files and public
  // media: any origin (the signed URL is the credential; no cookies are used),
  // so players on the website, app webviews and partner embeds can load them.
  const apiCors = cors({ origin: env.corsOrigins, credentials: false, maxAge: 600 });
  const mediaCors = cors({ origin: '*', methods: ['GET', 'HEAD', 'OPTIONS'], exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'], maxAge: 86400 });
  app.use((req, res, next) => (/^\/api\/v1\/(playback|media\/public)\//.test(req.path) ? mediaCors(req, res, next) : apiCors(req, res, next)));

  // /health answers as soon as the port is open: 200 while starting and when
  // ready, 503 with the failed step while start-up fails (it keeps retrying).
  // The platform's health check, and its log, then show why a deploy failed.
  const status = opts.status ?? ((): StartupStatus => ({ state: 'ready' }));
  app.get('/health', (_req, res) => {
    const s = status();
    if (s.state === 'failed') {
      res.set('Retry-After', '15');
      res.status(503).json({ ok: false, ready: false, state: s.state, step: s.step, error: s.error });
      return;
    }
    res.json({ ok: true, ready: s.state === 'ready', state: s.state, warnings: s.warnings?.length ?? 0 });
  });
  app.use((_req, res, next) => {
    if (status().state === 'ready') return next();
    res.set('Retry-After', '5');
    next(new AppError('STARTING', 'The server is starting. Try again in a few seconds.'));
  });

  app.use(express.json({ limit: '100kb' }));
  app.use('/api/v1', shopRouter({ mailer: deps.mailer }));
  app.use('/api/v1', communityRouter());
  app.use('/api/v1', mangaRouter());
  app.use('/api/v1', appRouter());
  app.use('/api/v1', creatorRouter({ mailer: deps.mailer }));
  app.use('/api/v1', streamingRouter());
  app.use('/api/v1', identityRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}