// The Home page as admins arranged it: which parts show, in what order, and
// which titles lead each of them. The titles placed in "series" and "movies"
// also lead the Series and Movies lists (see searchAnime).
import { AppError } from '../../../common/errors';
import { TtlCache } from '../../../common/resilience';
import { Anime, type IAnime } from '../Models';
import { HOME_LAYOUT_ID, HOME_SECTIONS, HomeLayout, TITLE_SECTIONS, type HomeSectionKey, type IHomeSection, type TitleSectionKey } from '../Models/home';
import { animeIdsWithVideo, cards, kindFilter, kindOf, SORTS } from './catalog';

const ROW = 14;
const BANNER = 5;
/** Titles a section's usual order shows in the admin, below the placed ones. */
const ADMIN_ROW = 30;
export const MAX_PLACED = 100;
export const MAX_BANNER = 10;

const isTitles = (key: HomeSectionKey): key is TitleSectionKey => (TITLE_SECTIONS as readonly string[]).includes(key);
const KIND: Partial<Record<HomeSectionKey, 'series' | 'movie'>> = { series: 'series', top: 'series', movies: 'movie' };

type Card = Awaited<ReturnType<typeof cards>>[number];

/** The saved layout with every part in it, the banner first. */
async function layout(): Promise<{ version: number; updatedAt: Date | null; sections: IHomeSection[] }> {
  const saved = await HomeLayout.findById(HOME_LAYOUT_ID).lean();
  const known = saved?.sections ?? [];
  const sections = [...known.map((s) => ({ key: s.key, visible: s.visible, anime_ids: s.anime_ids ?? [] })), ...HOME_SECTIONS.filter((k) => !known.some((s) => s.key === k)).map((key) => ({ key, visible: true, anime_ids: [] }))];
  sections.sort((a, b) => Number(b.key === 'spotlight') - Number(a.key === 'spotlight'));
  return { version: saved?.version ?? 0, updatedAt: saved?.updated_at ?? null, sections };
}

/** Which published titles a part can show. */
async function filterOf(key: TitleSectionKey): Promise<Record<string, unknown>> {
  const kind = KIND[key];
  return { is_published: true, ...(kind ? kindFilter(kind) : {}), ...(key === 'ready' ? { _id: { $in: await animeIdsWithVideo() } } : {}) };
}
const usual = (key: TitleSectionKey, filter: Record<string, unknown>, skipIds: string[], limit: number): Promise<IAnime[]> =>
  Anime.find(skipIds.length ? { $and: [filter, { _id: { $nin: skipIds } }] } : filter)
    .sort(key === 'top' ? SORTS.score : SORTS.popular)
    .limit(limit)
    .lean<IAnime[]>();
/** The banner's own choice: what can be watched now, or the most popular titles until there is something. */
async function usualBanner(limit: number): Promise<IAnime[]> {
  const ready = await usual('spotlight', await filterOf('ready'), [], limit);
  return ready.length ? ready : usual('spotlight', await filterOf('spotlight'), [], limit);
}

async function titlesOf(s: IHomeSection & { key: TitleSectionKey }): Promise<IAnime[]> {
  const filter = await filterOf(s.key);
  const found = s.anime_ids.length ? await Anime.find({ $and: [filter, { _id: { $in: s.anime_ids } }] }).lean<IAnime[]>() : [];
  const placed = s.anime_ids.map((id) => found.find((a) => a._id === id)).filter((a): a is IAnime => !!a);
  if (s.key === 'spotlight') return placed.length ? placed.slice(0, MAX_BANNER) : usualBanner(BANNER);
  const lead = placed.slice(0, ROW);
  return lead.length < ROW ? [...lead, ...(await usual(s.key, filter, lead.map((a) => a._id), ROW - lead.length))] : lead;
}

const homeCache = new TtlCache<{ sections: { key: HomeSectionKey; items?: Card[] }[] }>(50);

export const clearHomeCache = () => homeCache.clear();

/** The visible parts in order; the ones that list titles come with them. */
export async function homePage(lang: string, apiBase: string) {
  return homeCache.wrap(`${lang}|${apiBase}`, 30_000, async () => {
    const visible = (await layout()).sections.filter((s) => s.visible);
    const rows = await Promise.all(visible.map((s) => (isTitles(s.key) ? titlesOf({ ...s, key: s.key }) : null)));
    const all = [...new Map(rows.flatMap((r) => r ?? []).map((a) => [a._id, a])).values()];
    const card = new Map((await cards(all, lang, apiBase)).map((c) => [c.id, c]));
    return { sections: visible.map((s, i) => ({ key: s.key, ...(rows[i] ? { items: rows[i].map((a) => card.get(a._id)!) } : {}) })) };
  });
}

/** Every part with its placed titles and the usual order that follows them, for the admin. */
export async function adminHome(lang: string, apiBase: string) {
  const { version, updatedAt, sections } = await layout();
  const parts = await Promise.all(
    sections.map(async (s) => {
      if (!isTitles(s.key)) return { key: s.key, visible: s.visible, placed: [] as IAnime[], usual: [] as IAnime[] };
      const found = await Anime.find({ _id: { $in: s.anime_ids } }).lean<IAnime[]>();
      const placed = s.anime_ids.map((id) => found.find((a) => a._id === id)).filter((a): a is IAnime => !!a);
      return { key: s.key, visible: s.visible, placed, usual: s.key === 'spotlight' ? await usualBanner(BANNER) : await usual(s.key, await filterOf(s.key), placed.map((a) => a._id), ADMIN_ROW) };
    }),
  );
  const all = [...new Map(parts.flatMap((p) => [...p.placed, ...p.usual]).map((a) => [a._id, a])).values()];
  const published = new Map(all.map((a) => [a._id, a.is_published]));
  const card = new Map((await cards(all, lang, apiBase)).map((c) => [c.id, { ...c, isPublished: published.get(c.id)! }]));
  return {
    version,
    updatedAt,
    sections: parts.map((p) => ({ key: p.key, visible: p.visible, arrangeable: isTitles(p.key), placed: p.placed.map((a) => card.get(a._id)!), usual: p.usual.map((a) => card.get(a._id)!) })),
  };
}

export async function saveHome(input: { version: number; sections: { key: HomeSectionKey; visible: boolean; ids: string[] }[] }, adminId: string) {
  const ids = [...new Set(input.sections.flatMap((s) => s.ids))];
  const format = new Map((await Anime.find({ _id: { $in: ids } }, { format: 1, title: 1 }).lean()).map((a) => [a._id, a]));
  const sections = input.sections.map((s) => {
    // A title deleted in the meantime is left out.
    const anime_ids = isTitles(s.key) ? [...new Set(s.ids)].filter((id) => format.has(id)) : [];
    const wrong = anime_ids.map((id) => format.get(id)!).find((a) => KIND[s.key] && kindOf(a.format) !== KIND[s.key]);
    if (wrong) throw new AppError('VALIDATION_FAILED', `"${wrong.title}" is not a ${KIND[s.key]}, so it cannot go in this list.`, { field: 'sections' });
    return { key: s.key, visible: s.visible, anime_ids };
  });
  const changed = () => new AppError('CONFLICT', 'Someone else changed the Home page meanwhile. Reload it and make your change again.');
  if (input.version === 0) {
    await HomeLayout.create({ _id: HOME_LAYOUT_ID, sections, version: 1, updated_by: adminId }).catch((e) => {
      throw (e as { code?: number }).code === 11000 ? changed() : e;
    });
  } else if (!(await HomeLayout.findOneAndUpdate({ _id: HOME_LAYOUT_ID, version: input.version }, { $set: { sections, updated_by: adminId }, $inc: { version: 1 } }))) throw changed();
  homeCache.clear();
  return sections;
}
