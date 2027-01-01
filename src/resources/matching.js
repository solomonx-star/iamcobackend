// Order, delivery, bill and payment side by side. Finance asks for the warning when a bill arrives and again when it is approved.
import { cents, money, sle } from '../finance/common.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';

const ACCEPTED = `(SELECT coalesce(sum(l.accepted), 0) FROM goods_receipt_lines l JOIN goods_receipts g ON g.id = l.receipt_id WHERE l.order_item_id = i.id AND g.reversed_at IS NULL)`;
export const orderItems = (conn, orderId) => conn('purchase_order_items as i').join('requisition_lines as r', 'r.id', 'i.requisition_line_id').where('i.purchase_order_id', orderId).orderBy('r.description')
  .select('i.*', 'r.requisition_id', 'r.description', 'r.unit', 'r.stock_item_id', 'r.asset_category', conn.raw(`${ACCEPTED} as accepted`));

export const matchOrder = async (conn, order, leaveOut = null) => {
  const items = await orderItems(conn, order.id);
  const { billed } = await conn('payables').where({ purchase_order_id: order.id }).whereIn('status', ['awaiting_approval', 'approved']).modify((q) => { if (leaveOut) q.whereNot({ id: leaveOut }); }).sum({ billed: 'total' }).first();
  const { paid } = await conn('voucher_lines as l').join('payment_vouchers as v', 'v.id', 'l.voucher_id').join('payables as b', 'b.id', 'l.payable_id').where({ 'b.purchase_order_id': order.id, 'v.status': 'paid' }).sum({ paid: 'l.amount' }).first();
  const received = money(items.reduce((t, i) => t + cents(i.accepted * i.unit_price), 0));
  const result = { ordered: order.total, received, billed: billed ?? 0, paid: paid ?? 0 };
  return {
    ...result, items,
    complete: items.length > 0 && items.every((i) => i.accepted >= i.quantity),
    matched: items.length > 0 && cents(result.received) === cents(result.billed) && cents(result.billed) === cents(result.paid) && cents(result.paid) === cents(result.ordered),
  };
};

// null when the bill fits what was delivered, or the order has no items to receive.
export const matchWarning = async (trx, order, amount, billId = null) => {
  const mode = await getSetting('procurement.matching', trx);
  if (mode === 'off') return null;
  const m = await matchOrder(trx, order, billId);
  const billed = cents(m.billed) + cents(amount);
  if (!m.items.length || billed <= cents(m.received)) return null;
  const text = `Bills for ${order.po_number} come to ${sle(money(billed))}, but the goods received are worth ${sle(m.received)}`;
  if (mode === 'block') throw new HttpError(409, text);
  return text;
};
