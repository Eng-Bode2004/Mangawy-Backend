import { Schema, model } from 'mongoose';
import { tableOptions } from '../../Identity_Services/Models/shared';

/** The parts of the Home page, in their usual order. The banner always comes first. */
export const HOME_SECTIONS = ['spotlight', 'ready', 'creators', 'series', 'discover', 'movies', 'top', 'genres', 'manga', 'shops'] as const;
export type HomeSectionKey = (typeof HOME_SECTIONS)[number];
/** The parts that list titles, so their titles can be arranged. */
export const TITLE_SECTIONS = ['spotlight', 'ready', 'series', 'movies', 'top'] as const;
export type TitleSectionKey = (typeof TITLE_SECTIONS)[number];

export interface IHomeSection {
  key: HomeSectionKey;
  visible: boolean;
  /** Titles an admin placed, first to last. The usual order goes on after them. */
  anime_ids: string[];
}

/** How admins arranged the Home page and the Series and Movies lists. A single document. */
export interface IHomeLayout {
  _id: string;
  sections: IHomeSection[];
  /** Goes up with every save, so two admins cannot undo each other's work unseen. */
  version: number;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}
export const HOME_LAYOUT_ID = 'home';

const homeLayoutSchema = new Schema<IHomeLayout>(
  {
    _id: { type: String, default: HOME_LAYOUT_ID },
    sections: [
      new Schema<IHomeSection>(
        {
          key: { type: String, enum: HOME_SECTIONS, required: true },
          visible: { type: Boolean, default: true },
          anime_ids: { type: [String], default: [] },
        },
        { _id: false },
      ),
    ],
    version: { type: Number, required: true, default: 1 },
    updated_by: { type: String, ref: 'User', default: null },
  },
  tableOptions('home_layouts'),
);
export const HomeLayout = model<IHomeLayout>('HomeLayout', homeLayoutSchema);
