// Shop module: shops, their products and customer orders.
// One shop per owner. Orders keep a copy of names and prices, so past sales
// stay correct after a product changes or is deleted.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

export const SHOP_CATEGORIES = ['figures', 'manga', 'apparel', 'posters', 'cosplay', 'accessories', 'collectibles', 'games'] as const;
export type ShopCategory = (typeof SHOP_CATEGORIES)[number];

/** pending: waits for an admin. rejected: the owner can fix it and send it again. suspended: closed by an admin. */
export const SHOP_STATUSES = ['pending', 'verified', 'rejected', 'suspended'] as const;
export type ShopStatus = (typeof SHOP_STATUSES)[number];

/** new → confirmed → shipped → delivered; cancelled at any point before delivery. */
export const ORDER_STATUSES = ['new', 'confirmed', 'shipped', 'delivered', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface IShop {
  _id: string;
  owner_id: string;
  name: string;
  tagline: string;
  description: string;
  categories: ShopCategory[];
  city: string;
  address: string;
  phone: string;
  registration: string;
  instagram: string | null;
  logo_media_id: string | null;
  banner_media_id: string | null;
  status: ShopStatus;
  /** Why it was rejected or suspended (shown to the owner). */
  status_reason: string | null;
  submitted_at: Date;
  reviewed_at: Date | null;
  reviewed_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const shopSchema = new Schema<IShop>(
  {
    _id: uuidId,
    owner_id: { type: String, ref: 'User', required: true, unique: true },
    name: { type: String, required: true, maxlength: 60 },
    tagline: { type: String, default: '', maxlength: 90 },
    description: { type: String, required: true, maxlength: 600 },
    categories: { type: [String], enum: SHOP_CATEGORIES, required: true },
    city: { type: String, required: true, maxlength: 80 },
    address: { type: String, default: '', maxlength: 200 },
    phone: { type: String, required: true, maxlength: 20 },
    registration: { type: String, required: true, maxlength: 60 },
    instagram: { type: String, default: null, maxlength: 60 },
    logo_media_id: ref('MediaAsset', false),
    banner_media_id: ref('MediaAsset', false),
    status: { type: String, enum: SHOP_STATUSES, required: true, default: 'pending' },
    status_reason: { type: String, default: null, maxlength: 500 },
    submitted_at: { type: Date, required: true, default: () => new Date() },
    reviewed_at: { type: Date, default: null },
    reviewed_by: { type: String, default: null },
  },
  tableOptions('shops'),
);
shopSchema.index({ status: 1, submitted_at: 1 });
export const Shop = model<IShop>('Shop', shopSchema);

export interface IShopItem {
  _id: string;
  shop_id: string;
  name: string;
  description: string;
  /** Egyptian pounds. */
  price: number;
  stock: number;
  category: ShopCategory;
  image_ids: string[];
  /** Title ids from the website and app catalogue ("Shop this anime"). */
  anime_id: string | null;
  manga_id: string | null;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

const shopItemSchema = new Schema<IShopItem>(
  {
    _id: uuidId,
    shop_id: ref('Shop'),
    name: { type: String, required: true, maxlength: 80 },
    description: { type: String, default: '', maxlength: 800 },
    price: { type: Number, required: true, min: 0.01 },
    stock: { type: Number, required: true, min: 0 },
    category: { type: String, enum: SHOP_CATEGORIES, required: true },
    image_ids: { type: [String], default: [] },
    anime_id: { type: String, default: null, index: true },
    manga_id: { type: String, default: null, index: true },
    active: { type: Boolean, required: true, default: true },
  },
  tableOptions('shop_items'),
);
shopItemSchema.index({ active: 1, created_at: -1 });
export const ShopItem = model<IShopItem>('ShopItem', shopItemSchema);

export interface IOrderLine {
  item_id: string;
  name: string;
  category: ShopCategory;
  price: number;
  quantity: number;
}

export interface IShopOrder {
  _id: string;
  /** Short number people can read out on the phone. */
  number: string;
  shop_id: string;
  shop_name: string;
  /** null once the customer's account is deleted. */
  customer_id: string | null;
  customer_name: string;
  customer_phone: string;
  customer_city: string;
  customer_address: string;
  note: string | null;
  items: IOrderLine[];
  total: number;
  status: OrderStatus;
  cancelled_by: 'customer' | 'shop' | null;
  cancel_reason: string | null;
  confirmed_at: Date | null;
  shipped_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const orderLineSchema = new Schema<IOrderLine>(
  {
    item_id: { type: String, required: true },
    name: { type: String, required: true },
    category: { type: String, enum: SHOP_CATEGORIES, required: true },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1 },
  },
  { _id: false },
);

const shopOrderSchema = new Schema<IShopOrder>(
  {
    _id: uuidId,
    number: { type: String, required: true, unique: true },
    shop_id: ref('Shop'),
    shop_name: { type: String, required: true },
    customer_id: ref('User', false),
    customer_name: { type: String, default: '' },
    customer_phone: { type: String, default: '' },
    customer_city: { type: String, default: '' },
    customer_address: { type: String, default: '' },
    note: { type: String, default: null },
    items: { type: [orderLineSchema], required: true },
    total: { type: Number, required: true, min: 0 },
    status: { type: String, enum: ORDER_STATUSES, required: true, default: 'new' },
    cancelled_by: { type: String, default: null },
    cancel_reason: { type: String, default: null, maxlength: 300 },
    confirmed_at: { type: Date, default: null },
    shipped_at: { type: Date, default: null },
    delivered_at: { type: Date, default: null },
    cancelled_at: { type: Date, default: null },
  },
  tableOptions('shop_orders'),
);
shopOrderSchema.index({ shop_id: 1, status: 1, created_at: -1 });
shopOrderSchema.index({ customer_id: 1, created_at: -1 });
shopOrderSchema.index({ status: 1, delivered_at: -1 });
shopOrderSchema.index({ created_at: -1 });
export const ShopOrder = model<IShopOrder>('ShopOrder', shopOrderSchema);

export const shopModels = [Shop, ShopItem, ShopOrder];
