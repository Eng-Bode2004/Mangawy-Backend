import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { AppError } from './common/errors';
import { errorHandler, notFoundHandler } from './common/http';
import { identityRouter, type IdentityDeps } from './Modules/Identity_Services';
import { streamingRouter } from './Modules/streaming';

export interface AppOptions {
  /** While this returns false, every route except /health answers 503 STARTING. */
  isReady?: () => boolean;
}

/** Builds the HTTP app (no listening, no database), so tests can use it too. */
export function createApp(deps: IdentityDeps, opts: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxy);
  app.use(helmet());
  // API calls: only the listed web origins. Signed playback files and public
  // media: any origin (the signed URL is the credential; no cookies are used),
  // so players on the website, app webviews and partner embeds can load them.
  const apiCors = cors({ origin: env.corsOrigins, credentials: false, maxAge: 600 });
  const mediaCors = cors({ origin: '*', methods: ['GET', 'HEAD', 'OPTIONS'], exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'], maxAge: 86400 });
  app.use((req, res, next) => (/^\/api\/v1\/(playback|media\/public)\//.test(req.path) ? mediaCors(req, res, next) : apiCors(req, res, next)));

  // /health answers as soon as the port is open, so the platform's health check
  // passes while start-up (index builds against the database) is still running.
  const isReady = opts.isReady ?? (() => true);
  app.get('/health', (_req, res) => res.json({ ok: true, ready: isReady() }));
  app.use((_req, res, next) => {
    if (isReady()) return next();
    res.set('Retry-After', '5');
    next(new AppError('STARTING', 'The server is starting. Try again in a few seconds.'));
  });

  app.use(express.json({ limit: '100kb' }));
  app.use('/api/v1', streamingRouter());
  app.use('/api/v1', identityRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
