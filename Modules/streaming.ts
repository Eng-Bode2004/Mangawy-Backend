// Wires the catalogue, media, content access, progress, subscription,
// integrations and audit modules into the API.
import { mkdir } from 'node:fs/promises';
import { Router } from 'express';
import { adminCatalogRouter, catalogRouter } from './Anime_Services/Routes';
import { animeModels } from './Anime_Services/Models';
import { syncAuditIndexes } from './Audit_Services';
import { contentAccessModels } from './Content_Access_Services/Models';
import { adminStreamingRouter, mediaRouter, streamRouter } from './Content_Access_Services/Routes';
import { integrationModels } from './Integrations_Services/Models';
import { mediaModels } from './Media_Services/Models';
import { localStorageProvider, mediaRoot } from './Media_Services/Services/storage';
import { progressModels } from './Progress_Services/Models';
import { progressRouter } from './Progress_Services/Routes';
import { subscriptionModels } from './Subscription_Services';

/** Indexes and the LOCAL storage provider. Run once at start-up. */
export async function initStreaming() {
  const models = [...animeModels, ...mediaModels, ...contentAccessModels, ...progressModels, ...subscriptionModels, ...integrationModels];
  await Promise.all(models.map((m) => (m as unknown as { syncIndexes(): Promise<unknown> }).syncIndexes()));
  await syncAuditIndexes();
  await mkdir(mediaRoot(), { recursive: true });
  await localStorageProvider();
}

export function streamingRouter() {
  const r = Router();
  r.use('/catalog', catalogRouter());
  r.use('/stream', streamRouter());
  r.use('/progress', progressRouter());
  r.use('/admin/catalog', adminCatalogRouter());
  r.use('/admin/streaming', adminStreamingRouter());
  r.use(mediaRouter());
  return r;
}
