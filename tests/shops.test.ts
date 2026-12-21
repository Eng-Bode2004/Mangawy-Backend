// Shops end to end: a merchant opens one, an admin approves it, a customer
// orders, and the sales show up in the admin's numbers.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity } from '../Modules/Identity_Services';
import { AdminAuditLog } from '../Modules/Identity_Services/Models';
import { MediaAsset } from '../Modules/Media_Services/Models';
import { Shop, ShopItem, ShopOrder, shopModels } from '../Modules/Shop_Services/Models';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let mediaRoot = '';
const mailer = new MemoryMailer();
const PASSWORD = 'correct-horse-1';
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

type Json = any;
async function api(method: string, url: string, body?: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`${base}/api/v1${url}`, {
    method,
    headers: { 'content-type': raw ? 'image/png' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : raw ? new Uint8Array(body as Buffer) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

const account = async (username: string, accountType = 'USER') => {
  const r = await api('POST', '/auth/register', { username, email: `${username}@example.com`, password: PASSWORD, accountType });
  expect(r.status).toBe(201);
  return { id: r.body.me.user.id as string, token: r.body.accessToken as string };
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
};
const picture = async (token: string) => (await api('POST', '/merchant/images', PNG, token)).body.url as string;

const shopInput = { name: 'Neon Figures', tagline: 'Figures', description: 'Hand-picked anime figures, shipped across Egypt.', categories: ['figures'], city: 'Cairo', address: '1 Tahrir St', phone: '+20 100 000 0000', registration: 'CR-12345' };
const itemInput = { name: 'Zoro figure', description: 'Three swords', price: 250.5, stock: 5, category: 'figures', active: true };
const delivery = { name: 'Mona', phone: '01000000000', city: 'Giza', address: '5 Haram street' };

let admin = '';
let merchant: { id: string; token: string };
let fan: { id: string; token: string };
let shopId = '';
let itemId = '';

/** A second, approved shop with one product. */
async function openShop(username: string, stock = 3) {
  const m = await account(username, 'MERCHANT');
  const shop = await api('POST', '/merchant/shop', { ...shopInput, name: `Shop of ${username}` }, m.token);
  expect((await api('POST', `/admin/shops/${shop.body.id}/approve`, undefined, admin)).status).toBe(200);
  const item = await api('POST', '/merchant/items', { ...itemInput, stock, images: [await picture(m.token)] }, m.token);
  expect(item.status).toBe(201);
  return { ...m, shopId: shop.body.id as string, itemId: item.body.id as string };
}

beforeAll(async () => {
  mediaRoot = await mkdtemp(path.join(tmpdir(), 'mangawy-shops-'));
  (env.streaming as { mediaRoot: string }).mediaRoot = mediaRoot;
  // Never the real bucket from .env.
  Object.assign(env.storage, { bucket: '', accessKeyId: '', secretAccessKey: '' });
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('mangawy_shops_test'));
  await initIdentity();
  await Promise.all(shopModels.map((m) => (m as { syncIndexes(): Promise<unknown> }).syncIndexes()));
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  await account('shop_boss');
  await initIdentity({ bootstrapAdminEmail: 'shop_boss@example.com' });
  const step = await api('POST', '/admin/auth/login', { email: 'shop_boss@example.com', password: PASSWORD });
  admin = (await api('POST', '/admin/auth/verify-code', { challengeToken: step.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code! })).body.accessToken;
  merchant = await account('merchant_one', 'MERCHANT');
  fan = await account('fan_one');
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(mediaRoot, { recursive: true, force: true });
});

describe('opening a shop', () => {
  test('only shop owners can, and any account can become one', async () => {
    const other = await account('late_owner');
    expect((await api('POST', '/merchant/shop', shopInput, other.token)).status).toBe(403);
    expect((await api('POST', '/merchant/join', undefined, other.token)).status).toBe(200);
    expect((await api('GET', '/merchant/shop', undefined, other.token)).status).toBe(404);
    expect((await api('GET', '/me', undefined, other.token)).body.roles).toEqual(['MERCHANT', 'USER']);
  });

  test('waits for an admin, hidden from fans, and cannot add products yet', async () => {
    const logo = await picture(merchant.token);
    const r = await api('POST', '/merchant/shop', { ...shopInput, logo }, merchant.token);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'pending', name: 'Neon Figures', logo });
    shopId = r.body.id;
    expect((await api('GET', '/shops')).body).toEqual([]);
    expect((await api('GET', `/shops/${shopId}`)).status).toBe(404);
    expect((await api('POST', '/merchant/items', { ...itemInput, images: [await picture(merchant.token)] }, merchant.token)).body.error.details.reason).toBe('SHOP_NOT_VERIFIED');
    expect((await api('POST', '/merchant/shop', shopInput, merchant.token)).status).toBe(409);
  });

  test('pictures: real images only, shown to any site, and only your own', async () => {
    const url = await picture(merchant.token);
    const img = await fetch(url);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await api('POST', '/merchant/images', Buffer.from('<svg onload=alert(1)>'), merchant.token)).status).toBe(400);
    expect((await api('POST', '/merchant/images', Buffer.alloc(3 * 1024 * 1024 + 1), merchant.token)).status).toBe(400);
    const thief = await account('picture_thief', 'MERCHANT');
    expect((await api('POST', '/merchant/shop', { ...shopInput, logo: url }, thief.token)).body.error.field).toBe('logo');
    expect((await api('POST', '/merchant/shop', { ...shopInput, logo: 'https://evil.example/x.png' }, thief.token)).status).toBe(400);
  });

  test('fans and shop owners cannot use the admin side', async () => {
    for (const token of [fan.token, merchant.token, undefined]) {
      expect((await api('GET', '/admin/shops', undefined, token)).status).toBeGreaterThanOrEqual(401);
      expect((await api('POST', `/admin/shops/${shopId}/approve`, undefined, token)).status).toBeGreaterThanOrEqual(401);
    }
    expect((await Shop.findById(shopId))!.status).toBe('pending');
  });

  test('admin rejects with a reason, the owner fixes it, admin approves', async () => {
    expect((await api('GET', '/admin/shops?status=pending', undefined, admin)).body.items[0]).toMatchObject({ id: shopId, registration: 'CR-12345', owner: { username: 'merchant_one' }, totals: { products: 0 } });
    expect((await api('POST', `/admin/shops/${shopId}/reject`, { reason: 'no' }, admin)).status).toBe(400);
    expect((await api('POST', `/admin/shops/${shopId}/reject`, { reason: 'Registration number not found' }, admin)).body.status).toBe('rejected');
    await until(() => mailer.last('SHOP_REJECTED')?.to === 'merchant_one@example.com');
    expect(mailer.last('SHOP_REJECTED')!.text).toContain('Registration number not found');
    expect((await api('GET', '/merchant/shop', undefined, merchant.token)).body.rejectionReason).toBe('Registration number not found');

    expect((await api('POST', '/merchant/shop', { ...shopInput, registration: 'CR-99999' }, merchant.token)).body).toMatchObject({ id: shopId, status: 'pending' });
    expect((await api('POST', `/admin/shops/${shopId}/approve`, undefined, admin)).body.status).toBe('verified');
    await until(() => !!mailer.last('SHOP_APPROVED'));
    expect(await AdminAuditLog.countDocuments({ target_id: shopId, action: /^shop\./ })).toBe(2);
    const listed = (await api('GET', '/shops')).body;
    expect(listed).toHaveLength(1);
    expect(listed[0].registration).toBeUndefined();
    expect(listed[0].ownerId).toBeUndefined();
  });
});

describe('products', () => {
  test('appear in the storefront, by title and by search, unless hidden', async () => {
    const images = [await picture(merchant.token)];
    const r = await api('POST', '/merchant/items', { ...itemInput, images, animeId: 'op-tv' }, merchant.token);
    expect(r.status).toBe(201);
    itemId = r.body.id;
    const hidden = await api('POST', '/merchant/items', { ...itemInput, name: 'Hidden one', images: [await picture(merchant.token)], active: false }, merchant.token);
    for (const q of ['', '?animeId=op-tv', '?search=ZORO', '?search=neon', '?category=figures', `?shopId=${shopId}`]) {
      expect((await api('GET', `/items${q}`)).body.map((i: Json) => i.id)).toEqual([itemId]);
    }
    expect((await api('GET', '/items?animeId=other')).body).toEqual([]);
    expect((await api('GET', `/items/${hidden.body.id}`)).status).toBe(404);
    expect((await api('GET', `/items/${itemId}`)).body).toMatchObject({ item: { price: 250.5, images }, shop: { name: 'Neon Figures' } });
    // Deleting a product deletes its picture.
    const before = await MediaAsset.countDocuments();
    expect((await api('DELETE', `/merchant/items/${hidden.body.id}`, undefined, merchant.token)).status).toBe(200);
    expect(await MediaAsset.countDocuments()).toBe(before - 1);
  });

  test('another shop cannot touch them', async () => {
    const other = await openShop('rival');
    expect((await api('PUT', `/merchant/items/${itemId}`, { ...itemInput, price: 1, images: [await picture(other.token)] }, other.token)).status).toBe(404);
    expect((await api('DELETE', `/merchant/items/${itemId}`, undefined, other.token)).status).toBe(404);
    expect((await ShopItem.findById(itemId))!.price).toBe(250.5);
  });
});

describe('orders', () => {
  const order = (quantity: number, token = fan.token, extra: Json = {}) => api('POST', '/orders', { items: [{ itemId, quantity }], ...delivery, ...extra }, token);
  const stock = async () => (await ShopItem.findById(itemId))!.stock;

  test('the price comes from the server, stock goes down, the owner gets an email', async () => {
    const r = await order(2, fan.token, { total: 1, price: 1 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'new', total: 501, shopName: 'Neon Figures', items: [{ name: 'Zoro figure', quantity: 2, price: 250.5 }] });
    expect(r.body.number).toMatch(/^MG-[2-9A-Z]{6}$/);
    expect(await stock()).toBe(3);
    await until(() => mailer.last('SHOP_ORDER')?.to === 'merchant_one@example.com');
    // The customer's address stays on the website.
    expect(mailer.last('SHOP_ORDER')!.html).not.toContain('Haram');
  });

  test('refused: signed out, your own shop, two shops at once, more than is left', async () => {
    expect((await api('POST', '/orders', { items: [{ itemId, quantity: 1 }], ...delivery })).status).toBe(401);
    expect((await order(1, merchant.token)).body.error.details.reason).toBe('OWN_SHOP');
    const second = await openShop('second_shop');
    expect((await api('POST', '/orders', { items: [{ itemId, quantity: 1 }, { itemId: second.itemId, quantity: 1 }], ...delivery }, fan.token)).status).toBe(400);
    expect((await order(4)).body.error.details.reason).toBe('OUT_OF_STOCK');
    expect((await api('POST', '/orders', { items: [{ itemId, quantity: 2 }, { itemId, quantity: 2 }], ...delivery }, fan.token)).status).toBe(409);
    expect(await stock()).toBe(3);
  });

  test('two people cannot buy the last one', async () => {
    const small = await openShop('last_one', 1);
    const results = await Promise.all(Array.from({ length: 6 }, () => api('POST', '/orders', { items: [{ itemId: small.itemId, quantity: 1 }], ...delivery }, fan.token)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    expect((await ShopItem.findById(small.itemId))!.stock).toBe(0);
  });

  test('cancelling returns the stock once; the customer cannot cancel after the shop confirms', async () => {
    const a = (await order(1)).body.id;
    expect(await stock()).toBe(2);
    const both = await Promise.all([api('POST', `/orders/${a}/cancel`, undefined, fan.token), api('POST', `/merchant/orders/${a}/status`, { status: 'cancelled' }, merchant.token)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock()).toBe(3);

    const b = (await order(1)).body.id;
    expect((await api('POST', `/merchant/orders/${b}/status`, { status: 'confirmed' }, merchant.token)).body.status).toBe('confirmed');
    expect((await api('POST', `/orders/${b}/cancel`, undefined, fan.token)).status).toBe(409);
    expect((await api('POST', `/merchant/orders/${b}/status`, { status: 'cancelled', reason: 'Broken in the box' }, merchant.token)).body).toMatchObject({ status: 'cancelled', cancelledBy: 'shop' });
    expect(await stock()).toBe(3);
  });

  test('people only reach their own orders', async () => {
    const id = (await api('GET', '/orders', undefined, fan.token)).body.items.at(-1).id;
    const stranger = await account('stranger');
    expect((await api('GET', '/orders', undefined, stranger.token)).body.items).toEqual([]);
    expect((await api('POST', `/orders/${id}/cancel`, undefined, stranger.token)).status).toBe(404);
    const rival = await api('POST', '/auth/login', { email: 'rival@example.com', password: PASSWORD });
    expect((await api('POST', `/merchant/orders/${id}/status`, { status: 'confirmed' }, rival.body.accessToken)).status).toBe(404);
    expect((await api('GET', '/merchant/orders', undefined, rival.body.accessToken)).body.total).toBe(0);
  });

  test('steps go in order', async () => {
    const id = (await api('GET', '/merchant/orders?status=new', undefined, merchant.token)).body.items[0].id;
    const move = async (status: string) => (await api('POST', `/merchant/orders/${id}/status`, { status }, merchant.token)).status;
    expect(await move('delivered')).toBe(409);
    expect(await move('confirmed')).toBe(200);
    expect(await move('shipped')).toBe(200);
    expect(await move('delivered')).toBe(200);
    expect(await move('cancelled')).toBe(409);
  });
});

describe('sales numbers', () => {
  test('count delivered orders as sales, for the admin and the owner', async () => {
    const s = (await api('GET', '/admin/shops/stats?days=7', undefined, admin)).body;
    expect(s.period).toMatchObject({ delivered: 1, revenue: 501, averageOrder: 501 });
    expect(s.series).toHaveLength(7);
    expect(s.series.at(-1)).toMatchObject({ delivered: 1, revenue: 501 });
    expect(s.topShops).toEqual([{ shopId, name: 'Neon Figures', orders: 1, revenue: 501 }]);
    expect(s.topProducts).toMatchObject([{ itemId, name: 'Zoro figure', quantity: 2, revenue: 501 }]);
    expect(s.categories).toEqual([{ category: 'figures', quantity: 2, revenue: 501 }]);
    expect(s.shops.verified).toBe(4);
    // One open order (the "last one" shop), two cancelled of three finished.
    expect(s.open).toEqual({ orders: 1, value: 250.5 });
    expect(s.cancelRate).toBe(67);

    const d = (await api('GET', `/admin/shops/${shopId}`, undefined, admin)).body;
    expect(d.shop.totals).toMatchObject({ products: 1, orders: 3, delivered: 1, revenue: 501 });
    expect(d.items).toMatchObject([{ id: itemId, sold: 2, revenue: 501, stock: 3 }]);
    expect(d.stats.period.revenue).toBe(501);
    expect((await api('GET', '/merchant/stats', undefined, merchant.token)).body.allTime).toEqual({ delivered: 1, revenue: 501 });

    expect((await api('GET', '/admin/shops/orders?search=mona', undefined, admin)).body.total).toBe(4);
    expect((await api('GET', `/admin/shops/orders?shopId=${shopId}&status=delivered`, undefined, admin)).body.items[0]).toMatchObject({ total: 501, customer: { phone: '01000000000' } });
  });

  test('an old sale leaves the period but stays in the all-time total', async () => {
    await ShopOrder.updateOne({ shop_id: shopId, status: 'delivered' }, { $set: { delivered_at: new Date(Date.now() - 20 * 24 * 3600_000) } });
    expect((await api('GET', `/admin/shops/${shopId}?days=7`, undefined, admin)).body.stats).toMatchObject({ period: { revenue: 0 }, allTime: { revenue: 501 } });
    expect((await api('GET', `/admin/shops/${shopId}?days=30`, undefined, admin)).body.stats.period.revenue).toBe(501);
  });
});

describe('suspending and deleting', () => {
  test('a suspended shop disappears and takes no orders, but finishes the ones it has', async () => {
    const open = await api('POST', '/orders', { items: [{ itemId, quantity: 1 }], ...delivery }, fan.token);
    expect((await api('POST', `/admin/shops/${shopId}/suspend`, { reason: 'Customer complaints' }, admin)).body.status).toBe('suspended');
    expect((await api('GET', `/items/${itemId}`)).status).toBe(404);
    expect((await api('POST', '/orders', { items: [{ itemId, quantity: 1 }], ...delivery }, fan.token)).status).toBe(404);
    expect((await api('PUT', '/merchant/shop', shopInput, merchant.token)).status).toBe(403);
    expect((await api('POST', '/merchant/shop', shopInput, merchant.token)).status).toBe(409);
    expect((await api('POST', `/merchant/orders/${open.body.id}/status`, { status: 'confirmed' }, merchant.token)).status).toBe(200);
    expect((await api('POST', `/admin/shops/${shopId}/approve`, undefined, admin)).body.status).toBe('verified');
  });

  test('a new name goes back to review', async () => {
    expect((await api('PUT', '/merchant/shop', { ...shopInput, registration: 'CR-99999', tagline: 'New line' }, merchant.token)).body.status).toBe('verified');
    expect((await api('PUT', '/merchant/shop', { ...shopInput, registration: 'CR-99999', name: 'Other name' }, merchant.token)).body.status).toBe('pending');
    await api('POST', `/admin/shops/${shopId}/approve`, undefined, admin);
  });

  test('deleting a customer keeps the sale without their details and frees reserved stock', async () => {
    const buyer = await account('leaving_fan');
    const before = (await ShopItem.findById(itemId))!.stock;
    const o = await api('POST', '/orders', { items: [{ itemId, quantity: 1 }], ...delivery }, buyer.token);
    expect((await api('DELETE', `/admin/users/${buyer.id}`, undefined, admin)).status).toBe(200);
    expect((await ShopItem.findById(itemId))!.stock).toBe(before);
    expect(await ShopOrder.findById(o.body.id).lean()).toMatchObject({ status: 'cancelled', customer_id: null, customer_phone: '', customer_address: '' });
  });

  test('deleting the owner removes the shop, products and pictures; sales stay counted', async () => {
    const r = await api('DELETE', `/admin/users/${merchant.id}`, undefined, admin);
    expect(r.body.removed).toMatchObject({ Shop: 1, ShopItem: 1 });
    expect(await Shop.exists({ _id: shopId })).toBeNull();
    expect(await ShopItem.countDocuments({ shop_id: shopId })).toBe(0);
    expect(await MediaAsset.countDocuments({ storage_key: { $regex: `^shops/${merchant.id}/` } })).toBe(0);
    expect(await readdir(path.join(mediaRoot, 'shops', merchant.id))).toEqual([]);
    expect((await api('GET', '/admin/shops/stats?days=30', undefined, admin)).body.allTime.revenue).toBe(501);
    // The same email can open a shop again.
    expect((await api('POST', '/merchant/shop', shopInput, (await account('merchant_one', 'MERCHANT')).token)).status).toBe(201);
  });
});
