// Matches an uploaded file to its episode from the file name and the folders
// it was dropped in. Handles the usual naming schemes:
//   [Group] Title - 05 (1080p) [ABCD1234].mkv     fansub style
//   Title.S02E05.1080p.WEB.x264.mkv                scene style
//   Title/Season 2/Episode 05.mp4                  folders
//   Title 2nd Season - 05v2.mkv, Title OVA 2.mkv, Title (2011) - 148.mkv
// AniList lists each season, OVA and movie as its own title, so "Season 2"
// is looked up as "<title> season 2" / "<title> 2nd season" first.
//
// AUTO: one clear candidate and the episode exists -> processed straight away.
// SUGGESTED: a likely match an admin confirms. UNMATCHED: nothing usable.
import { normalizeTitle, titleSimilarity } from '../../../../common/titles';
import { Anime, AnimeEpisode, AnimeSeason, type IAnime } from '../../../Anime_Services/Models';
import type { UploadMatch, UploadMatchCandidate } from '../../Models';

export const VIDEO_EXTENSIONS = ['mkv', 'mp4', 'm4v', 'mov', 'webm', 'avi', 'ts', 'm2ts', 'mts', 'wmv', 'flv', 'mpg', 'mpeg', 'ogv'];
export const SUBTITLE_EXTENSIONS = ['srt', 'vtt', 'ass', 'ssa'];

export interface ParsedName {
  title: string | null;
  season: number | null;
  episode: number | null;
  special: string | null;
  year: number | null;
  resolution: string | null;
  group: string | null;
  version: number | null;
}

const NOISE =
  /\b(?:480p|576p|720p|1080p|1440p|2160p|4k|uhd|hd|fhd|sd|x264|x265|h264|h265|h\.264|h\.265|hevc|avc|av1|10bit|10-bit|8bit|hdr|hdr10|dv|aac|aac2\.0|ac3|eac3|e-ac-3|flac|opus|dts|ddp?5\.1|dual audio|multi(?:-?subs?)?|subbed|dubbed|web(?:-?dl|rip)?|bluray|blu-ray|bdrip|bd|dvdrip|dvd|hdtv|tvrip|remux|proper|repack|uncensored|cr|amzn|nf|dsnp|hidive)\b/gi;

const ORDINAL = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const ROMAN = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];

function stripExtension(name: string) {
  const i = name.lastIndexOf('.');
  return i > 0 && name.length - i <= 6 ? name.slice(0, i) : name;
}

/** Reads title, season, episode and hints from a file name (no folders). */
export function parseFileName(fileName: string): ParsedName {
  let s = stripExtension(fileName);
  const out: ParsedName = { title: null, season: null, episode: null, special: null, year: null, resolution: null, group: null, version: null };
  const res = s.match(/\b(480|576|720|1080|1440|2160)p\b/i) ?? s.match(/\b(\d{3,4})x(\d{3,4})\b/);
  if (res) out.resolution = res[2] ? `${res[2]}p` : `${res[1]}p`;
  const group = s.match(/^\s*[[(]([^\])]{1,40})[\])]/);
  if (group) {
    out.group = group[1]!.trim();
    s = s.slice(group[0].length);
  }
  // Bracketed tags anywhere ([1080p], (ABCD1234), [Dual Audio]); keep (2011)-style years.
  let bracketEpisode: number | null = null;
  s = s.replace(/[[(]([^\])]*)[\])]/g, (_, inner: string) => {
    const y = inner.match(/^\s*((?:19|20)\d{2})\s*$/);
    if (y) out.year = Number(y[1]);
    else {
      const e = inner.match(/^\s*(?:E|Ep|#)?\s*(\d{1,4})(?:v\d)?\s*$/i);
      if (e) bracketEpisode ??= Number(e[1]);
    }
    return ' ';
  });
  // Dots/underscores as separators (scene names), but keep "Vol.2"-like decimals harmless.
  if (!/\s/.test(s.trim()) || /[._]/.test(s)) s = s.replace(/[._]+/g, ' ');
  s = s.replace(/\b\d{3,4}x\d{3,4}\b/g, ' ').replace(NOISE, ' ').replace(/\s+/g, ' ').trim();

  const take = (re: RegExp, fn: (m: RegExpMatchArray) => void): boolean => {
    const m = s.match(re);
    if (!m) return false;
    fn(m);
    s = (s.slice(0, m.index) + ' ' + s.slice(m.index! + m[0].length)).trim();
    return true;
  };
  const ep = (v: string) => Number(v);

  // S02E05 / S2 E05 / 2x05. Scene names put only tags after it, so the title is what comes before.
  const se = s.match(/\bS(\d{1,2})\s?E(\d{1,4})(?:v(\d))?\b/i) ?? s.match(/\b(\d{1,2})x(\d{2,4})\b/);
  if (se) {
    out.season = Number(se[1]);
    out.episode = ep(se[2]!);
    out.version = se[3] ? Number(se[3]) : null;
    const before = s.slice(0, se.index).trim();
    s = before || s.slice(se.index! + se[0].length).trim();
  }
  // Season markers inside the title: "Season 2", "2nd Season", "S2"
  take(/\b(?:Season|Saison|Temporada)\s*(\d{1,2})\b/i, (m) => (out.season ??= Number(m[1]))) ||
    take(/\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i, (m) => (out.season ??= Number(m[1]))) ||
    take(/\bS(\d{1,2})\b(?!\s?E)/i, (m) => (out.season ??= Number(m[1])));
  // Specials: OVA 2, OAD, ONA, Special 3, SP2, Movie, Film
  take(/\b(OVA|OAD|ONA|Specials?|SP|Movie|Film|Gekijouban)\b\s*(\d{1,3})?/i, (m) => {
    const k = m[1]!.toUpperCase();
    out.special = k.startsWith('SP') ? 'SPECIAL' : k === 'FILM' || k === 'GEKIJOUBAN' ? 'MOVIE' : k === 'OAD' ? 'OVA' : k;
    if (m[2]) out.episode ??= Number(m[2]);
  });
  // Episode: "Episode 5", "Ep05", "E05", "#05", "第5話"
  if (out.episode == null)
    take(/(?:\b(?:Episode|Episodio|Épisode|Ep|E)\.?\s*|#|第)(\d{1,4})(?:v(\d))?(?:話|集)?\b/i, (m) => ((out.episode = ep(m[1]!)), (out.version = m[2] ? Number(m[2]) : out.version)));
  // Fansub style "Title - 05v2" (also "Title - 05 - Episode Name")
  if (out.episode == null) {
    const m = s.match(/\s[-–]\s(\d{1,4})(?:v(\d))?(?=\s|$|\s[-–])/);
    if (m) {
      out.episode = ep(m[1]!);
      out.version = m[2] ? Number(m[2]) : out.version;
      s = s.slice(0, m.index).trim();
    }
  }
  // Year written without brackets right after the title: "Title 2011 - 148" handled above; plain "Title 2011"
  if (out.year == null) take(/\b((?:19|20)\d{2})\b(?=.*\d|$)/, (m) => (out.year = Number(m[1])));
  if (out.episode == null && bracketEpisode != null) out.episode = bracketEpisode;
  // Trailing bare number: "Title 05"
  if (out.episode == null) take(/(?:^|\s)(\d{1,4})(?:v(\d))?\s*$/, (m) => ((out.episode = ep(m[1]!)), (out.version = m[2] ? Number(m[2]) : out.version)));
  // A lone number as the whole name ("05.mkv")
  const title = s.replace(/\s[-–]\s.*$/, '').replace(/[-–:]+\s*$/, '').replace(/\s+/g, ' ').trim();
  out.title = title && /\p{L}/u.test(title) ? title : null;
  if (out.special === 'MOVIE' && out.episode == null) out.episode = 1;
  return out;
}

/** File name plus the folders above it ("Title/Season 2/05.mkv"). */
export function parseUploadPath(relativePath: string): ParsedName {
  const parts = relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const file = parts.pop() ?? relativePath;
  const parsed = parseFileName(file);
  for (const folder of parts.reverse()) {
    const f = folder.trim();
    const season = f.match(/^(?:Season|Saison|S)\s*0*(\d{1,2})$/i);
    if (season) {
      parsed.season ??= Number(season[1]);
      if (Number(season[1]) === 0) parsed.special ??= 'SPECIAL';
      continue;
    }
    if (/^(?:Specials?|Extras?|OVAs?|SP)$/i.test(f)) {
      parsed.special ??= /ova/i.test(f) ? 'OVA' : 'SPECIAL';
      continue;
    }
    if (!parsed.title) {
      const p = parseFileName(f);
      if (p.title) {
        parsed.title = p.title;
        parsed.season ??= p.season;
        parsed.year ??= p.year;
        parsed.special ??= p.special;
      }
    }
  }
  return parsed;
}

function seasonVariants(title: string, season: number): string[] {
  const t = normalizeTitle(title);
  return [`${t} season ${season}`, `${t} ${ORDINAL(season)} season`, `${t} ${season}`, `${t} part ${season}`, `${t} ${ROMAN[season] ?? ''}`.trim(), `${t} s${season}`].map(normalizeTitle);
}

type Cand = Pick<IAnime, '_id' | 'title' | 'format' | 'season_year' | 'title_keys' | 'popularity_score'>;
const FIELDS = { title: 1, format: 1, season_year: 1, title_keys: 1, popularity_score: 1 };

/** Finds catalogue titles for a parsed name, best first. */
export async function findCandidates(p: ParsedName): Promise<{ cand: Cand; score: number; seasonInTitle: boolean }[]> {
  if (!p.title) return [];
  const base = normalizeTitle(p.title);
  const scored = new Map<string, { cand: Cand; score: number; seasonInTitle: boolean }>();
  const consider = (c: Cand, score: number, seasonInTitle: boolean) => {
    const prev = scored.get(c._id);
    if (!prev || prev.score < score) scored.set(c._id, { cand: c, score, seasonInTitle });
  };
  if (p.season && p.season > 1) {
    for (const c of await Anime.find({ title_keys: { $in: seasonVariants(p.title, p.season) } }, FIELDS).limit(20).lean<Cand[]>()) consider(c, 1, true);
  }
  for (const c of await Anime.find({ title_keys: base }, FIELDS).limit(20).lean<Cand[]>()) consider(c, p.season && p.season > 1 ? 0.75 : 1, false);
  if (scored.size === 0) {
    const text = await Anime.find({ $text: { $search: p.title } }, { ...FIELDS, score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(15)
      .lean<Cand[]>();
    const wanted = p.season && p.season > 1 ? seasonVariants(p.title, p.season) : [base];
    for (const c of text) {
      const best = Math.max(...c.title_keys.flatMap((k) => wanted.map((w) => titleSimilarity(k, w))), 0);
      consider(c, Math.round(best * 0.95 * 100) / 100, p.season != null && p.season > 1 && best > 0.8);
    }
  }
  for (const v of scored.values()) {
    const fmt = v.cand.format;
    if (p.special === 'MOVIE') v.score += fmt === 'MOVIE' ? 0.05 : -0.2;
    else if (p.special === 'OVA' || p.special === 'SPECIAL' || p.special === 'ONA') v.score += fmt === p.special || (p.special === 'SPECIAL' && fmt === 'OVA') ? 0.05 : -0.1;
    else if (fmt === 'MOVIE' && (p.episode ?? 1) > 1) v.score -= 0.3;
    if (p.year && v.cand.season_year) v.score += v.cand.season_year === p.year ? 0.05 : -0.15;
    v.score = Math.max(0, Math.min(1, Math.round(v.score * 100) / 100));
  }
  return [...scored.values()].sort((a, b) => b.score - a.score || (b.cand.popularity_score ?? 0) - (a.cand.popularity_score ?? 0)).slice(0, 8);
}

/** Resolves the episode record for (anime, season?, number); null when it does not exist. */
export async function findEpisode(animeId: string, episodeNumber: number, seasonNumber: number | null) {
  const seasons = await AnimeSeason.find({ anime_id: animeId }, { season_number: 1 }).lean();
  const wanted = seasonNumber != null ? seasons.find((s) => s.season_number === seasonNumber) : seasons.find((s) => s.season_number === 1) ?? seasons[0];
  if (!wanted) return null;
  return AnimeEpisode.findOne({ anime_season_id: wanted._id, episode_number: episodeNumber }).lean();
}

export const AUTO_THRESHOLD = 0.9;
export const SUGGEST_THRESHOLD = 0.55;

/** Builds the match for an upload's path. Does not change the database. */
export async function matchUploadPath(relativePath: string): Promise<UploadMatch> {
  const parsed = parseUploadPath(relativePath);
  const reasons: string[] = [];
  const found = await findCandidates(parsed);
  const candidates: UploadMatchCandidate[] = found.map((f) => ({ anime_id: f.cand._id, title: f.cand.title, format: f.cand.format, season_year: f.cand.season_year, score: f.score }));
  const match: UploadMatch = { status: 'UNMATCHED', confidence: 0, anime_id: null, episode_id: null, season_number: null, episode_number: parsed.episode, parsed, candidates, reasons, matched_at: new Date(), matched_by: 'auto' };
  if (!parsed.title) reasons.push('NO_TITLE_IN_NAME');
  if (parsed.episode == null) reasons.push('NO_EPISODE_NUMBER');
  const top = found[0];
  if (!top) {
    if (parsed.title) reasons.push('TITLE_NOT_IN_CATALOGUE');
    return match;
  }
  let confidence = top.score;
  const second = found[1];
  if (second && top.score - second.score < 0.05) {
    reasons.push('SEVERAL_TITLES_MATCH');
    confidence = Math.min(confidence, 0.8);
  }
  // "Season 2" of a title that has no separate season-2 entry: look for season 2 inside it.
  let seasonNumber: number | null = null;
  if (parsed.season && parsed.season > 1 && !top.seasonInTitle) {
    const s = await AnimeSeason.exists({ anime_id: top.cand._id, season_number: parsed.season });
    if (s) seasonNumber = parsed.season;
    else {
      reasons.push('SEASON_NOT_FOUND');
      confidence = Math.min(confidence, 0.6);
    }
  }
  match.anime_id = top.cand._id;
  match.season_number = seasonNumber ?? 1;
  // A movie (or any one-episode title) needs no episode number in the file name.
  if (parsed.episode == null && (top.cand.format === 'MOVIE' || (await AnimeEpisode.countDocuments({ anime_id: top.cand._id })) === 1)) {
    parsed.episode = 1;
    match.episode_number = 1;
    const i = reasons.indexOf('NO_EPISODE_NUMBER');
    if (i >= 0) reasons.splice(i, 1);
  }
  if (parsed.episode != null) {
    const episode = await findEpisode(top.cand._id, parsed.episode, seasonNumber);
    if (episode) match.episode_id = episode._id;
    else {
      reasons.push('EPISODE_NOT_IN_CATALOGUE');
      confidence = Math.min(confidence, 0.7);
    }
  }
  match.confidence = Math.round(confidence * 100) / 100;
  match.status = match.episode_id && confidence >= AUTO_THRESHOLD ? 'AUTO' : confidence >= SUGGEST_THRESHOLD ? 'SUGGESTED' : 'UNMATCHED';
  if (match.status === 'UNMATCHED') {
    match.anime_id = null;
    match.episode_id = null;
    reasons.push(top.score < SUGGEST_THRESHOLD ? 'TITLE_NOT_IN_CATALOGUE' : 'LOW_CONFIDENCE');
  }
  return match;
}

/** "01.ar.srt" / "Title - 01 [Arabic].ass" → { base, language }. */
export function parseSubtitleName(fileName: string): { base: string; language: string } {
  const noExt = stripExtension(fileName);
  const LANGS: Record<string, string> = { ar: 'ar', ara: 'ar', arabic: 'ar', en: 'en', eng: 'en', english: 'en', ja: 'ja', jpn: 'ja', japanese: 'ja', fr: 'fr', fre: 'fr', fra: 'fr', french: 'fr', es: 'es', spa: 'es', spanish: 'es', de: 'de', ger: 'de', german: 'de', zh: 'zh', chi: 'zh', chinese: 'zh', ko: 'ko', kor: 'ko', korean: 'ko', tr: 'tr', id: 'id', pt: 'pt', it: 'it', ru: 'ru' };
  const dot = noExt.match(/^(.*)\.([a-z]{2,3}(?:-[a-z]{2})?)$/i);
  if (dot && LANGS[dot[2]!.toLowerCase().split('-')[0]!]) return { base: dot[1]!, language: LANGS[dot[2]!.toLowerCase().split('-')[0]!]! };
  const tag = noExt.match(/^(.*?)[\s._-]*[[(]([a-z]+)[\])]\s*$/i);
  if (tag && LANGS[tag[2]!.toLowerCase()]) return { base: tag[1]!, language: LANGS[tag[2]!.toLowerCase()]! };
  return { base: noExt, language: 'und' };
}
