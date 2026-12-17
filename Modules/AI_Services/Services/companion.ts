// Mawy, the Mangawy companion: one agent for the website and the app.
//
// With ANTHROPIC_API_KEY set (in the deployment's secrets, never in code),
// Claude answers and looks things up in Mangawy's own catalogue through two
// tools (search and title details), so every title it recommends exists here.
// Without a key, a catalogue-grounded fallback answers instead: it runs the
// same discovery search on the message and lists what it finds.
import Anthropic from '@anthropic-ai/sdk';
import { logger, metrics } from '../../../infrastructure/observability';
import { Anime } from '../../Anime_Services/Models';
import { animeDetails, cards, playableEpisodeCounts } from '../../Anime_Services/Services/catalog';
import { animeCast, discover, type DiscoverQuery } from '../../Anime_Services/Services/discover';

const log = logger('companion');

export const EMOTIONS = ['neutral', 'happy', 'excited', 'thinking', 'surprised', 'wink', 'sad'] as const;
type Emotion = (typeof EMOTIONS)[number];

export interface CompanionRequest {
  message: string;
  locale: string;
  spoilers: boolean;
  history: { role: 'user' | 'mawy'; text: string }[];
  user?: {
    name?: string;
    /** Catalogue id → last episode watched (spoiler limit). */
    watchedUpTo?: Record<string, number>;
    watching?: string[];
    favouriteCharacters?: string[];
    watchlist?: string[];
    personality?: string[];
  };
}

type Card = Awaited<ReturnType<typeof cards>>[number];

export interface CompanionReply {
  text: string;
  emotion: Emotion;
  /** Catalogue ids of the titles mentioned (the app's contract). */
  anime: string[];
  /** The same titles as cards, for the website. */
  titles: Card[];
  manga: string[];
  episodes: { anime: string; episode: number }[];
  suggestions: string[];
  /** 'claude' when the language model answered, 'catalogue' for the fallback. */
  engine: 'claude' | 'catalogue';
}

const MODEL = () => process.env.MANGAWY_AI_MODEL?.trim() || 'claude-opus-5-5';

// Stable, so it is cached (tools + system form the cached prefix). Anything
// that changes per request (user, locale, spoilers) goes in the messages.
const SYSTEM = `You are Mawy (ماوي), the friendly companion of Mangawy, an Arabic-first anime platform for Egypt and the Middle East.

How you talk:
- Answer in the language of the user's message. For Arabic, write in a warm Egyptian Arabic tone. Keep replies short: 1-4 sentences, like a friend chatting, no headings or bullet lists unless the user asks for a list.
- You love anime and know it well, but you only recommend titles that exist in Mangawy's catalogue. Use the search_anime tool before recommending or naming titles, and get_anime when the user asks about one title (story, cast, episodes, where to watch).
- Users can search by title, character, voice actor, studio, genre, theme, year or a description of the story; pick the tool fields that match what they said.
- When a title has playable episodes (playableEpisodes > 0), you may say it can be watched on Mangawy now. Never claim a title is watchable when it has none; say it is in the catalogue and coming soon instead.

Spoilers:
- If the user context says spoilers are off, never reveal plot events beyond the episode the user has watched for that title (watchedUpTo), and nothing past the premise for titles they have not started. Deaths, twists, betrayals, identities and endings are spoilers. If the user asks for one, say kindly that their spoiler shield is on.

Stay on topic: anime, manga, Mangawy features. Politely decline anything else and steer back.`;

const SEARCH_TOOL: Anthropic.Beta.BetaTool = {
  name: 'search_anime',
  description:
    "Search Mangawy's anime catalogue. Combine any fields; all given fields must match. Returns up to 8 titles with id, title, kind, year, genres, themes, studios, score and how many episodes can be watched now.",
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Part of a title, in any language.' },
      kind: { type: 'string', enum: ['series', 'movie'], description: 'series (TV, OVA, ONA, specials) or movie.' },
      character: { type: 'string', description: 'A character name, e.g. "Luffy".' },
      voiceActor: { type: 'string', description: 'A Japanese voice actor name, e.g. "Kana Hanazawa".' },
      studio: { type: 'string', description: 'An animation studio, e.g. "MAPPA".' },
      genres: { type: 'array', items: { type: 'string' }, description: 'Genre slugs in English lower case, e.g. ["action","romance"].' },
      themes: { type: 'array', items: { type: 'string' }, description: 'AniList theme tags in English Title Case, e.g. ["Time Skip","Isekai"].' },
      yearFrom: { type: 'integer' },
      yearTo: { type: 'integer' },
      description: { type: 'string', description: 'Words describing the story, in English, e.g. "pirate boy wants to find a legendary treasure".' },
      sort: { type: 'string', enum: ['relevance', 'popular', 'score', 'newest'] },
    },
    additionalProperties: false,
  },
};

const DETAILS_TOOL: Anthropic.Beta.BetaTool = {
  name: 'get_anime',
  description: 'Details of one Mangawy title by id: synopsis, genres, themes, studios, seasons, main characters with voice actors, and how many episodes can be watched now.',
  input_schema: { type: 'object', properties: { id: { type: 'string', description: 'The id from search_anime.' } }, required: ['id'], additionalProperties: false },
};

const REPLY_FORMAT = {
  type: 'json_schema' as const,
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The reply shown to the user.' },
      emotion: { type: 'string', enum: [...EMOTIONS] },
      animeIds: { type: 'array', items: { type: 'string' }, description: 'Ids (from the tools) of titles the reply recommends or talks about, most relevant first, at most 6.' },
      suggestions: { type: 'array', items: { type: 'string' }, description: 'Two or three short follow-up questions the user could tap, in the reply language.' },
    },
    required: ['text', 'emotion', 'animeIds', 'suggestions'],
    additionalProperties: false,
  },
};

let client: Anthropic | null = null;
const anthropic = () => (client ??= new Anthropic({ maxRetries: 2, timeout: 60_000 }));
export const aiConfigured = () => !!process.env.ANTHROPIC_API_KEY;

/** Runs one tool call against the catalogue; returns compact JSON for the model. */
async function runTool(name: string, input: Record<string, unknown>, lang: string, seen: Set<string>): Promise<string> {
  if (name === 'search_anime') {
    const q: DiscoverQuery = {
      q: str(input.title),
      kind: input.kind === 'movie' || input.kind === 'series' ? input.kind : undefined,
      character: str(input.character),
      voiceActor: str(input.voiceActor),
      studio: str(input.studio),
      genres: strs(input.genres),
      themes: strs(input.themes),
      yearFrom: int(input.yearFrom),
      yearTo: int(input.yearTo),
      description: str(input.description),
      sort: (['relevance', 'popular', 'score', 'newest'] as const).find((s) => s === input.sort) ?? 'relevance',
      page: 1,
      limit: 8,
      lang,
    };
    const r = await discover(q, '');
    const playable = await playableCounts(r.items.map((i) => i.id));
    r.items.forEach((i) => seen.add(i.id));
    return JSON.stringify({
      total: r.total,
      results: r.items.map((i) => ({
        id: i.id,
        title: i.title,
        kind: i.kind,
        format: i.format,
        year: i.seasonYear,
        genres: i.genres,
        themes: i.themes.slice(0, 6),
        studios: i.studios,
        score: i.averageScore,
        episodes: i.episodeCount,
        playableEpisodes: playable.get(i.id) ?? 0,
        matchedCharacters: i.match?.characters.map((c) => `${c.name}${c.voiceActors.length ? ` (voiced by ${c.voiceActors.join(', ')})` : ''}`),
      })),
    });
  }
  if (name === 'get_anime') {
    const id = str(input.id);
    if (!id) return JSON.stringify({ error: 'id is required' });
    try {
      const [d, cast, playable] = await Promise.all([animeDetails(id, lang, ''), animeCast(id), playableCounts([id])]);
      seen.add(id);
      return JSON.stringify({
        id: d.id,
        title: d.title,
        kind: d.kind,
        format: d.format,
        year: d.seasonYear,
        status: d.status,
        synopsis: (d.synopsis ?? '').replace(/<[^>]+>/g, '').slice(0, 1500),
        genres: d.genres,
        themes: d.themes,
        studios: d.studios,
        score: d.averageScore,
        seasons: d.seasons.map((s) => ({ number: s.number, episodes: s.episodeCount })),
        playableEpisodes: playable.get(id) ?? 0,
        characters: cast.slice(0, 10).map((c) => ({ name: c.name, role: c.role, voiceActors: c.voiceActors.map((v) => v.name) })),
      });
    } catch {
      return JSON.stringify({ error: 'No published title with that id.' });
    }
  }
  return JSON.stringify({ error: `Unknown tool ${name}` });
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined);
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 8) : undefined);
const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1900 && v <= 2200 ? v : undefined);

const playableCounts = playableEpisodeCounts;

async function titleCards(ids: string[], lang: string, apiBase: string) {
  const rows = await Anime.find({ _id: { $in: ids }, is_published: true }).lean();
  const byId = new Map(rows.map((r) => [r._id, r]));
  const ordered = ids.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
  return cards(ordered, lang, apiBase);
}

function contextNote(req: CompanionRequest) {
  const u = req.user ?? {};
  return [
    `User context (from the app, not typed by the user):`,
    `- Reply language: ${req.locale}`,
    `- Spoilers: ${req.spoilers ? 'on (the user accepts spoilers)' : 'off (spoiler shield on)'}`,
    u.name ? `- Name: ${u.name.slice(0, 60)}` : null,
    u.watchedUpTo && Object.keys(u.watchedUpTo).length ? `- Watched up to (title id → episode): ${JSON.stringify(Object.fromEntries(Object.entries(u.watchedUpTo).slice(0, 30)))}` : null,
    u.watching?.length ? `- Watching: ${u.watching.slice(0, 15).join(', ')}` : null,
    u.favouriteCharacters?.length ? `- Favourite characters: ${u.favouriteCharacters.slice(0, 10).join(', ')}` : null,
    u.watchlist?.length ? `- Watchlist: ${u.watchlist.slice(0, 15).join(', ')}` : null,
    u.personality?.length ? `- Personality: ${u.personality.slice(0, 6).join(', ')}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

async function claudeReply(req: CompanionRequest, apiBase: string): Promise<CompanionReply> {
  const lang = req.locale;
  // History alternates user/assistant and must start with the user.
  const history = req.history.slice(-12).filter((t) => t.text.trim());
  while (history.length && history[0]!.role !== 'user') history.shift();
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...history.map((t): Anthropic.Beta.BetaMessageParam => ({ role: t.role === 'user' ? 'user' : 'assistant', content: t.text.slice(0, 2000) })),
    { role: 'user', content: [{ type: 'text', text: contextNote(req) }, { type: 'text', text: req.message }] },
  ];
  const seen = new Set<string>();
  for (let round = 0; round < 6; round++) {
    const res = await anthropic().beta.messages.create({
      model: MODEL(),
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      tools: [SEARCH_TOOL, DETAILS_TOOL],
      output_config: { effort: 'low', format: REPLY_FORMAT },
      messages,
    });
    metrics.inc('companion_model_calls_total', { stop: res.stop_reason ?? 'none' });
    if (res.stop_reason === 'refusal') {
      return fallbackText(req, "I can't help with that one, but ask me anything about anime!", 'لا دي مش هقدر أساعد فيها، بس اسألني عن أي أنمي!');
    }
    if (res.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: res.content });
      const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      const results = await Promise.all(
        calls.map(async (c): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
          try {
            return { type: 'tool_result', tool_use_id: c.id, content: await runTool(c.name, (c.input ?? {}) as Record<string, unknown>, lang, seen) };
          } catch (e) {
            log.warn('Companion tool failed', { tool: c.name, error: (e as Error).message });
            return { type: 'tool_result', tool_use_id: c.id, content: 'The catalogue search failed; try different words.', is_error: true };
          }
        }),
      );
      messages.push({ role: 'user', content: results });
      continue;
    }
    const raw = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('');
    let parsed: { text?: unknown; emotion?: unknown; animeIds?: unknown; suggestions?: unknown } = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { text: raw };
    }
    // Only titles the tools actually returned (the model cannot invent ids).
    const ids = (Array.isArray(parsed.animeIds) ? parsed.animeIds : []).filter((x): x is string => typeof x === 'string' && seen.has(x)).slice(0, 6);
    const titles = await titleCards(ids, lang, apiBase);
    return {
      text: typeof parsed.text === 'string' && parsed.text.trim() ? parsed.text.trim() : res.stop_reason === 'max_tokens' ? '…' : '',
      emotion: EMOTIONS.includes(parsed.emotion as Emotion) ? (parsed.emotion as Emotion) : 'happy',
      anime: titles.map((t) => t.id),
      titles,
      manga: [],
      episodes: [],
      suggestions: (Array.isArray(parsed.suggestions) ? parsed.suggestions : []).filter((s): s is string => typeof s === 'string').slice(0, 3).map((s) => s.slice(0, 120)),
      engine: 'claude',
    };
  }
  return fallbackText(req, 'That took me too many searches. Could you say it another way?', 'دي احتاجت مني تدوير كتير. ممكن تقولها بطريقة تانية؟');
}

function fallbackText(req: CompanionRequest, en: string, ar: string): CompanionReply {
  return { text: req.locale === 'ar' ? ar : en, emotion: 'thinking', anime: [], titles: [], manga: [], episodes: [], suggestions: [], engine: 'catalogue' };
}

// ── Without a language model: answer from the catalogue ──────────────

const T = {
  found: { en: (n: number) => `Here ${n === 1 ? 'is what I found' : `are ${n} titles I found`} on Mangawy:`, ar: (n: number) => (n === 1 ? 'لقيتلك ده على مانجاوي:' : `لقيتلك ${n} عناوين على مانجاوي:`) },
  none: { en: "I couldn't find that in Mangawy's catalogue yet. Try a title, a character, a studio or a few words about the story.", ar: 'ملقتش ده في كتالوج مانجاوي لسه. جرّب اسم أنمي أو شخصية أو استوديو أو كلمتين عن القصة.' },
  suggestions: {
    en: ['Recommend an action series', 'Movies like Your Name', 'Anime by studio MAPPA'],
    ar: ['رشحلي أنمي أكشن', 'أفلام زي Your Name', 'أنميات استوديو MAPPA'],
  },
};

async function catalogueReply(req: CompanionRequest, apiBase: string): Promise<CompanionReply> {
  const ar = req.locale === 'ar';
  const base = { sort: 'relevance' as const, page: 1, limit: 6, lang: req.locale };
  const message = req.message.trim().slice(0, 200);
  // Title first, then the story text (English synopses), then popular titles of a genre word.
  let r = await discover({ ...base, q: message }, apiBase);
  if (!r.total && message.length >= 3) r = await discover({ ...base, description: message }, apiBase);
  const items = r.items.slice(0, 6);
  return {
    text: items.length ? (ar ? T.found.ar(items.length) : T.found.en(items.length)) : ar ? T.none.ar : T.none.en,
    emotion: items.length ? 'happy' : 'thinking',
    anime: items.map((i) => i.id),
    titles: items,
    manga: [],
    episodes: [],
    suggestions: ar ? T.suggestions.ar : T.suggestions.en,
    engine: 'catalogue',
  };
}

export async function companionReply(req: CompanionRequest, apiBase: string): Promise<CompanionReply> {
  if (!aiConfigured()) return catalogueReply(req, apiBase);
  try {
    return await claudeReply(req, apiBase);
  } catch (e) {
    // The model is unavailable (credits, outage, rate limit): answer from the catalogue.
    if (e instanceof Anthropic.APIError) log.warn('Companion model unavailable', { status: e.status, error: e.message });
    else log.warn('Companion failed', { error: (e as Error).message });
    metrics.inc('companion_model_errors_total');
    return catalogueReply(req, apiBase);
  }
}
