// The admin's decisions on creators' titles and episodes.
import { AppError, notFound } from '../../../common/errors';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { Anime } from '../../Anime_Services/Models';
import { episodeVideoStates } from '../../Media_Services/Services/uploads/service';
import { Creator, CreatorEpisode, CreatorTitle } from '../Models';
import { mailCreator } from './profile';
import { syncTitle } from './publishing';

export type TitleAction = 'approve' | 'reject' | 'remove' | 'restore';

/**
 * approve / reject: what is waiting (all of it, or only `episodeIds`).
 * remove: takes a title off Mangawy; restore: gives it back.
 */
export async function reviewTitle(adminId: string, animeId: string, action: TitleAction, input: { reason: string | null; episodeIds?: string[] }, mailer: Mailer) {
  const t = await CreatorTitle.findOne({ anime_id: animeId }).lean();
  const [creator, anime] = t ? await Promise.all([Creator.findById(t.creator_id).lean(), Anime.findById(animeId, { title: 1 }).lean()]) : [];
  if (!t || !creator || !anime) throw notFound('Title');
  const reviewed = { reviewed_at: new Date(), reviewed_by: adminId };

  if (action === 'remove') {
    if (t.status === 'removed') throw new AppError('CONFLICT', 'This title is already removed.');
    await CreatorTitle.updateOne({ _id: t._id }, { status: 'removed', reason: input.reason, ...reviewed });
  } else if (action === 'restore') {
    if (t.status !== 'removed') throw new AppError('CONFLICT', 'This title is not removed.');
    const had = await CreatorEpisode.exists({ anime_id: animeId, status: 'approved' });
    await CreatorTitle.updateOne({ _id: t._id }, { status: had ? 'approved' : 'draft', reason: null, ...reviewed });
  } else {
    if (t.status === 'removed') throw new AppError('CONFLICT', 'Restore the title first.');
    const waiting = await CreatorEpisode.find({ anime_id: animeId, status: 'review', ...(input.episodeIds ? { episode_id: { $in: input.episodeIds } } : {}) }).lean();
    if (!waiting.length) throw new AppError('CONFLICT', 'Nothing is waiting for a review here. Refresh the page.');
    let ids = waiting.map((e) => e.episode_id);
    if (action === 'approve') {
      // Only what could be watched before saying yes.
      const ready = new Set((await episodeVideoStates(animeId)).episodes.filter((e) => e.state === 'READY').map((e) => e.id));
      ids = ids.filter((id) => ready.has(id));
      if (!ids.length) throw new AppError('CONFLICT', 'The video is still being prepared. Approve it when it is ready.', { details: { reason: 'PROCESSING' } });
    }
    const to = action === 'approve' ? 'approved' : 'rejected';
    await CreatorEpisode.updateMany({ episode_id: { $in: ids } }, { status: to, reason: input.reason });
    // Saying no to a new episode does not touch a title that is already out.
    const more = action === 'reject' && (await CreatorEpisode.exists({ anime_id: animeId, status: 'review' }));
    if (t.status !== 'approved' && !more) await CreatorTitle.updateOne({ _id: t._id }, { status: to, reason: input.reason, ...reviewed });
    else if (action === 'approve') await CreatorTitle.updateOne({ _id: t._id }, reviewed);
  }
  await syncTitle(animeId);
  const mail = { approve: 'TITLE_APPROVED', reject: 'TITLE_REJECTED', remove: 'TITLE_REMOVED', restore: 'TITLE_APPROVED' } as const;
  await mailCreator(creator, mail[action], mailer, anime.title, input.reason ?? undefined);
  return { title: anime.title, creatorId: creator._id };
}
