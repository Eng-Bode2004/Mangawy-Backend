// Import a video from a direct stream URL (.m3u8 / .mpd / .mp4) or an S3 key
// you already own, package it into HLS/DASH/MP4 via ingestEpisodeVideo, and
// publish the episode. Runs as an in-memory background job.
import { spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../../common/errors';
import { AnimeEpisode } from '../../Anime_Services/Models';
import { ContentProvider } from '../Models';
import { ingestEpisodeVideo } from '../../Media_Services/Services/ingest';
import { localPath, mediaRoot } from '../../Media_Services/Services/storage';
import { clearStreamingCaches, invalidateCatalogCache } from './engine';
import { makePlayable } from './links';

export interface ImportJob {
    id: string;
    episodeId: string;
    url: string | null;
    s3Key: string | null;
    languageCode: string;
    status: 'QUEUED' | 'DOWNLOADING' | 'INGESTING' | 'DONE' | 'FAILED';
    progress: number;
    message: string | null;
    error: string | null;
    result: { assetIds: string[]; protocols: string[]; mediaAssetId: string | null } | null;
    startedAt: Date;
    finishedAt: Date | null;
}

const jobs = new Map<string, ImportJob>();
export const getImportJob = (id: string) => jobs.get(id) ?? null;

export function cancelImportJob(id: string): boolean {
    const job = jobs.get(id);
    if (!job || job.status === 'DONE' || job.status === 'FAILED') return false;
    job.status = 'FAILED';
    job.error = 'Cancelled by admin';
    job.finishedAt = new Date();
    return true;
}

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

function run(cmd: string, args: string[], timeoutMs = 30 * 60_000): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => (stdout += d.toString()));
        proc.stderr.on('data', (d) => (stderr += d.toString()));
        const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeoutMs);
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code: code ?? -1 }); });
    });
}

async function ensureFfmpeg(): Promise<void> {
    try {
        await run(FFMPEG, ['-version'], 5000);
        return;
    } catch { /* not installed */ }
    const platform = process.platform;
    try {
        if (platform === 'linux') {
            await run('apt-get', ['update'], 60_000);
            await run('apt-get', ['install', '-y', 'ffmpeg'], 180_000);
        } else if (platform === 'darwin') {
            await run('brew', ['install', 'ffmpeg'], 300_000);
        } else if (platform === 'win32') {
            await run('winget', ['install', 'Gyan.FFmpeg', '--accept-source-agreements', '--accept-package-agreements'], 300_000);
        }
    } catch {
        throw new AppError('VALIDATION_FAILED', 'ffmpeg is not installed and auto-install failed. Install ffmpeg manually and set FFMPEG_PATH.');
    }
    try {
        await run(FFMPEG, ['-version'], 5000);
    } catch {
        throw new AppError('VALIDATION_FAILED', 'ffmpeg still not available after install. Check PATH / FFMPEG_PATH.');
    }
}

async function ensureStorageProvider() {
    const existing = await ContentProvider.findOne({ adapter: 'MANGAWY_STORAGE' }).lean();
    if (existing) return existing;
    const created = await ContentProvider.create({
        name: 'Mangawy storage',
        provider_type: 'INTERNAL',
        adapter: 'MANGAWY_STORAGE',
        is_active: true,
        configuration: { protocols: ['HLS', 'DASH', 'MP4'] },
        priority: 50,
    });
    return created.toObject();
}

export interface ImportStreamInput {
    episodeId: string;
    url?: string;
    s3Key?: string;
    languageCode: string;
    headers?: Record<string, string>;
    protocols?: ('HLS' | 'DASH' | 'MP4')[];
}

export async function importStreamFromUrl(input: ImportStreamInput): Promise<ImportJob> {
    const episode = await AnimeEpisode.findById(input.episodeId).lean();
    if (!episode) throw new AppError('NOT_FOUND', 'Episode not found.');

    const job: ImportJob = {
        id: crypto.randomUUID(),
        episodeId: input.episodeId,
        url: input.url ?? null,
        s3Key: input.s3Key ?? null,
        languageCode: input.languageCode,
        status: 'QUEUED',
        progress: 0,
        message: 'Queued',
        error: null,
        result: null,
        startedAt: new Date(),
        finishedAt: null,
    };
    jobs.set(job.id, job);

    void runImport(job, input).catch((e) => {
        job.status = 'FAILED';
        job.error = (e as Error).message;
        job.finishedAt = new Date();
    });

    return job;
}

async function runImport(job: ImportJob, input: ImportStreamInput): Promise<void> {
    const tmpDir = path.join(mediaRoot(), 'tmp', 'imports', job.id);
    let sourceFile: string | null = null;

    try {
        await ensureFfmpeg();
        const provider = await ensureStorageProvider();
        await mkdir(tmpDir, { recursive: true });
        sourceFile = path.join(tmpDir, 'source.mp4');

        if (input.s3Key) {
            // Pull the file from our own bucket (signed URL), then ingest.
            job.status = 'DOWNLOADING';
            job.message = 'Copying from S3…';
            job.progress = 20;
            const { s3Client, bucketKey } = await import('../../Media_Services/Services/storage');
            const s3 = s3Client();
            const bytes = await s3.file(bucketKey(input.s3Key)).arrayBuffer();
            await Bun.write(sourceFile, bytes);
        } else if (input.url) {
            if (!/\.(m3u8|mpd|mp4)(\?|$)/i.test(input.url)) {
                throw new AppError('VALIDATION_FAILED', 'Paste a direct .m3u8 / .mpd / .mp4 URL, or an S3 key.');
            }
            job.status = 'DOWNLOADING';
            job.message = 'Downloading video…';
            job.progress = 20;
            const headerArgs: string[] = [];
            for (const [k, v] of Object.entries(input.headers ?? {})) {
                headerArgs.push('-headers', `${k}: ${v}\r\n`);
            }
            const dl = await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', ...headerArgs, '-i', input.url, '-c', 'copy', '-movflags', '+faststart', sourceFile]);
            if (dl.code !== 0) throw new AppError('VALIDATION_FAILED', `ffmpeg download failed: ${dl.stderr.slice(-500)}`);
        } else {
            throw new AppError('VALIDATION_FAILED', 'Provide either a url or an s3Key.');
        }

        const st = await stat(sourceFile);
        if (st.size < 1024) throw new AppError('VALIDATION_FAILED', 'Downloaded file is empty or too small.');
        job.progress = 50;
        job.message = `Downloaded ${(st.size / 1024 / 1024).toFixed(1)} MB`;

        job.status = 'INGESTING';
        job.message = 'Packaging and uploading to storage…';
        job.progress = 60;
        const assets = await ingestEpisodeVideo({
            episodeId: input.episodeId,
            providerId: provider._id,
            sourceFile,
            protocols: input.protocols ?? ['HLS', 'MP4'],
            audioLanguages: [input.languageCode],
        });
        job.progress = 90;

        await makePlayable(provider._id, input.episodeId, new Date(Date.now() + 10 * 365 * 86400_000));

        job.status = 'DONE';
        job.progress = 100;
        job.message = 'Ready to watch';
        job.result = {
            assetIds: assets.map((a) => a._id),
            protocols: assets.map((a) => a.protocol),
            mediaAssetId: assets[0]?.media_asset_id ?? null,
        };
        job.finishedAt = new Date();
        clearStreamingCaches();
        invalidateCatalogCache();
    } catch (e) {
        job.status = 'FAILED';
        job.error = (e as Error).message;
        job.finishedAt = new Date();
        throw e;
    } finally {
        if (sourceFile) await rm(sourceFile, { force: true }).catch(() => undefined);
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
}