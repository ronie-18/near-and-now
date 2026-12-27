/**
 * Bugs found 27 Dec 2026, around extra items paid online after ordering:
 *  B64 one dropped from a cash order was "taken off the bill", but only the
 *      cash part can shrink: the rest stayed with us and nobody was told;
 *  B65 a refund that failed was only in the server log, and asking again
 *      answered "has been refunded";
 *  B66 shops read "cancelled by the customer" whoever cancelled;
 *  B67 closing the payment sheet blocked paying for the rest of the window.
 *
 * The real controllers and services run; the database rows live in memory and
 * only the payment provider is faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from '../services/database.service.js';
import { paymentService } from '../services/payment.service.js';
import { owedAfterBillDrop } from '../services/addOnRefunds.js';
import { cashToCollect } from './deliveryPartner.controller.js';
import { createAdditionPayment, verifyAdditionPayment } from './orderAdditions.controller.js';
import { OrdersController } from './orders.controller.js';
import { PaymentController } from './payment.controller.js';
import { cancelIfPaymentAbandoned, reallocateMissingItems } from './shopkeeper.controller.js';
import { installFakeSupabase, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

type Row = Record<string, any>;
const ok = (data: unknown): Result => ({ data, error: null });
const read = (row: Row, col: string) => (col.includes('->>') ? String(row[col.split('->>')[0]]?.[col.split('->>')[1]]) : row[col]);
const matches = (row: Row, c: Call) =>
  c.filters.every(([op, col, value]) => op !== 'eq' || String(col).includes('.') || read(row, col as string) === value);

/** One cash order: ₹50 of rice (i1) + ₹15 of fees, plus whatever add-ons are given. */
function world(opts: { order?: Row; addOns?: Row[]; dropped?: Row; applyFails?: boolean } = {}) {
  const addOns = opts.addOns ?? [];
  const extras = addOns.filter((a) => a.status === 'paid').reduce((s, a) => s + a.subtotal_amount, 0);
  const order: Row = {
    id: 'o1', order_code: 'NN1', customer_id: 'c1', status: 'store_accepted', payment_method: 'cod', payment_status: 'pending',
    razorpay_payment_id: null, subtotal_amount: 50 + extras, total_amount: 65 + extras, discount_amount: 0, refunded_amount: 0,
    placed_at: new Date().toISOString(), delivery_latitude: 22.57, delivery_longitude: 88.36, notes: null, ...opts.order,
  };
  const notices: Row[] = [];
  const tables: Record<string, Row[]> = { customer_orders: [order], order_addition_requests: addOns, admin_notifications: notices };
  const fake = installFakeSupabase(supabaseAdmin, (c) => {
    const rows = tables[c.table];
    if (rows) {
      if (c.op === 'insert' || c.op === 'upsert') {
        const row: Row = { id: `${c.table}-${rows.length + 1}`, status: 'pending', ...(c.payload as Row) };
        if (rows.some((r) => r.id === row.id)) return ok(null);
        if (c.table === 'admin_notifications') delete row.status;
        rows.push(row);
        return ok(c.terminal ? { ...row } : [{ ...row }]);
      }
      const hit = rows.filter((r) => matches(r, c));
      if (c.op === 'update') hit.forEach((r) => Object.assign(r, c.payload));
      const out = hit.map((r) => ({ ...r, customer_orders: { customer_id: 'c1' } }));
      return ok(c.terminal ? out[0] ?? null : out);
    }
    if (c.table === 'rpc:finalize_order_if_ready') return ok(true);
    if (c.table === 'rpc:cancel_customer_order') { order.status = 'order_cancelled'; return ok({ ...order, cancelled_store_ids: ['s1'] }); }
    if (c.table === 'rpc:apply_order_addition_request') return { data: null, error: { message: 'ADDITION_ORDER_NOT_OPEN:ready_for_pickup' } };
    if (c.table === 'order_items' && c.op === 'update') return ok([opts.dropped]);
    if (c.table === 'order_items' && c.filters.some(([, col]) => col === 'customer_order_id')) return ok([{ id: 'i1' }]);
    if (c.table === 'order_items') return ok([{ id: 'i2', product_id: null, master_product_id: null }]);
    if (c.table === 'order_store_offers') return ok([{ store_id: 's1', status: 'pending' }]);
    if (c.table === 'products') return ok([{ master_product_id: 'ghee' }, { master_product_id: 'oil' }]);
    if (c.table === 'master_products') {
      return ok([['ghee', 500], ['oil', 200]].map(([id, price]) => ({ id, name: id, unit: '1 L', discounted_price: price, is_loose: false, min_quantity: 1, max_quantity: 10, is_active: true })));
    }
    return ok(c.terminal ? null : []);
  });
  return { order, addOns, notices, fake };
}
const paidAddOn = (amount: number, id = 'a1') => ({ id, customer_order_id: 'o1', status: 'paid', subtotal_amount: amount, razorpay_payment_id: `pay_${id}`, razorpay_order_id: `rzp_${id}` });
const ghee = { id: 'i2', product_name: 'Ghee', unit_price: 500, quantity: 1 };

let refund: ReturnType<typeof vi.spyOn>;
const refunds = () => refund.mock.calls.map(([p]: any) => [p.paymentId, p.amount]);
async function pressRefund(notice: Row) {
  const res = mockRes();
  await new PaymentController().resolveItemRefund({ params: { notificationId: notice.id } } as never, res as never);
  return res;
}

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  refund = vi.spyOn(paymentService, 'processRefund').mockImplementation(async ({ amount }) => ({ id: 'rfnd', status: 'processed', amount: amount as number }));
});
afterEach(() => vi.restoreAllMocks());

describe('B64: an extra item paid online, on a cash order, that no shop has', () => {
  it('asks for a refund of what the smaller cash bill cannot give back, and pays it from the add-on', async () => {
    const { order, notices, addOns } = world({ addOns: [paidAddOn(500)], dropped: ghee });
    await reallocateMissingItems('o1', ['i2']);
    expect(order.total_amount).toBe(65);
    expect(notices[0]).toMatchObject({ type: 'refund_required', data: { refund_amount: 435, refund_eligible: true, payment_id: 'pay_a1', resolved: false } });
    expect(notices[0].message).toContain('₹435.00 of it was already paid online and needs a refund');
    expect(refund).not.toHaveBeenCalled(); // an admin decides, as for every dropped item

    expect((await pressRefund(notices[0])).body).toMatchObject({ success: true });
    expect(refunds()).toEqual([['pay_a1', 435]]);
    expect(addOns[0].subtotal_amount).toBe(65);
    expect(await cashToCollect(order as never)).toBe(0); // ₹65 kept, ₹65 of goods and fees

    expect((await pressRefund(notices[0])).statusCode).toBe(409);
    expect(refund).toHaveBeenCalledTimes(1);
  });

  it('asks for nothing when the rider simply collects less', async () => {
    const { order, notices } = world({ order: { subtotal_amount: 600, total_amount: 615 }, addOns: [paidAddOn(100)], dropped: { ...ghee, unit_price: 100 } });
    await reallocateMissingItems('o1', ['i2']);
    expect(await cashToCollect(order as never)).toBe(415);
    expect(notices[0]).toMatchObject({ type: 'items_unavailable', title: 'Item unavailable — nothing to refund' });
  });

  it('two drops together never ask for more than one drop of both', () => {
    // ₹500 online; the bill goes 565 → 465 → 65
    expect(owedAfterBillDrop(500, 565, 465)).toBe(35);
    expect(owedAfterBillDrop(500, 465, 65)).toBe(400);
    expect(owedAfterBillDrop(500, 565, 65)).toBe(435);
  });

  it('a refund the gateway refuses leaves the notice open and the books as they were', async () => {
    const { notices, addOns } = world({ addOns: [paidAddOn(500)], dropped: ghee });
    await reallocateMissingItems('o1', ['i2']);
    refund.mockRejectedValueOnce(new Error('gateway down'));
    expect((await pressRefund(notices[0])).statusCode).toBe(500);
    expect(addOns[0].subtotal_amount).toBe(500);
    expect(notices[0].data.resolved).toBe(false);
  });

  it('cancelled after that refund: only the rest goes back', async () => {
    const { notices } = world({ addOns: [paidAddOn(500)], dropped: ghee });
    await reallocateMissingItems('o1', ['i2']);
    await pressRefund(notices[0]);
    await databaseService.cancelOrder('o1');
    expect(refunds()).toEqual([['pay_a1', 435], ['pay_a1', 65]]);
  });

  it('cancelled before that refund: all of it goes back once, and the notice closes', async () => {
    const { notices } = world({ addOns: [paidAddOn(500)], dropped: ghee });
    await reallocateMissingItems('o1', ['i2']);
    await databaseService.cancelOrder('o1');
    expect(refunds()).toEqual([['pay_a1', 500]]);
    expect(notices[0].data.resolved).toBe(true);
    expect((await pressRefund(notices[0])).statusCode).toBe(409);
  });
});

describe('B65: a failed add-on refund reaches an admin', () => {
  const verify = async () => {
    const res = mockRes();
    await verifyAdditionPayment({ params: { orderId: 'o1' }, customerId: 'c1', body: { request_id: 'a1', razorpay_payment_id: 'pay_a1', razorpay_order_id: 'rzp_a1', razorpay_signature: 's' } } as never, res as never);
    return res;
  };

  it('items that could not be added: one notice, an honest answer, and a working Refund button', async () => {
    vi.spyOn(paymentService, 'verifyPayment').mockResolvedValue(true);
    vi.spyOn(paymentService, 'getPaymentDetails').mockResolvedValue({ status: 'captured', order_id: 'rzp_a1', amount: 50000 } as never);
    vi.spyOn(paymentService, 'ensurePaymentCaptured').mockResolvedValue({ status: 'captured', amount: 50000 } as never);
    const { notices } = world({ addOns: [{ ...paidAddOn(500), status: 'pending', razorpay_payment_id: null, items: [] }] });
    refund.mockRejectedValueOnce(new Error('gateway down'));

    expect((await verify()).body).toMatchObject({ error: expect.stringContaining('Our team will refund') });
    expect((await verify()).body).toMatchObject({ error: expect.stringContaining('Our team will refund') });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: 'refund_required', data: { refund_amount: 500, payment_id: 'pay_a1', refund_eligible: true } });

    expect((await pressRefund(notices[0])).body).toMatchObject({ success: true });
    expect(refunds()).toEqual([['pay_a1', 500], ['pay_a1', 500]]); // the failed one, then the admin's
    expect((await verify()).body).toMatchObject({ error: expect.stringContaining('₹500.00 has been refunded') });
  });

  it('a cancelled cash order: the add-on that failed is reported, and only that one is refunded again', async () => {
    const { order, notices } = world({ addOns: [paidAddOn(100, 'a1'), paidAddOn(50, 'a2')] });
    refund.mockImplementation(async ({ paymentId, amount }: any) => {
      if (paymentId === 'pay_a2' && notices.length === 0) throw new Error('gateway down');
      return { id: 'rfnd', status: 'processed', amount };
    });
    await databaseService.cancelOrder('o1');
    expect(order.refunded_amount).toBe(100);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: 'refund_required', data: { refund_amount: 50, reason: 'addon_after_cancel' } });

    expect((await pressRefund(notices[0])).body).toMatchObject({ success: true });
    expect(refunds()).toEqual([['pay_a1', 100], ['pay_a2', 50], ['pay_a2', 50]]);
    expect(order.refunded_amount).toBe(150);
  });

  it('a cancelled cash order whose add-ons were refunded raises nothing', async () => {
    const { notices } = world({ addOns: [paidAddOn(100)] });
    await databaseService.cancelOrder('o1');
    expect(notices).toHaveLength(0);
  });
});

describe('B66: the shop is told who cancelled', () => {
  const toShop = (fake: ReturnType<typeof world>['fake']) =>
    fake.on('notifications', 'insert').map((c) => c.payload as Row).filter((n) => n.recipient_type === 'store').map((n) => n.message);
  const asCustomer = () => new OrdersController().cancelOrder({ params: { orderId: 'o1' }, customerId: 'c1' } as never, mockRes() as never);
  const asAdmin = () => new OrdersController().updateOrderStatus({ params: { orderId: 'o1' }, body: { status: 'order_cancelled' }, adminId: 'ad1' } as never, mockRes() as never);

  it.each([
    ['the customer', asCustomer, 'Order #NN1 was cancelled by the customer — no need to prepare it.'],
    ['an admin', asAdmin, 'Order #NN1 was cancelled by Near & Now — no need to prepare it.'],
    ['nobody (automatic)', () => databaseService.cancelOrder('o1', { reason: 'Cancelled automatically' }), 'Order #NN1 was cancelled — no need to prepare it.'],
  ])('%s', async (_name, cancel, text) => {
    const { fake } = world();
    vi.spyOn(databaseService, 'getOrderById').mockResolvedValue({ id: 'o1', customer_id: 'c1', status: 'store_accepted' } as never);
    await cancel();
    expect(toShop(fake)).toEqual([text]);
  });

  it('an order never paid for is not recorded as cancelled by the customer', async () => {
    const { fake } = world({ order: { payment_method: 'razorpay', status: 'pending_at_store', placed_at: '2026-12-01T00:00:00Z' } });
    await cancelIfPaymentAbandoned('o1', 'c1');
    expect(fake.on('order_status_history', 'insert').map((c) => (c.payload as Row).notes)).toEqual(['Cancelled automatically — payment was not completed']);
  });
});

describe('B67: paying for extra items can be tried again', () => {
  const tapPay = async (product = 'ghee') => {
    const res = mockRes();
    await createAdditionPayment({ params: { orderId: 'o1' }, customerId: 'c1', body: { items: [{ product_id: product, quantity: 1 }] } } as never, res as never);
    return res;
  };
  let open: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    let n = 0;
    open = vi.spyOn(paymentService, 'createAdditionPaymentOrder').mockImplementation(async (p) => paymentService.additionCheckout(`rzp_${++n}`, p.amount * 100));
  });

  it('closing the payment sheet and tapping again opens the same payment, never a second one', async () => {
    const { addOns } = world();
    const first = await tapPay();
    const second = await tapPay();
    expect(first.body).toMatchObject({ success: true, razorpay_order_id: 'rzp_1', amount: 50000 });
    expect(second.body).toEqual(first.body);
    expect(open).toHaveBeenCalledTimes(1);
    expect(addOns).toHaveLength(1);
  });

  it('a payment that could not be opened does not block the next tap', async () => {
    const { addOns } = world();
    open.mockRejectedValueOnce(new Error('gateway down'));
    expect((await tapPay()).statusCode).toBe(500);
    expect((await tapPay()).body).toMatchObject({ success: true });
    expect(addOns.map((a) => a.status)).toEqual(['failed', 'pending']);
  });

  it('still refuses a second payment for a different amount, or while the first is being opened', async () => {
    const { addOns } = world();
    await tapPay('ghee');
    expect((await tapPay('oil')).statusCode).toBe(409);
    addOns[0].razorpay_order_id = null;
    expect((await tapPay('ghee')).statusCode).toBe(409);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
