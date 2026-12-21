// Shops and products: the owner's console, the public storefront, admin review.
import { AppError, notFound } from '../../../common/errors';
import { User, UserPreferences, UserProfile } from '../../Identity_Services/Models';
import { assignRole } from '../../Identity_Services/Services/rbac';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { renderEmail, type EmailTemplate } from '../../../infrastructure/email/templates';
import { Shop, ShopItem, ShopOrder, type IShop, type IShopItem, type ShopCategory, type ShopStatus } from '../Models';
import { deleteImages, ownImageIds, shopImageUrl } from './images';

export interface ShopInput {
  name: string;
  tagline: string;
  description: string;
  categories: ShopCategory[];
  city: string;
  address: string;
  phone: string;
  registration: string;
  instagram?: string | null;
  logo?: string | null;
  banner?: string | null;
}

export interface ItemInput {
  name: string;
  description: string;
  price: number;
  stock: number;
  category: ShopCategory;
  images: string[];
  animeId?: string | null;
  mangaId?: string | null;
  active: boolean;
}

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const image = (id: string | null, base: string) => (id ? shopImageUrl(id, base) : undefined);

// ── What clients see (shapes from the website's docs/API.md) ─────────────

/** Anyone: no registration number, owner or review notes. */
export const publicShopDto = (s: IShop, base: string) => ({
  id: s._id,
  name: s.name,
  tagline: s.tagline,
  description: s.description,
  categories: s.categories,
  city: s.city,
  address: s.address,
  phone: s.phone,
  instagram: s.instagram ?? undefined,
  logo: image(s.logo_media_id, base),
  banner: image(s.banner_media_id, base),
  status: s.status,
  reviewedAt: s.reviewed_at?.getTime(),
  createdAt: s.created_at.getTime(),
  updatedAt: s.updated_at.getTime(),
});

/** The owner and admins. */
export const shopDto = (s: IShop, base: string) => ({
  ...publicShopDto(s, base),
  ownerId: s.owner_id,
  registration: s.registration,
  rejectionReason: s.status_reason ?? undefined,
  submittedAt: s.submitted_at.getTime(),
});

export const itemDto = (i: IShopItem, base: string) => ({
  id: i._id,
  shopId: i.shop_id,
  name: i.name,
  description: i.description,
  price: i.price,
  stock: i.stock,
  category: i.category,
  images: i.image_ids.map((id) => shopImageUrl(id, base)),
  animeId: i.anime_id ?? undefined,
  mangaId: i.manga_id ?? undefined,
  active: i.active,
  createdAt: i.created_at.getTime(),
  updatedAt: i.updated_at.getTime(),
});

// ── Owner ────────────────────────────────────────────────────────────────

/** An existing account becomes a shop owner too (it keeps watching and reading as before). */
export async function becomeMerchant(userId: string) {
  await assignRole(userId, 'MERCHANT');
}

export const shopOf = (ownerId: string) => Shop.findOne({ owner_id: ownerId }).lean<IShop>();

async function shopFields(ownerId: string, input: ShopInput) {
  const one = async (v: string | null | undefined, field: string) => (v ? (await ownImageIds(ownerId, [v], field))[0]! : null);
  return {
    name: input.name,
    tagline: input.tagline,
    description: input.description,
    categories: [...new Set(input.categories)],
    city: input.city,
    address: input.address,
    phone: input.phone,
    registration: input.registration,
    instagram: input.instagram?.replace(/^@/, '') || null,
    logo_media_id: await one(input.logo, 'logo'),
    banner_media_id: await one(input.banner, 'banner'),
  };
}

const replacedImages = (before: IShop, after: { logo_media_id: string | null; banner_media_id: string | null }) =>
  [before.logo_media_id, before.banner_media_id].filter((id) => id && id !== after.logo_media_id && id !== after.banner_media_id);

/** Opens a shop, or sends a rejected one for review again. */
export async function submitShop(ownerId: string, input: ShopInput) {
  const existing = await shopOf(ownerId);
  if (existing && existing.status !== 'rejected') throw new AppError('CONFLICT', 'You already have a shop.', { details: { reason: 'SHOP_EXISTS' } });
  const fields = await shopFields(ownerId, input);
  const review = { status: 'pending' as ShopStatus, status_reason: null, submitted_at: new Date(), reviewed_at: null, reviewed_by: null };
  if (!existing) return (await Shop.create({ owner_id: ownerId, ...fields, ...review })).toObject() as IShop;
  const updated = await Shop.findOneAndUpdate({ _id: existing._id, status: 'rejected' }, { $set: { ...fields, ...review } }, { returnDocument: 'after' }).lean<IShop>();
  if (!updated) throw new AppError('CONFLICT', 'The shop was changed meanwhile. Refresh and try again.');
  await deleteImages(replacedImages(existing, fields));
  return updated;
}

function verified(shop: IShop | null): asserts shop is IShop {
  if (!shop) throw notFound('Shop');
  if (shop.status !== 'verified') throw new AppError('FORBIDDEN', 'Your shop must be verified first.', { details: { reason: 'SHOP_NOT_VERIFIED' } });
}

/** Edits a verified shop. A new name or registration number needs a new check by an admin. */
export async function updateShop(ownerId: string, input: ShopInput) {
  const shop = await shopOf(ownerId);
  verified(shop);
  const fields = await shopFields(ownerId, input);
  const recheck = fields.name !== shop.name || fields.registration !== shop.registration;
  const review = recheck ? { status: 'pending' as ShopStatus, status_reason: null, submitted_at: new Date(), reviewed_at: null, reviewed_by: null } : {};
  // Still verified: an admin may have suspended it in the meantime.
  const updated = await Shop.findOneAndUpdate({ _id: shop._id, status: 'verified' }, { $set: { ...fields, ...review } }, { returnDocument: 'after' }).lean<IShop>();
  if (!updated) throw new AppError('CONFLICT', 'The shop was changed meanwhile. Refresh and try again.');
  await deleteImages(replacedImages(shop, fields));
  return updated;
}

export async function ownItems(ownerId: string) {
  const shop = await shopOf(ownerId);
  return shop ? ShopItem.find({ shop_id: shop._id }).sort({ created_at: -1 }).lean<IShopItem[]>() : [];
}

async function itemFields(ownerId: string, input: ItemInput) {
  return {
    name: input.name,
    description: input.description,
    price: Math.round(input.price * 100) / 100,
    stock: input.stock,
    category: input.category,
    image_ids: await ownImageIds(ownerId, input.images, 'images'),
    anime_id: input.animeId || null,
    manga_id: input.mangaId || null,
    active: input.active,
  };
}

export async function createItem(ownerId: string, input: ItemInput) {
  const shop = await shopOf(ownerId);
  verified(shop);
  if ((await ShopItem.countDocuments({ shop_id: shop._id })) >= 1000) throw new AppError('CONFLICT', 'A shop can have up to 1,000 products.');
  return (await ShopItem.create({ shop_id: shop._id, ...(await itemFields(ownerId, input)) })).toObject() as IShopItem;
}

export async function updateItem(ownerId: string, itemId: string, input: ItemInput) {
  const shop = await shopOf(ownerId);
  verified(shop);
  const fields = await itemFields(ownerId, input);
  const before = await ShopItem.findOneAndUpdate({ _id: itemId, shop_id: shop._id }, { $set: fields }, { returnDocument: 'before' }).lean<IShopItem>();
  if (!before) throw notFound('Product');
  await deleteImages(before.image_ids.filter((id) => !fields.image_ids.includes(id)));
  return (await ShopItem.findById(itemId).lean<IShopItem>())!;
}

export async function deleteItem(ownerId: string, itemId: string) {
  const shop = await shopOf(ownerId);
  const item = shop && (await ShopItem.findOneAndDelete({ _id: itemId, shop_id: shop._id }).lean<IShopItem>());
  if (!item) throw notFound('Product');
  await deleteImages(item.image_ids);
}

// ── Storefront: verified shops and their active products ─────────────────

export const publicShops = () => Shop.find({ status: 'verified' }).sort({ name: 1 }).lean<IShop[]>();

export async function publicShop(id: string) {
  const shop = await Shop.findOne({ _id: id, status: 'verified' }).lean<IShop>();
  if (!shop) throw notFound('Shop');
  return shop;
}

export async function publicItems(q: { shopId?: string; category?: string; animeId?: string; mangaId?: string; search?: string }) {
  const shops = await Shop.find({ status: 'verified', ...(q.shopId ? { _id: q.shopId } : {}) }, { name: 1 }).lean();
  const filter: Record<string, unknown> = { active: true, shop_id: { $in: shops.map((s) => s._id) } };
  if (q.category) filter.category = q.category;
  if (q.animeId) filter.anime_id = q.animeId;
  if (q.mangaId) filter.manga_id = q.mangaId;
  if (q.search) {
    const re = new RegExp(escapeRegex(q.search), 'i');
    filter.$or = [{ name: re }, { description: re }, { shop_id: { $in: shops.filter((s) => re.test(s.name)).map((s) => s._id) } }];
  }
  return ShopItem.find(filter).sort({ created_at: -1 }).limit(200).lean<IShopItem[]>();
}

export async function publicItem(id: string) {
  const item = await ShopItem.findOne({ _id: id, active: true }).lean<IShopItem>();
  const shop = item && (await Shop.findOne({ _id: item.shop_id, status: 'verified' }).lean<IShop>());
  if (!item || !shop) throw notFound('Product');
  return { item, shop };
}

// ── Admin review ─────────────────────────────────────────────────────────

const MOVES: Record<'approve' | 'reject' | 'suspend', { from: ShopStatus[]; to: ShopStatus; mail: EmailTemplate }> = {
  approve: { from: ['pending', 'rejected', 'suspended'], to: 'verified', mail: 'SHOP_APPROVED' },
  reject: { from: ['pending'], to: 'rejected', mail: 'SHOP_REJECTED' },
  suspend: { from: ['verified'], to: 'suspended', mail: 'SHOP_SUSPENDED' },
};

export async function reviewShop(adminId: string, shopId: string, action: keyof typeof MOVES, reason: string | null, mailer: Mailer) {
  const move = MOVES[action];
  const shop = await Shop.findOneAndUpdate(
    { _id: shopId, status: { $in: move.from } },
    { $set: { status: move.to, status_reason: action === 'approve' ? null : reason, reviewed_at: new Date(), reviewed_by: adminId } },
    { returnDocument: 'after' },
  ).lean<IShop>();
  if (!shop) {
    const now = await Shop.findById(shopId, { status: 1 }).lean();
    if (!now) throw notFound('Shop');
    throw new AppError('CONFLICT', `This shop is ${now.status} now. Refresh and try again.`);
  }
  void mailOwner(shop, move.mail, mailer, reason ?? undefined);
  return shop;
}

/** Emails the owner. Never throws: the change itself is already saved. */
export async function mailOwner(shop: IShop, template: EmailTemplate, mailer: Mailer, note?: string) {
  try {
    const owner = await User.findById(shop.owner_id, { email: 1 }).lean();
    if (!owner?.email) return;
    const language = (await UserPreferences.findOne({ user_id: shop.owner_id }, { language: 1 }).lean())?.language;
    await mailer.send({ to: owner.email, kind: template as 'SHOP_APPROVED', ...renderEmail(template, language, { subject: shop.name, note }) });
  } catch (e) {
    console.error('[shops] could not email the shop owner', e);
  }
}

export async function ownerNames(ids: string[]) {
  const [users, profiles] = await Promise.all([
    User.find({ _id: { $in: ids } }, { username: 1, email: 1, account_status: 1 }).lean(),
    UserProfile.find({ user_id: { $in: ids } }, { user_id: 1, display_name: 1 }).lean(),
  ]);
  return new Map(
    users.map((u) => [
      u._id,
      { id: u._id, username: u.username, email: (u.email ?? null) as string | null, name: profiles.find((p) => p.user_id === u._id)?.display_name ?? u.username, accountStatus: u.account_status as string },
    ]),
  );
}

/**
 * Part of deleting an account for good. Their shop, products and pictures go.
 * Orders stay as sales records, without the personal details of a deleted
 * customer; open orders at a deleted shop are cancelled.
 */
export async function removeUserShopData(userId: string) {
  const shop = await shopOf(userId);
  let items = 0;
  if (shop) {
    const now = new Date();
    await ShopOrder.updateMany({ shop_id: shop._id, status: { $in: ['new', 'confirmed', 'shipped'] } }, { $set: { status: 'cancelled', cancelled_by: 'shop', cancel_reason: 'The shop closed.', cancelled_at: now } });
    items = (await ShopItem.deleteMany({ shop_id: shop._id })).deletedCount ?? 0;
    await Shop.deleteOne({ _id: shop._id });
  }
  const { MediaAsset } = await import('../../Media_Services/Models');
  // By folder: the uploader has already been cleared from their files at this point.
  const pictures = await MediaAsset.find({ storage_key: { $regex: `^shops/${userId}/` } }, { _id: 1 }).lean();
  await deleteImages(pictures.map((p) => p._id));
  // Orders not sent out yet: nobody is waiting for them any more, so the products go back in stock.
  const { cancelOrder } = await import('./orders');
  const waiting = await ShopOrder.find({ customer_id: userId, status: { $in: ['new', 'confirmed'] } }, { _id: 1 }).lean();
  for (const o of waiting) await cancelOrder({ _id: o._id }, ['new', 'confirmed'], 'customer', 'The customer’s account was deleted.');
  await ShopOrder.updateMany({ customer_id: userId }, { $set: { customer_id: null, customer_name: '', customer_phone: '', customer_city: '', customer_address: '', note: null } });
  return { shops: shop ? 1 : 0, items };
}
