/**
 * Refunds of money paid online for add-on items (order_addition_requests).
 *
 * That money sits in the add-on's own Razorpay payment, not in the order's, so
 * the ordinary item refund (against customer_orders.razorpay_payment_id) can't
 * reach it. When some of it is owed back, admins get a `refund_required` notice
 * with one of the reasons below, and its Refund button lands in payAddOnRefund.
 *
 * order_addition_requests.subtotal_amount is what is still kept of a paid
 * add-on: a refund here takes its amount off, so the cash the rider asks for,
 * a later drop and a later cancellation all start from what is really held.
 */
import { supabaseAdmin } from '../config/database.js';
import { stableUuid } from '../utils/stableId.js';
import { AppError } from '../utils/httpError.js';

export type AddOnRefundReason =
  /** Its item was dropped from a cash order, and the cash left to pay is less than the item cost (B64). */
  | 'addon_item_unavailable'
  /** The items could not be added after paying, and the automatic refund failed (B65). */
  | 'addon_not_added'
  /** The order was cancelled, and the automatic refund of its add-ons failed (B65). */
  | 'addon_after_cancel';

const REASONS: readonly string[] = ['addon_item_unavailable', 'addon_not_added', 'addon_after_cancel'] satisfies AddOnRefundReason[];
export const isAddOnRefund = (reason: unknown): boolean => REASONS.includes(String(reason));

const paise = (n: number) => Math.round(n * 100) / 100;

export type PaidAddOn = { id: string; razorpay_payment_id: string | null; subtotal_amount: number | string };

/** An order's paid add-ons, oldest first. Every refund takes from them in this order. */
export function readPaidAddOns(orderId: string) {
  return supabaseAdmin
    .from('order_addition_requests')
    .select('id, razorpay_payment_id, subtotal_amount')
    .eq('customer_order_id', orderId)
    .eq('status', 'paid')
    .order('created_at', { ascending: true });
}

/**
 * How much more is owed back on a cash order when its bill goes from
 * `oldTotal` to `newTotal`. Dropped items first lower the cash to collect; once
 * that is zero, the rest was paid online and has to be returned.
 */
export function owedAfterBillDrop(paidOnline: number, oldTotal: number, newTotal: number): number {
  return paise(Math.max(0, paidOnline - newTotal) - Math.max(0, paidOnline - oldTotal));
}

const failedRefundNoticeId = (reason: AddOnRefundReason, key: string) => stableUuid('addon_refund', reason, key);

/** Tells the admins an automatic add-on refund failed. Once per `key`, however often it is reported. */
export async function reportFailedAddOnRefund(p: {
  reason: 'addon_not_added' | 'addon_after_cancel';
  key: string;
  orderId: string;
  amount: number;
  paymentId: string | null;
}): Promise<void> {
  const { data: order } = await supabaseAdmin.from('customer_orders').select('order_code').eq('id', p.orderId).maybeSingle();
  const label = (order as { order_code?: string } | null)?.order_code || p.orderId;
  const why = p.reason === 'addon_not_added'
    ? 'was paid for extra items that could not be added'
    : 'was paid online for extra items, and the order was cancelled';
  const { error } = await supabaseAdmin.from('admin_notifications').upsert(
    {
      id: failedRefundNoticeId(p.reason, p.key),
      type: 'refund_required',
      title: 'Extra items — refund needed',
      message: `Order ${label}: ₹${p.amount.toFixed(2)} ${why}. The automatic refund failed. Refund it.`,
      data: {
        order_id: p.orderId,
        item_ids: [],
        items: [],
        refund_amount: p.amount,
        payment_id: p.paymentId,
        refund_method: 'razorpay',
        refund_eligible: true,
        resolved: false,
        reason: p.reason,
        ...(p.reason === 'addon_not_added' ? { addition_request_id: p.key } : {}),
      },
    },
    { onConflict: 'id', ignoreDuplicates: true }
  );
  if (error) console.error('CRITICAL: an add-on refund failed and the admins could not be told:', error, p);
}

/** Whether the refund of an add-on that could not be added is still waiting for an admin. */
export async function isAddOnRefundOutstanding(requestId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('admin_notifications')
    .select('data')
    .eq('id', failedRefundNoticeId('addon_not_added', requestId))
    .maybeSingle();
  if (error) throw error;
  const d = (data as { data?: { resolved?: boolean; resolving?: boolean } } | null)?.data;
  return !!d && (d.resolved !== true || d.resolving === true);
}

/** Refunds up to `amount` from the order's paid add-ons. Returns what went back; throws if the first refund fails. */
async function refundKeptMoney(orderId: string, amount: number): Promise<number> {
  const { data, error } = await readPaidAddOns(orderId);
  if (error) throw error;
  const { paymentService } = await import('./payment.service.js');
  let refunded = 0;
  for (const addOn of (data || []) as PaidAddOn[]) {
    const kept = Number(addOn.subtotal_amount) || 0;
    const take = paise(Math.min(kept, amount - refunded));
    if (take <= 0.009 || !addOn.razorpay_payment_id) continue;
    // Booked before the money moves, and only if nobody else took from it.
    const book = (from: number | string, to: number | string) =>
      supabaseAdmin.from('order_addition_requests').update({ subtotal_amount: to }).eq('id', addOn.id).eq('subtotal_amount', from).select('id');
    const { data: booked, error: bookErr } = await book(addOn.subtotal_amount, paise(kept - take));
    if (bookErr) throw bookErr;
    if (!booked?.length) throw new AppError('Another refund changed this order just now. Reload it and try again.', 409);
    try {
      await paymentService.processRefund({ paymentId: addOn.razorpay_payment_id, amount: take, reason: 'Item unavailable at any nearby store — admin approved' });
      refunded = paise(refunded + take);
    } catch (err) {
      const { data: undone, error: undoErr } = await book(paise(kept - take), addOn.subtotal_amount);
      if (undoErr || !undone?.length) console.error('CRITICAL: an add-on refund failed and its booking could not be undone:', undoErr, { orderId, addOnId: addOn.id, take });
      if (refunded > 0) break; // the caller asks for the rest again
      throw err;
    }
  }
  return refunded;
}

/** The admin's Refund button on an add-on notice. Returns what went back. */
export async function payAddOnRefund(notice: Record<string, any>): Promise<number> {
  const orderId = String(notice.order_id);
  const amount = Number(notice.refund_amount) || 0;

  if (notice.reason === 'addon_after_cancel') {
    const { databaseService } = await import('./database.service.js');
    return (await databaseService.refundCancelledOrder(orderId, 'Refund issued by admin')).refunded;
  }

  if (notice.reason === 'addon_not_added') {
    // Only a payment on record as taken for items that were never added.
    const { data: request, error } = await supabaseAdmin
      .from('order_addition_requests')
      .select('id')
      .eq('id', notice.addition_request_id)
      .eq('customer_order_id', orderId)
      .eq('razorpay_payment_id', notice.payment_id)
      .eq('status', 'failed')
      .maybeSingle();
    if (error) throw error;
    if (!request) throw new AppError('This payment is no longer waiting for a refund', 409);
    const { paymentService } = await import('./payment.service.js');
    await paymentService.processRefund({ paymentId: notice.payment_id, amount, reason: 'Add-on items could not be added to the order' });
    return amount;
  }

  const refunded = await refundKeptMoney(orderId, amount);
  if (refunded > 0) {
    const { data: order } = await supabaseAdmin.from('customer_orders').select('status').eq('id', orderId).maybeSingle();
    const { error: historyErr } = await supabaseAdmin.from('order_status_history').insert({
      customer_order_id: orderId,
      status: (order as { status?: string } | null)?.status ?? 'pending_at_store',
      notes: `₹${refunded.toFixed(2)} refunded — paid online for an item no nearby store had`,
    });
    if (historyErr) console.error('payAddOnRefund: history insert failed (non-fatal):', historyErr, { orderId });
  }
  return refunded;
}
