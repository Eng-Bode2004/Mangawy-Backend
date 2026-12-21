// Orders: a customer orders on the website and pays the shop in cash on
// delivery. Stock is taken when the order is placed and returned if cancelled.
import type { QueryFilter } from 'mongoose';
import { AppError, duplicateKeyField, notFound } from '../../../common/errors';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { Shop, ShopItem, ShopOrder, type IOrderLine, type IShop, type IShopItem, type IShopOrder, type OrderStatus } from '../Models';
import { escapeRegex, mailOwner, shopOf } from './shops';

export interface OrderInput {
  items: { itemId: string; quantity: number }[];
  name: string;
  phone: string;
  city: string;
  address: string;
  note?: string | null;
}

export const orderDto = (o: IShopOrder) => ({
  id: o._id,
  number: o.number,
  shopId: o.shop_id,
  shopName: o.shop_name,
  customer: { name: o.customer_name, phone: o.customer_phone, city: o.customer_city, address: o.customer_address },
  note: o.note ?? undefined,
  items: o.items.map((l) => ({ itemId: l.item_id, name: l.name, category: l.category, price: l.price, quantity: l.quantity })),
  total: o.total,
  status: o.status,
  cancelledBy: o.cancelled_by ?? undefined,
  cancelReason: o.cancel_reason ?? undefined,
  createdAt: o.created_at.getTime(),
  confirmedAt: o.confirmed_at?.getTime(),
  shippedAt: o.shipped_at?.getTime(),
  deliveredAt: o.delivered_at?.getTime(),
  cancelledAt: o.cancelled_at?.getTime(),
});

/** Six letters and digits without the ones people mix up (0/O, 1/I/L). */
function orderNumber() {
  const letters = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  return `MG-${[...crypto.getRandomValues(new Uint8Array(6))].map((b) => letters[b % letters.length]).join('')}`;
}

const giveBack = (lines: { item_id: string; quantity: number }[]) => Promise.all(lines.map((l) => ShopItem.updateOne({ _id: l.item_id }, { $inc: { stock: l.quantity } })));

export async function placeOrder(customerId: string, input: OrderInput, mailer: Mailer) {
  const wanted = new Map<string, number>();
  for (const i of input.items) wanted.set(i.itemId, (wanted.get(i.itemId) ?? 0) + i.quantity);
  const items = await ShopItem.find({ _id: { $in: [...wanted.keys()] }, active: true }).lean<IShopItem[]>();
  if (items.length !== wanted.size) throw notFound('Product');
  if (new Set(items.map((i) => i.shop_id)).size > 1) throw new AppError('VALIDATION_FAILED', 'Order from one shop at a time.', { field: 'items' });
  const shop = await Shop.findOne({ _id: items[0]!.shop_id, status: 'verified' }).lean<IShop>();
  if (!shop) throw notFound('Product');
  if (shop.owner_id === customerId) throw new AppError('FORBIDDEN', 'You can’t order from your own shop.', { details: { reason: 'OWN_SHOP' } });

  // Each product is taken only if enough is left, so two people can never buy the last one.
  const taken: IOrderLine[] = [];
  try {
    for (const i of items) {
      const quantity = wanted.get(i._id)!;
      const got = await ShopItem.findOneAndUpdate({ _id: i._id, active: true, stock: { $gte: quantity } }, { $inc: { stock: -quantity } }, { returnDocument: 'after' }).lean<IShopItem>();
      if (!got) throw new AppError('CONFLICT', `There isn’t enough of “${i.name}” left.`, { field: 'quantity', details: { reason: 'OUT_OF_STOCK', itemId: i._id } });
      taken.push({ item_id: i._id, name: got.name, category: got.category, price: got.price, quantity });
    }
    const total = Math.round(taken.reduce((s, l) => s + l.price * l.quantity, 0) * 100) / 100;
    const doc = {
      shop_id: shop._id,
      shop_name: shop.name,
      customer_id: customerId,
      customer_name: input.name,
      customer_phone: input.phone,
      customer_city: input.city,
      customer_address: input.address,
      note: input.note || null,
      items: taken,
      total,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const order = (await ShopOrder.create({ ...doc, number: orderNumber() })).toObject() as IShopOrder;
        const lines = taken.map((l) => `${l.quantity} × ${l.name}`).join('\n');
        void mailOwner(shop, 'SHOP_ORDER', mailer, `${order.number}\n${lines}\n${total} EGP`);
        return order;
      } catch (e) {
        if (attempt < 4 && duplicateKeyField(e) === 'number') continue;
        throw e;
      }
    }
  } catch (e) {
    await giveBack(taken);
    throw e;
  }
}

/** Cancels an order that is still in one of `from`, and returns its products to stock (once, even if two people cancel together). */
export async function cancelOrder(filter: QueryFilter<IShopOrder>, from: OrderStatus[], by: 'customer' | 'shop', reason: string | null) {
  const order = await ShopOrder.findOneAndUpdate(
    { ...filter, status: { $in: from } },
    { $set: { status: 'cancelled', cancelled_by: by, cancel_reason: reason, cancelled_at: new Date() } },
    { returnDocument: 'after' },
  ).lean<IShopOrder>();
  if (order) await giveBack(order.items);
  return order;
}

async function missing(filter: QueryFilter<IShopOrder>): Promise<never> {
  const now = await ShopOrder.findOne(filter, { status: 1 }).lean();
  if (!now) throw notFound('Order');
  throw new AppError('CONFLICT', `This order is ${now.status} now.`, { details: { status: now.status } });
}

export const customerOrders = (customerId: string) => ShopOrder.find({ customer_id: customerId }).sort({ created_at: -1 }).limit(100).lean<IShopOrder[]>();

/** Customers can cancel until the shop confirms. */
export async function cancelByCustomer(customerId: string, orderId: string) {
  const mine = { _id: orderId, customer_id: customerId };
  return (await cancelOrder(mine, ['new'], 'customer', null)) ?? missing(mine);
}

const NEXT: Record<'confirmed' | 'shipped' | 'delivered', { from: OrderStatus[]; at: string }> = {
  confirmed: { from: ['new'], at: 'confirmed_at' },
  shipped: { from: ['confirmed'], at: 'shipped_at' },
  // Shops that hand orders over themselves can skip "shipped".
  delivered: { from: ['confirmed', 'shipped'], at: 'delivered_at' },
};

export async function moveOrder(ownerId: string, orderId: string, status: Exclude<OrderStatus, 'new'>, reason: string | null) {
  const shop = await shopOf(ownerId);
  if (!shop) throw notFound('Order');
  const mine = { _id: orderId, shop_id: shop._id };
  if (status === 'cancelled') return (await cancelOrder(mine, ['new', 'confirmed', 'shipped'], 'shop', reason)) ?? missing(mine);
  const step = NEXT[status];
  const order = await ShopOrder.findOneAndUpdate({ ...mine, status: { $in: step.from } }, { $set: { status, [step.at]: new Date() } }, { returnDocument: 'after' }).lean<IShopOrder>();
  return order ?? missing(mine);
}

export async function listOrders(q: { shopId?: string; status?: OrderStatus; search?: string; page: number; limit: number }) {
  const filter: QueryFilter<IShopOrder> = {};
  if (q.shopId) filter.shop_id = q.shopId;
  if (q.status) filter.status = q.status;
  if (q.search) {
    const re = new RegExp(escapeRegex(q.search), 'i');
    filter.$or = [{ number: re }, { shop_name: re }, { customer_name: re }, { customer_phone: re }, { 'items.name': re }];
  }
  const [total, rows] = await Promise.all([
    ShopOrder.countDocuments(filter),
    ShopOrder.find(filter).sort({ created_at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<IShopOrder[]>(),
  ]);
  return { items: rows.map(orderDto), total, page: q.page, limit: q.limit };
}
