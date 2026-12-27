/**
 * Bugs found 26 Dec 2026:
 *  B58 7 of 9 online shops had no push token, so no order alert could reach
 *      them, and nothing in the panel showed it;
 *  B59 unpaid cash orders raised "refund needed" though nobody was owed money;
 *  B60 an order no shop could take sent the customer two messages seconds
 *      apart: "items removed from your order", then "order cancelled".
 *
 * B59/B60 run the real write-off, settle, cancel and notification code; only
 * the database is faked, so what is counted is what the customer would get.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { reallocateMissingItems } from './shopkeeper.controller.js';
import { storesWithoutAlerts, ridersWithoutAlerts } from './adminOps.controller.js';
import { installFakeSupabase, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const fail = (message: string): Result => ({ data: null, error: { message } });

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('B58: shops and riders no alert can reach', () => {
  type Row = Record<string, unknown>;
  const TOKEN = 'ExponentPushToken[secret]';
  const live = { deleted_at: null, is_approved: true };
  const tables: Record<string, Row[]> = {
    stores: [
      { id: 'reachable', ...live, expo_push_token: TOKEN },
      { id: 'silent', ...live, expo_push_token: null },
      { id: 'removed', ...live, deleted_at: '2026-12-01', expo_push_token: null },
      { id: 'not-approved', ...live, is_approved: false, expo_push_token: null },
    ],
    delivery_partners: [
      { user_id: 'reachable', ...live, expo_push_token: TOKEN },
      { user_id: 'silent', ...live, expo_push_token: null },
    ],
  };
  const matches = (r: Row, c: Call) => c.filters.every(([, col, value]) => r[col as string] === value);

  it.each([
    ['shops', storesWithoutAlerts],
    ['riders', ridersWithoutAlerts],
  ])('lists only the live, approved %s without a token, and never a token', async (_name, handler) => {
    installFakeSupabase(supabaseAdmin, (c) => ok((tables[c.table] ?? []).filter((r) => matches(r, c))));
    const res = mockRes();
    await handler({} as Request, res as never);
    expect(res.body).toEqual({ ids: ['silent'] });
  });

  it.each([
    ['shops', storesWithoutAlerts],
    ['riders', ridersWithoutAlerts],
  ])('says so when it cannot tell (%s), instead of "everyone is reachable"', async (_name, handler) => {
    installFakeSupabase(supabaseAdmin, () => fail('connection reset'));
    const res = mockRes();
    await handler({} as Request, res as never);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toHaveProperty('ids');
  });
});

/** An order whose item i1 no nearby shop has. `others` = shops' answers on the rest of it. */
function order(opts: { paid?: boolean; left?: Array<{ id: string }>; others?: Array<{ status: string }>; status?: string; cancelFails?: boolean; billFails?: boolean }) {
  const money = opts.paid
    ? { razorpay_payment_id: 'pay_1', payment_method: 'razorpay', payment_status: 'paid' }
    : { razorpay_payment_id: null, payment_method: 'cod', payment_status: 'pending' };
  const row = { id: 'o1', order_code: 'NN1', customer_id: 'c1', total_amount: 115, subtotal_amount: 100, discount_amount: 0, refunded_amount: 0, delivery_latitude: 22.57, delivery_longitude: 88.36, ...money };
  return installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'rpc:finalize_order_if_ready') return ok(false);
    if (c.table === 'rpc:cancel_customer_order') {
      return opts.cancelFails ? fail('ORDER_NOT_CANCELLABLE') : ok({ ...row, status: 'order_cancelled', payment_status: 'pending', cancelled_store_ids: [] });
    }
    if (c.table === 'customer_orders' && c.op === 'update') return ok(opts.billFails ? [] : [{ id: 'o1' }]);
    // Read as 'status' alone only when the order is settled, after the write-off.
    if (c.table === 'customer_orders' && c.columns === 'status') return ok({ status: opts.status ?? 'pending_at_store' });
    if (c.table === 'customer_orders') return ok({ ...row, status: 'pending_at_store' });
    if (c.table === 'order_items' && c.op === 'update') return ok([{ id: 'i1', product_name: 'Ghee', unit_price: 50, quantity: 1 }]);
    if (c.table === 'order_items' && c.columns === 'id' && c.filters.some(([, col]) => col === 'customer_order_id')) return ok(opts.left ?? []);
    if (c.table === 'order_items') return ok([{ id: 'i1', product_id: null, master_product_id: null }]);
    if (c.table === 'order_store_allocations') return ok((opts.others ?? []).map((a) => ({ store_id: 's2', accepted_item_ids: ['i0'], ...a })));
    if (c.table === 'app_users') return ok({ expo_push_token: null, email: null });
    return ok([]);
  });
}
type Fake = ReturnType<typeof order>;
type Notice = { recipient_type: string; type: string; title: string; message: string };
const toCustomer = (fake: Fake) =>
  fake.on('notifications', 'insert').map((c) => c.payload as Notice).filter((n) => n.recipient_type === 'customer');
const toAdmin = (fake: Fake) => fake.on('admin_notifications', 'insert').map((c) => c.payload as Notice);
const settled = () => new Promise((r) => setTimeout(r, 20));

describe('B59: the admin is asked for a refund only when one is owed', () => {
  it('unpaid cash order, item dropped: told, not asked for a refund', async () => {
    const fake = order({ left: [{ id: 'i0' }], others: [{ status: 'accepted' }] });
    await reallocateMissingItems('o1', ['i1']);
    expect(toAdmin(fake)).toEqual([expect.objectContaining({ type: 'items_unavailable', title: 'Item unavailable — nothing to refund' })]);
  });

  it('cash bill that could not be reduced: the title says the rider must collect less', async () => {
    const fake = order({ left: [{ id: 'i0' }], others: [{ status: 'accepted' }], billFails: true });
    await reallocateMissingItems('o1', ['i1']);
    expect(toAdmin(fake)[0]).toMatchObject({ type: 'items_unavailable', title: 'Item unavailable — rider must collect less' });
    expect(toAdmin(fake)[0].message).toContain('could NOT be reduced');
  });

  it('paid online: still a refund request, with everything the Refund button needs', async () => {
    const fake = order({ paid: true, left: [{ id: 'i0' }], others: [{ status: 'accepted' }] });
    await reallocateMissingItems('o1', ['i1']);
    expect(toAdmin(fake)[0]).toMatchObject({
      type: 'refund_required', title: 'Item unavailable — refund needed',
      data: { refund_eligible: true, refund_amount: 50, payment_id: 'pay_1', resolved: false },
    });
  });
});

describe('B60: one message to the customer per outcome', () => {
  it('no shop could take the order: only the cancellation, with the reason', async () => {
    const fake = order({});
    await reallocateMissingItems('o1', ['i1']);
    await settled();
    expect(fake.on('rpc:cancel_customer_order')).toHaveLength(1);
    expect(toCustomer(fake)).toHaveLength(1);
    expect(toCustomer(fake)[0]).toMatchObject({ type: 'order_cancelled', message: expect.stringContaining('No nearby shop could take your order') });
  });

  it.each([
    ['another shop took the rest', { left: [{ id: 'i0' }], others: [{ status: 'accepted' }] }],
    ['another shop still has to answer', { left: [{ id: 'i0' }], others: [{ status: 'pending_acceptance' }] }],
    ['the automatic cancel failed', { cancelFails: true }],
  ])('%s: told which item was dropped', async (_name, opts) => {
    const fake = order(opts);
    await reallocateMissingItems('o1', ['i1']);
    await settled();
    expect(toCustomer(fake)).toHaveLength(1);
    expect(toCustomer(fake)[0]).toMatchObject({ type: 'items_unavailable', message: expect.stringContaining('Ghee') });
  });

  it('the customer cancelled meanwhile: nothing more about items', async () => {
    const fake = order({ status: 'order_cancelled' });
    await reallocateMissingItems('o1', ['i1']);
    await settled();
    expect(fake.on('rpc:cancel_customer_order')).toHaveLength(0);
    expect(toCustomer(fake)).toHaveLength(0);
  });
});
