import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './common/http';
import { identityRouter, type IdentityDeps } from './Modules/Identity_Services';

/** Builds the HTTP app (no listening, no database), so tests can use it too. */
export function createApp(deps: IdentityDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxy);
  app.use(helmet());
  app.use(cors({ origin: env.corsOrigins, credentials: false, maxAge: 600 }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use('/api/v1', identityRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
