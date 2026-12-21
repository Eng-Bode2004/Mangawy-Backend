// Sales numbers for the admin dashboard and the shop owner's page.
// Sales = delivered orders, counted on the day they were delivered (the cash
// changed hands). Orders = everything placed, on the day it was placed.
import { notFound } from '../../../common/errors';
import { ORDER_STATUSES, SHOP_STATUSES, Shop, ShopItem, ShopOrder, type IShop, type IShopItem, type OrderStatus, type ShopStatus } from '../Models';
import { escapeRegex, itemDto, ownerNames, shopDto } from './shops';

const DAY = 24 * 3600 * 1000;
const TZ = 'Africa/Cairo';
const round = (n: number) => Math.round(n * 100) / 100;
const cairoDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const dayOf = (field: string) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: TZ } });

/** The last `days` calendar days in Egypt, oldest first. */
function lastDays(days: number) {
  const today = Date.parse(`${cairoDay(new Date())}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * DAY).toISOString().slice(0, 10));
}

/** Delivered orders of these days (the date range first, so the index is used; then the exact Egyptian day). */
const deliveredOn = (dates: string[], shopId?: string) => ({
  ...(shopId ? { shop_id: shopId } : {}),
  status: 'delivered',
  delivered_at: { $gte: new Date(Date.parse(`${dates[0]}T00:00:00Z`) - DAY) },
  $expr: { $in: [dayOf('$delivered_at'), dates] },
});

const counts = <K extends string>(keys: readonly K[], rows: { _id: K; n: number }[]) => Object.fromEntries(keys.map((k) => [k, rows.find((r) => r._id === k)?.n ?? 0])) as Record<K, number>;

/** One shop, or every shop together. */
export async function salesStats(days: number, shopId?: string) {
  const dates = lastDays(days);
  const mine = shopId ? { shop_id: shopId } : {};
  const delivered = deliveredOn(dates, shopId);
  const soldLines = (group: Record<string, unknown>, limit: number) => [
    { $match: delivered },
    { $unwind: '$items' },
    { $group: { ...group, quantity: { $sum: '$items.quantity' }, revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } } } as any },
    { $sort: { revenue: -1 as const, _id: 1 as const } },
    { $limit: limit },
  ];

  const [placed, sold, statuses, top, categories] = await Promise.all([
    ShopOrder.aggregate<{ _id: string; n: number }>([
      { $match: { ...mine, created_at: { $gte: new Date(Date.parse(`${dates[0]}T00:00:00Z`) - DAY) } } },
      { $group: { _id: dayOf('$created_at'), n: { $sum: 1 } } },
    ]),
    ShopOrder.aggregate<{ _id: string; n: number; revenue: number }>([{ $match: delivered }, { $group: { _id: dayOf('$delivered_at'), n: { $sum: 1 }, revenue: { $sum: '$total' } } }]),
    ShopOrder.aggregate<{ _id: OrderStatus; n: number; value: number }>([{ $match: mine }, { $group: { _id: '$status', n: { $sum: 1 }, value: { $sum: '$total' } } }]),
    ShopOrder.aggregate<{ _id: string; name: string; shopId: string; shopName: string; quantity: number; revenue: number }>(
      soldLines({ _id: '$items.item_id', name: { $last: '$items.name' }, shopId: { $last: '$shop_id' }, shopName: { $last: '$shop_name' } }, 10),
    ),
    ShopOrder.aggregate<{ _id: string; quantity: number; revenue: number }>(soldLines({ _id: '$items.category' }, 20)),
  ]);

  const series = dates.map((date) => {
    const s = sold.find((r) => r._id === date);
    return { date, orders: placed.find((r) => r._id === date)?.n ?? 0, delivered: s?.n ?? 0, revenue: round(s?.revenue ?? 0) };
  });
  const sum = (k: 'orders' | 'delivered' | 'revenue') => round(series.reduce((t, d) => t + d[k], 0));
  const period = { orders: sum('orders'), delivered: sum('delivered'), revenue: sum('revenue') };
  const byStatus = counts(ORDER_STATUSES, statuses);
  const valueOf = (...of: OrderStatus[]) => round(statuses.filter((s) => of.includes(s._id)).reduce((t, s) => t + s.value, 0));
  const finished = byStatus.delivered + byStatus.cancelled;
  return {
    days,
    period: { ...period, averageOrder: period.delivered ? round(period.revenue / period.delivered) : 0 },
    allTime: { delivered: byStatus.delivered, revenue: valueOf('delivered') },
    /** Orders on their way to being paid. */
    open: { orders: byStatus.new + byStatus.confirmed + byStatus.shipped, value: valueOf('new', 'confirmed', 'shipped') },
    /** Of the orders that ended, how many were cancelled (0–100); null before any ended. */
    cancelRate: finished ? Math.round((byStatus.cancelled / finished) * 100) : null,
    ordersByStatus: byStatus,
    series,
    topProducts: top.map((p) => ({ itemId: p._id, name: p.name, shopId: p.shopId, shopName: p.shopName, quantity: p.quantity, revenue: round(p.revenue) })),
    categories: categories.map((c) => ({ category: c._id, quantity: c.quantity, revenue: round(c.revenue) })),
  };
}

/** Product and all-time sales totals per shop. */
async function totalsOf(shopIds: string[]) {
  const [items, orders] = await Promise.all([
    ShopItem.aggregate<{ _id: string; n: number; active: number; soldOut: number }>([
      { $match: { shop_id: { $in: shopIds } } },
      { $group: { _id: '$shop_id', n: { $sum: 1 }, active: { $sum: { $cond: ['$active', 1, 0] } }, soldOut: { $sum: { $cond: [{ $lte: ['$stock', 0] }, 1, 0] } } } },
    ]),
    ShopOrder.aggregate<{ _id: string; n: number; delivered: number; revenue: number }>([
      { $match: { shop_id: { $in: shopIds } } },
      {
        $group: {
          _id: '$shop_id',
          n: { $sum: 1 },
          delivered: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] } },
          revenue: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, '$total', 0] } },
        },
      },
    ]),
  ]);
  return (id: string) => {
    const i = items.find((x) => x._id === id);
    const o = orders.find((x) => x._id === id);
    return { products: i?.n ?? 0, activeProducts: i?.active ?? 0, soldOut: i?.soldOut ?? 0, orders: o?.n ?? 0, delivered: o?.delivered ?? 0, revenue: round(o?.revenue ?? 0) };
  };
}

/** Every shop together: the Shops page of the dashboard. */
export async function platformStats(days: number) {
  const [sales, shops, products, active, soldOut, best] = await Promise.all([
    salesStats(days),
    Shop.aggregate<{ _id: ShopStatus; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ShopItem.countDocuments(),
    ShopItem.countDocuments({ active: true }),
    ShopItem.countDocuments({ stock: { $lte: 0 } }),
    ShopOrder.aggregate<{ _id: string; name: string; n: number; revenue: number }>([
      { $match: deliveredOn(lastDays(days)) },
      { $sort: { delivered_at: 1 } },
      { $group: { _id: '$shop_id', name: { $last: '$shop_name' }, n: { $sum: 1 }, revenue: { $sum: '$total' } } },
      { $sort: { revenue: -1, _id: 1 } },
      { $limit: 10 },
    ]),
  ]);
  return {
    ...sales,
    shops: counts(SHOP_STATUSES, shops),
    products: { total: products, active, soldOut },
    topShops: best.map((s) => ({ shopId: s._id, name: s.name, orders: s.n, revenue: round(s.revenue) })),
  };
}

export async function listShops(q: { status?: ShopStatus; search?: string; page: number; limit: number }, base: string) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.search) {
    const re = new RegExp(escapeRegex(q.search), 'i');
    filter.$or = [{ name: re }, { city: re }, { phone: re }, { registration: re }];
  }
  const waiting = { $eq: ['$status', 'pending'] };
  const [total, found] = await Promise.all([
    Shop.countDocuments(filter),
    // Shops waiting for a review first (longest wait on top), then the newest.
    Shop.aggregate<{ _id: string }>([
      { $match: filter },
      { $set: { group: { $cond: [waiting, 0, 1] }, order: { $cond: [waiting, { $toLong: '$submitted_at' }, { $multiply: [{ $toLong: '$created_at' }, -1] }] } } },
      { $sort: { group: 1, order: 1, _id: 1 } },
      { $skip: (q.page - 1) * q.limit },
      { $limit: q.limit },
      { $project: { _id: 1 } },
    ]),
  ]);
  const ids = found.map((s) => s._id);
  const rows = await Shop.find({ _id: { $in: ids } }).lean<IShop[]>();
  const [owners, totals] = await Promise.all([ownerNames(rows.map((s) => s.owner_id)), totalsOf(ids)]);
  const items = ids.flatMap((id) => {
    const s = rows.find((r) => r._id === id);
    return s ? [{ ...shopDto(s, base), owner: owners.get(s.owner_id) ?? null, totals: totals(id) }] : [];
  });
  return { items, total, page: q.page, limit: q.limit };
}

/** One shop with its owner, every product (and how much of it was sold) and its sales. */
export async function shopDetail(id: string, days: number, base: string) {
  const shop = await Shop.findById(id).lean<IShop>();
  if (!shop) throw notFound('Shop');
  const [owners, totals, stats, items, sold] = await Promise.all([
    ownerNames([shop.owner_id]),
    totalsOf([id]),
    salesStats(days, id),
    ShopItem.find({ shop_id: id }).sort({ created_at: -1 }).lean<IShopItem[]>(),
    ShopOrder.aggregate<{ _id: string; quantity: number; revenue: number }>([
      { $match: { shop_id: id, status: 'delivered' } },
      { $unwind: '$items' },
      { $group: { _id: '$items.item_id', quantity: { $sum: '$items.quantity' }, revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } } } },
    ]),
  ]);
  return {
    shop: { ...shopDto(shop, base), owner: owners.get(shop.owner_id) ?? null, totals: totals(id) },
    items: items.map((i) => {
      const s = sold.find((x) => x._id === i._id);
      return { ...itemDto(i, base), sold: s?.quantity ?? 0, revenue: round(s?.revenue ?? 0) };
    }),
    stats,
  };
}
