// Wires the catalogue, media, content access, progress, subscription,
// integrations and audit modules into the API.
import { aiRouter } from './AI_Services/Routes';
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
import { registerMegaImportJob } from './Media_Services/Services/megaImport';
import { registerMp4ImportJob } from './Media_Services/Services/mp4Import';
import { localStorageProvider, prepareMediaRoot } from './Media_Services/Services/storage';
import { progressModels } from './Progress_Services/Models';
import { progressRouter } from './Progress_Services/Routes';
import { communityModels } from './Community_Services/Models';
import { arenaModels } from './Arena_Services/Models';
import { arenaRouter } from './Arena_Services/Routes';
import { backfillArena } from './Arena_Services/Services/xp';
import { appModels } from './App_Services/Models';
import { mangaModels } from './Manga_Services/Models';
import { creatorModels } from './Creator_Services/Models';
import { startCreatorClock } from './Creator_Services/Services/publishing';
import { shopModels } from './Shop_Services/Models';
import { subscriptionModels } from './Subscription_Services';

/**
 * Indexes, the LOCAL storage provider and job handlers. Run at start-up.
 *
 * None of these steps stops the API: a failed index build or an unwritable
 * media folder breaks one feature, not sign-in or the catalogue, so each
 * failure is logged as a `[start] WARNING` and returned instead of thrown.
 * Returns one line per failed step (empty when everything worked).
 */
export async function initStreaming(): Promise<string[]> {
  const warnings: string[] = [];
  const warn = (step: string, e: unknown) => {
    const line = `${step}: ${(e as Error)?.message ?? String(e)}`;
    warnings.push(line);
    console.warn(`[start] WARNING ${line}`);
  };
  const attempt = async (step: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      warn(step, e);
    }
  };

  // Job handlers are in-memory only and cannot fail.
  registerCatalogJobs();
  registerUploadJobs();
  registerMegaImportJob();
  registerMp4ImportJob();

  const models = [...animeModels, ...mediaModels, ...contentAccessModels, ...progressModels, ...subscriptionModels, ...integrationModels, ...shopModels, ...communityModels, ...arenaModels, ...mangaModels, ...appModels, ...creatorModels, BackgroundJob] as unknown as { modelName: string; syncIndexes(): Promise<unknown> }[];
  const results = await Promise.allSettled(models.map((m) => m.syncIndexes()));
  results.forEach((r, i) => r.status === 'rejected' && warn(`indexes of ${models[i]!.modelName}`, r.reason));
  await attempt('audit indexes', syncAuditIndexes);
  await attempt('title keys', async () => {
    const keyed = await backfillTitleKeys();
    if (keyed) console.info(`[catalog] title keys added to ${keyed} titles`);
  });
  await attempt('arena', backfillArena);
  await attempt('media folder', async () => {
    const fellBack = await prepareMediaRoot();
    if (fellBack) warn('media folder', new Error(fellBack));
  });
  await attempt('local storage provider', localStorageProvider);
  await attempt('uploads provider', uploadsProvider);
  return warnings;
}

let started = false;
/** Job worker and recurring catalogue sync (JOB_WORKER=0 / SYNC_SCHEDULE=0 turn them off). */
export function startBackgroundJobs(opts: { schedule?: boolean } = {}) {
  if (started || !env.jobs.workerEnabled) return;
  started = true;
  startJobWorker({ concurrency: env.jobs.concurrency });
  startCreatorClock();
  if (opts.schedule ?? env.jobs.scheduleEnabled) {
    scheduleCatalogJobs();
    scheduleUploadJobs();
    startScheduler();
  }
}

export function streamingRouter() {
  const r = Router();
  r.use('/catalog', catalogRouter());
  r.use('/ai', aiRouter());
  r.use('/stream', streamRouter());
  r.use('/progress', progressRouter());
  r.use('/arena', arenaRouter());
  r.use('/admin/catalog', adminCatalogRouter());
  r.use('/admin/streaming', adminStreamingRouter());
  r.use('/admin/import', adminImportRouter());
  r.use(mediaRouter());
  return r;
}
