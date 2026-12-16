// Wires the catalogue, media, content access, progress, subscription,
// integrations and audit modules into the API.
import { mkdir } from 'node:fs/promises';
import { Router } from 'express';
import { env } from '../config/env';
import { BackgroundJob, startJobWorker, startScheduler } from '../infrastructure/queue/jobs';
import { registerCatalogJobs, scheduleCatalogJobs } from './Integrations_Services/Services/catalogSync';
import { adminImportRouter } from './Media_Services/Routes/uploads';
import { registerUploadJobs, scheduleUploadJobs, uploadsProvider } from './Media_Services/Services/uploads/service';
import { adminCatalogRouter, catalogRouter } from './Anime_Services/Routes';
import { animeModels, backfillTitleKeys } from './Anime_Services/Models';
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
  const models = [...animeModels, ...mediaModels, ...contentAccessModels, ...progressModels, ...subscriptionModels, ...integrationModels, BackgroundJob];
  await Promise.all(models.map((m) => (m as unknown as { syncIndexes(): Promise<unknown> }).syncIndexes()));
  await syncAuditIndexes();
  const keyed = await backfillTitleKeys();
  if (keyed) console.info(`[catalog] title keys added to ${keyed} titles`);
  await mkdir(mediaRoot(), { recursive: true });
  await localStorageProvider();
  await uploadsProvider();
  registerCatalogJobs();
  registerUploadJobs();
}

let started = false;
/** Job worker and recurring catalogue sync (JOB_WORKER=0 / SYNC_SCHEDULE=0 turn them off). */
export function startBackgroundJobs(opts: { schedule?: boolean } = {}) {
  if (started || !env.jobs.workerEnabled) return;
  started = true;
  startJobWorker({ concurrency: env.jobs.concurrency });
  if (opts.schedule ?? env.jobs.scheduleEnabled) {
    scheduleCatalogJobs();
    scheduleUploadJobs();
    startScheduler();
  }
}

export function streamingRouter() {
  const r = Router();
  r.use('/catalog', catalogRouter());
  r.use('/stream', streamRouter());
  r.use('/progress', progressRouter());
  r.use('/admin/catalog', adminCatalogRouter());
  r.use('/admin/streaming', adminStreamingRouter());
  r.use('/admin/import', adminImportRouter());
  r.use(mediaRouter());
  return r;
}
