/**
 * B62 (27 Dec 2026): a paid order no shop could take is cancelled and refunded
 * by itself, but its "Item unavailable — refund needed" notice stayed open, so
 * admins were asked for a refund already made. The same happened to a notice
 * raised earlier, for one item of an order cancelled later.
 *
 * Runs the real write-off, settle, cancel and refund code. The order and the
 * notices live in memory; only the payment provider is faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from '../services/database.service.js';
import { paymentService } from '../services/payment.service.js';
import { reallocateMissingItems } from './shopkeeper.controller.js';
import { installFakeSupabase, type Call, type Result } from '../test/fakeSupabase.js';

type Row = Record<string, any>;
const ok = (data: unknown): Result => ({ data, error: null });
const read = (row: Row, col: string) => (col.includes('->>') ? String(row[col.split('->>')[0]]?.[col.split('->>')[1]]) : row[col]);
const matches = (row: Row, c: Call) => c.filters.every(([op, col, value]) => op !== 'eq' || read(row, col as string) === value);

const PAID_ONLINE = { payment_method: 'razorpay', razorpay_payment_id: 'pay_1' };
const PAID_BY_WALLET = { payment_method: 'wallet', razorpay_payment_id: null };

function world(over: Row = {}, notices: Row[] = []) {
  const order: Row = {
    id: 'o1', order_code: 'NN1', customer_id: 'c1', status: 'pending_at_store', payment_status: 'paid',
    total_amount: 115, subtotal_amount: 100, discount_amount: 0, refunded_amount: 0,
    delivery_latitude: 22.57, delivery_longitude: 88.36, ...PAID_ONLINE, ...over,
  };
  installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'admin_notifications') {
      if (c.op === 'insert') { notices.push({ id: `n${notices.length + 1}`, ...(c.payload as Row) }); return ok(null); }
      const hit = notices.filter((n) => matches(n, c));
      if (c.op === 'update') hit.forEach((n) => Object.assign(n, c.payload));
      return ok(hit.map((n) => ({ ...n })));
    }
    if (c.table === 'customer_orders') {
      if (!matches(order, c)) return ok(c.terminal ? null : []);
      if (c.op === 'update') Object.assign(order, c.payload);
      return ok(c.terminal ? { ...order } : [{ ...order }]);
    }
    if (c.table === 'rpc:finalize_order_if_ready') return ok(false);
    if (c.table === 'rpc:cancel_customer_order') { order.status = 'order_cancelled'; return ok({ ...order, cancelled_store_ids: [] }); }
    if (c.table === 'order_items' && c.op === 'update') return ok([{ id: 'i1', product_name: 'Ghee', unit_price: 100, quantity: 1 }]);
    if (c.table === 'order_items') return ok([{ id: 'i1', product_id: null, master_product_id: null }]);
    if (c.table === 'app_users') return ok({ expo_push_token: null, email: null });
    return ok([]);
  });
  return { order, notices };
}
const itemNotice = (over: Row = {}): Row => ({
  id: 'n1', type: 'refund_required', title: 'Item unavailable — refund needed', message: 'Order NN1: ₹40.00 needs a refund.',
  data: { order_id: 'o1', item_ids: ['i9'], refund_amount: 40, refund_eligible: true, resolved: false, ...over },
});
const OPEN = { title: 'Item unavailable — refund needed', data: { resolved: false } };

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.spyOn(paymentService, 'processRefund').mockImplementation(async ({ amount }) => ({ id: 'rfnd', status: 'processed', amount: amount as number }));
});
afterEach(() => vi.restoreAllMocks());

describe('B62: no refund is asked for once the cancelled order is refunded', () => {
  it.each([['paid online', PAID_ONLINE], ['paid from the wallet', PAID_BY_WALLET]])('%s, no shop could take it', async (_name, paid) => {
    const { order, notices } = world(paid);
    await reallocateMissingItems('o1', ['i1']);
    expect(order).toMatchObject({ status: 'order_cancelled', payment_status: 'refunded', refunded_amount: 115 });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: 'Order cancelled — already refunded', data: { resolved: true, item_ids: ['i1'] } });
    expect(notices[0].message).not.toContain('needs a refund');
  });

  it('a notice raised earlier for one item closes when the order is cancelled later', async () => {
    const { notices } = world({}, [itemNotice()]);
    await databaseService.cancelOrder('o1');
    expect(notices[0].data.resolved).toBe(true);
  });

  it('the refund failed: the notice stays, and closes once an admin retries it', async () => {
    vi.mocked(paymentService.processRefund).mockRejectedValueOnce(new Error('gateway down'));
    const { order, notices } = world();
    await reallocateMissingItems('o1', ['i1']);
    expect(order).toMatchObject({ status: 'order_cancelled', payment_status: 'paid', refunded_amount: 0 });
    expect(notices[0]).toMatchObject(OPEN);

    await databaseService.refundCancelledOrder('o1');
    expect(order.refunded_amount).toBe(115);
    expect(notices[0].data.resolved).toBe(true);
  });

  it.each([
    ['another order', itemNotice({ order_id: 'o2' })],
    ['a second payment for this order', { ...itemNotice({ item_ids: [] }), title: 'Paid twice' }],
  ])('leaves the notice of %s alone', async (_name, notice) => {
    const { notices } = world({}, [notice]);
    await databaseService.cancelOrder('o1');
    expect(notices[0].title).toBe(notice.title);
    expect(notices[0].data.resolved).toBe(false);
  });
});
