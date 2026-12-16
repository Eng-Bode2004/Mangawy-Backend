import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './common/http';
import { identityRouter, type IdentityDeps } from './Modules/Identity_Services';
import { streamingRouter } from './Modules/streaming';

/** Builds the HTTP app (no listening, no database), so tests can use it too. */
export function createApp(deps: IdentityDeps) {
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
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use('/api/v1', streamingRouter());
  app.use('/api/v1', identityRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
