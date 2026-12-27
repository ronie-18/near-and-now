/**
 * Item write-offs on orders nobody had paid for were stored as
 * `refund_required` / "Item unavailable — refund needed" until 26 Dec 2026
 * (B59). Nothing is owed on them, so show those older rows as the backend
 * writes them now. Only write-offs carry `cod_bill_reduced`: a refund_required
 * row without it (e.g. a payment that arrived after a cancellation) needs an
 * admin even when the panel cannot refund it.
 */
export function asShownNotification<T extends { type: string; title: string; message: string; data: Record<string, any> | null }>(row: T): T {
  const d = row.data;
  if (row.type !== 'refund_required' || !d || d.refund_eligible !== false || !('cod_bill_reduced' in d)) return row;
  return {
    ...row,
    type: 'items_unavailable',
    title: row.message.includes('could NOT be reduced')
      ? 'Item unavailable — rider must collect less'
      : 'Item unavailable — nothing to refund',
  };
}
