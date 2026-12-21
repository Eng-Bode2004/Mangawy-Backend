import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AppError, notFound } from '../../../common/errors';
import { apiBaseOf } from '../../../common/http';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import { ORDER_STATUSES, SHOP_CATEGORIES, SHOP_STATUSES } from '../Models';
import { MAX_IMAGE_BYTES, readShopImage, uploadShopImage } from '../Services/images';
import { cancelByCustomer, customerOrders, listOrders, moveOrder, orderDto, placeOrder } from '../Services/orders';
import * as shops from '../Services/shops';
import { listShops, platformStats, salesStats, shopDetail } from '../Services/stats';

const phone = z.string().trim().regex(/^\+?[0-9 ()-]{8,18}$/, 'Phone number is not valid.');
const picture = z.string().trim().max(500);
const optional = (max: number) => z.string().trim().max(max).nullish();
const id = z.object({ id: z.uuid() });
const page = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) };
const days = z.coerce.number().int().min(7).max(365).default(30);

const shopBody = z.object({
  name: z.string().trim().min(2, 'Shop name is too short.').max(60),
  tagline: z.string().trim().max(90).default(''),
  description: z.string().trim().min(20, 'Describe the shop in at least 20 characters.').max(600),
  categories: z.array(z.enum(SHOP_CATEGORIES)).min(1, 'Pick at least one category.').max(SHOP_CATEGORIES.length),
  city: z.string().trim().min(2, 'City is required.').max(80),
  address: z.string().trim().max(200).default(''),
  phone,
  registration: z.string().trim().min(4, 'Commercial registration number is required.').max(60),
  instagram: optional(60),
  logo: picture.nullish(),
  banner: picture.nullish(),
});

const itemBody = z.object({
  name: z.string().trim().min(2, 'Item name is too short.').max(80),
  description: z.string().trim().max(800).default(''),
  price: z.number().min(0.01, 'Price must be more than 0.').max(1_000_000),
  stock: z.number().int().min(0, 'Stock cannot be negative.').max(1_000_000),
  category: z.enum(SHOP_CATEGORIES),
  images: z.array(picture).min(1, 'Add at least one photo.').max(4),
  animeId: optional(80),
  mangaId: optional(80),
  active: z.boolean().default(true),
});

const orderBody = z.object({
  items: z.array(z.object({ itemId: z.uuid(), quantity: z.number().int().min(1).max(20) })).min(1).max(20),
  name: z.string().trim().min(2, 'Enter your name.').max(80),
  phone,
  city: z.string().trim().min(2, 'Enter your city.').max(80),
  address: z.string().trim().min(5, 'Enter your full address.').max(300),
  note: optional(300),
});

const search = z.string().trim().max(80).optional();
const reason = z.object({ reason: z.string().trim().min(5, 'Tell the owner why, in a few words.').max(500) });
const perHour = (name: string, max: number) => rateLimit({ name, max, windowMs: 3600_000, keyBy: (req) => req.auth?.userId ?? req.ip ?? '' });
const idOf = (req: Request) => req.params.id as string;

/** Shops: storefront, customer orders, the owner's console and the admin's Shops page. Mounted under /api/v1. */
export function shopRouter({ mailer }: { mailer: Mailer }) {
  const r = Router();

  // ── Pictures (any website or app may show them) ──
  r.get('/media/public/shop/:id', validate({ params: id }), async (req, res) => {
    const img = await readShopImage(idOf(req));
    if (!img) throw notFound('Picture');
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' });
    res.end(img.bytes);
  });

  // ── Storefront ──
  r.get('/shops', async (req, res) => {
    res.json((await shops.publicShops()).map((s) => shops.publicShopDto(s, apiBaseOf(req))));
  });
  r.get('/shops/:id', validate({ params: id }), async (req, res) => {
    res.json(shops.publicShopDto(await shops.publicShop(idOf(req)), apiBaseOf(req)));
  });
  const itemsQuery = z.object({ shopId: z.string().max(80).optional(), category: z.enum(SHOP_CATEGORIES).optional(), animeId: z.string().max(80).optional(), mangaId: z.string().max(80).optional(), search });
  r.get('/items', validate({ query: itemsQuery }), async (req, res) => {
    res.json((await shops.publicItems(res.locals.query)).map((i) => shops.itemDto(i, apiBaseOf(req))));
  });
  r.get('/items/:id', validate({ params: id }), async (req, res) => {
    const { item, shop } = await shops.publicItem(idOf(req));
    res.json({ item: shops.itemDto(item, apiBaseOf(req)), shop: shops.publicShopDto(shop, apiBaseOf(req)) });
  });

  // ── Customer orders ──
  r.get('/orders', authenticate, async (req, res) => {
    res.json({ items: (await customerOrders(auth(req).userId)).map(orderDto) });
  });
  r.post('/orders', authenticate, perHour('order', 20), validate({ body: orderBody }), async (req, res) => {
    res.status(201).json(orderDto(await placeOrder(auth(req).userId, req.body, mailer)));
  });
  r.post('/orders/:id/cancel', authenticate, validate({ params: id }), async (req, res) => {
    res.json(orderDto(await cancelByCustomer(auth(req).userId, idOf(req))));
  });

  r.use('/merchant', merchantRoutes());
  r.use('/admin/shops', adminShopRoutes(mailer));
  return r;
}

/** /merchant: the owner's own shop, products and orders. */
function merchantRoutes() {
  const r = Router();
  r.use(authenticate);
  const me = (req: Request) => auth(req).userId;

  // Any account can become a shop owner; the shop itself still needs an admin's approval.
  r.post('/join', perHour('merchant-join', 10), async (req, res) => {
    await shops.becomeMerchant(me(req));
    res.json({ merchant: true });
  });

  r.use(authorize('shops:create'));

  r.post('/images', perHour('shop-image', 200), express.raw({ type: () => true, limit: MAX_IMAGE_BYTES }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the picture file itself.', { field: 'images' });
    res.status(201).json(await uploadShopImage(me(req), req.body, apiBaseOf(req)));
  });

  r.get('/shop', async (req, res) => {
    const shop = await shops.shopOf(me(req));
    if (!shop) throw notFound('Shop');
    res.json(shops.shopDto(shop, apiBaseOf(req)));
  });
  r.post('/shop', perHour('shop-submit', 20), validate({ body: shopBody }), async (req, res) => {
    res.status(201).json(shops.shopDto(await shops.submitShop(me(req), req.body), apiBaseOf(req)));
  });
  r.put('/shop', validate({ body: shopBody }), async (req, res) => {
    res.json(shops.shopDto(await shops.updateShop(me(req), req.body), apiBaseOf(req)));
  });

  r.get('/items', async (req, res) => {
    res.json((await shops.ownItems(me(req))).map((i) => shops.itemDto(i, apiBaseOf(req))));
  });
  r.post('/items', validate({ body: itemBody }), async (req, res) => {
    res.status(201).json(shops.itemDto(await shops.createItem(me(req), req.body), apiBaseOf(req)));
  });
  r.put('/items/:id', validate({ params: id, body: itemBody }), async (req, res) => {
    res.json(shops.itemDto(await shops.updateItem(me(req), idOf(req), req.body), apiBaseOf(req)));
  });
  r.delete('/items/:id', validate({ params: id }), async (req, res) => {
    await shops.deleteItem(me(req), idOf(req));
    res.json({ deleted: true });
  });

  r.get('/orders', validate({ query: z.object({ status: z.enum(ORDER_STATUSES).optional(), ...page }) }), async (req, res) => {
    const shop = await shops.shopOf(me(req));
    if (!shop) throw notFound('Shop');
    res.json(await listOrders({ ...res.locals.query, shopId: shop._id }));
  });
  const moveBody = z.object({ status: z.enum(['confirmed', 'shipped', 'delivered', 'cancelled']), reason: optional(300) });
  r.post('/orders/:id/status', validate({ params: id, body: moveBody }), async (req, res) => {
    res.json(orderDto(await moveOrder(me(req), idOf(req), req.body.status, req.body.reason || null)));
  });

  r.get('/stats', validate({ query: z.object({ days }) }), async (req, res) => {
    const shop = await shops.shopOf(me(req));
    if (!shop) throw notFound('Shop');
    res.json(await salesStats(res.locals.query.days, shop._id));
  });
  return r;
}

/** /admin/shops: review shops and see their products, orders and sales. */
function adminShopRoutes(mailer: Mailer) {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access', 'shops:review'));

  r.get('/', validate({ query: z.object({ status: z.enum(SHOP_STATUSES).optional(), search, ...page }) }), async (req, res) => {
    res.json(await listShops(res.locals.query, apiBaseOf(req)));
  });
  r.get('/stats', validate({ query: z.object({ days }) }), async (_req, res) => {
    res.json(await platformStats(res.locals.query.days));
  });
  r.get('/orders', validate({ query: z.object({ shopId: z.uuid().optional(), status: z.enum(ORDER_STATUSES).optional(), search, ...page }) }), async (_req, res) => {
    res.json(await listOrders(res.locals.query));
  });
  r.get('/:id', validate({ params: id, query: z.object({ days }) }), async (req, res) => {
    res.json(await shopDetail(idOf(req), res.locals.query.days, apiBaseOf(req)));
  });

  const act = (action: 'approve' | 'reject' | 'suspend') => async (req: Request, res: Response) => {
    const why = action === 'approve' ? null : (req.body.reason as string);
    const shop = await shops.reviewShop(auth(req).userId, idOf(req), action, why, mailer);
    await audit(req, { action: `shop.${action}`, targetType: 'shop', targetId: shop._id, details: { name: shop.name, ...(why ? { reason: why } : {}) } });
    res.json(shops.shopDto(shop, apiBaseOf(req)));
  };
  r.post('/:id/approve', validate({ params: id }), act('approve'));
  r.post('/:id/reject', validate({ params: id, body: reason }), act('reject'));
  r.post('/:id/suspend', validate({ params: id, body: reason }), act('suspend'));
  return r;
}
