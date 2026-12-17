// Characters, voice actors and story text of catalogue titles (from AniList),
// for "search by character / voice actor / story" and the title page's cast.
import { Schema, model } from 'mongoose';
import { normalizeTitle } from '../../../common/titles';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

export const CHARACTER_ROLES = ['MAIN', 'SUPPORTING', 'BACKGROUND'] as const;

/** Every word of every name, normalised ("Monkey D. Luffy" → monkey, d, luffy, monkey d luffy). */
export function nameTokens(names: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const n of names) {
    const k = n ? normalizeTitle(n) : '';
    if (!k) continue;
    out.add(k);
    for (const w of k.split(' ')) if (w) out.add(w);
  }
  return [...out].slice(0, 60);
}

interface IPersonLike {
  _id: string;
  anilist_id: number;
  name: string;
  native_name: string | null;
  alternative_names: string[];
  image_url: string | null;
  /** Normalised names and their words, for prefix search. */
  name_tokens: string[];
  /** AniList favourites, used to rank search results. */
  favourites: number;
  created_at: Date;
  updated_at: Date;
}

const personLike = {
  _id: uuidId,
  anilist_id: { type: Number, required: true },
  name: { type: String, required: true, maxlength: 255 },
  native_name: { type: String, maxlength: 255, default: null },
  alternative_names: { type: [String], default: [] },
  image_url: { type: String, maxlength: 500, default: null },
  name_tokens: { type: [String], default: [] },
  favourites: { type: Number, default: 0 },
};

export type ICharacter = IPersonLike;
const characterSchema = new Schema<ICharacter>(personLike, tableOptions('characters'));
characterSchema.index({ anilist_id: 1 }, { unique: true });
characterSchema.index({ name_tokens: 1 });
export const Character = model<ICharacter>('Character', characterSchema);

export interface IPerson extends IPersonLike {
  /** Voice acting language (JAPANESE, ENGLISH…), when known. */
  language: string | null;
}
const personSchema = new Schema<IPerson>({ ...personLike, language: { type: String, maxlength: 40, default: null } }, tableOptions('people'));
personSchema.index({ anilist_id: 1 }, { unique: true });
personSchema.index({ name_tokens: 1 });
export const Person = model<IPerson>('Person', personSchema);

export interface IAnimeCharacter {
  _id: string;
  anime_id: string;
  character_id: string;
  role: (typeof CHARACTER_ROLES)[number];
  /** Billing order on the title (0 = first). */
  sort_order: number;
  voice_actor_ids: string[];
  created_at: Date;
}
const animeCharacterSchema = new Schema<IAnimeCharacter>(
  {
    _id: uuidId,
    anime_id: ref('Anime'),
    character_id: ref('Character'),
    role: { type: String, enum: CHARACTER_ROLES, required: true },
    sort_order: { type: Number, default: 0 },
    voice_actor_ids: { type: [String], default: [], index: true },
  },
  tableOptions('anime_characters', 'created'),
);
animeCharacterSchema.index({ anime_id: 1, character_id: 1 }, { unique: true });
export const AnimeCharacter = model<IAnimeCharacter>('AnimeCharacter', animeCharacterSchema);

/**
 * Story text of a title (synopsis, themes, genres, main characters) for
 * "search by description". Its own collection because a collection holds a
 * single text index, and the anime one is for titles (upload matching).
 */
export interface IAnimeStory {
  _id: string;
  anime_id: string;
  text: string;
  updated_at: Date;
}
const animeStorySchema = new Schema<IAnimeStory>(
  {
    _id: uuidId,
    anime_id: { type: String, required: true },
    text: { type: String, default: '', maxlength: 30_000 },
  },
  { ...tableOptions('anime_stories', 'none'), timestamps: { createdAt: false, updatedAt: 'updated_at' } },
);
animeStorySchema.index({ anime_id: 1 }, { unique: true });
animeStorySchema.index({ text: 'text' }, { default_language: 'english', name: 'anime_story_text' });
export const AnimeStory = model<IAnimeStory>('AnimeStory', animeStorySchema);

export const castModels = [Character, Person, AnimeCharacter, AnimeStory];
