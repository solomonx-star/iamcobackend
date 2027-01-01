// Requisition, approvals, quotations, purchase order and goods received. Orders, bills and payments themselves belong to finance.
import db from '../config/db.js';
import { addDays, cents, find, fullNameSql, lock, money, sle, thisYear, today } from '../finance/common.js';
import { placeOrder } from '../finance/payables.js';
import { assertCan, can, scopeQuery } from '../services/access.service.js';
import { cancelApproval, registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify } from '../services/notification.service.js';
import { tellHolders } from '../services/reminder.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { addAsset } from './assets.js';
import { assertAt, assertPlace, assertStaff, scopeOf } from './common.js';
import { matchOrder, orderItems } from './matching.js';
import { move } from './stock.js';

const SCOPE = { campusId: 'r.campus_id', departmentId: 'r.department_id' };
const STEPS = { department: 'approve.requisition', finance: 'approve.requisition_finance', management: 'approve.requisition_management' };
// Orders that were refused free their lines again.
const ON_ORDER = `EXISTS (SELECT 1 FROM purchase_order_items i JOIN purchase_orders o ON o.id = i.purchase_order_id WHERE i.requisition_line_id = l.id AND o.status <> 'rejected')`;

// ---- Requisitions ----

const requisitions = (conn = db) => conn('requisitions as r').join('campuses as c', 'c.id', 'r.campus_id').leftJoin('departments as d', 'd.id', 'r.department_id').join('users as u', 'u.id', 'r.requested_by').join('persons as p', 'p.id', 'u.person_id')
  .select('r.*', 'c.name as campus_name', 'd.name as department_name', conn.raw(`${fullNameSql()} as requested_by_name, CASE WHEN r.status = 'awaiting_approval' THEN r.steps[r.steps_done + 1] END as waiting_for,
    (SELECT count(*) FROM requisition_lines l WHERE l.requisition_id = r.id) as lines_total, (SELECT count(*) FROM requisition_lines l WHERE l.requisition_id = r.id AND ${ON_ORDER}) as lines_ordered`));
const askStep = (trx, r) => requestApproval(trx, { id: r.requested_by }, {
  kind: `requisition.${r.steps[r.steps_done]}`, entityType: 'requisition', entityId: r.id, reason: r.reason, payload: { number: r.requisition_number, title: r.title, estimatedTotal: r.estimated_total }, scope: scopeOf(r),
});
export const createRequisition = (actor, b) => db.transaction(async (trx) => {
  assertStaff(actor);
  await assertPlace(trx, b);
  const stockIds = [...new Set(b.lines.map((l) => l.stockItemId).filter(Boolean))];
  if (stockIds.length && (await trx('stock_items').whereIn('id', stockIds).where({ is_active: true }).pluck('id')).length !== stockIds.length) throw new HttpError(404, 'Stock item not found');
  if (b.lines.some((l) => l.stockItemId && l.assetCategory)) throw new HttpError(400, 'A line is either for stock or for the asset register');
  if (b.lines.some((l) => l.assetCategory && !Number.isInteger(l.quantity))) throw new HttpError(400, 'Assets are counted in whole numbers');
  const estimate = money(b.lines.reduce((t, l) => t + cents(l.quantity * l.estimatedPrice), 0));
  const policy = await getSetting('procurement.approval_steps', trx);
  const steps = Object.keys(STEPS).filter((s) => policy[s] !== null && policy[s] !== undefined && estimate >= policy[s]);
  const [r] = await trx('requisitions').insert({ ...pick(b, ['campusId', 'departmentId', 'title', 'reason', 'neededBy']), requisition_number: await nextNumber(trx, 'requisition', thisYear()), estimated_total: estimate, steps, requested_by: actor.id }).returning('*');
  await trx('requisition_lines').insert(b.lines.map((l) => ({ requisition_id: r.id, ...pick(l, ['description', 'quantity', 'unit', 'estimatedPrice', 'accountId', 'costCentreId', 'stockItemId', 'assetCategory']) })));
  await audit(trx, actor, 'requisition.created', 'requisition', r.id, { after: r });
  await askStep(trx, r);
  return r;
});
for (const [step, permission] of Object.entries(STEPS)) {
  registerApproval(`requisition.${step}`, {
    permission,
    apply: async (trx, a, actor) => {
      const r = await lock(trx, 'requisitions', a.entity_id, 'Requisition');
      // One person may hold two of these permissions, but each step needs its own pair of eyes.
      if (await trx('approval_requests').where({ entity_id: r.id, entity_type: 'requisition', status: 'approved', decided_by: actor.id }).whereNot({ id: a.id }).first('id')) throw new HttpError(403, 'You approved an earlier step. Someone else must approve this one');
      const done = r.steps_done + 1;
      const last = done === r.steps.length;
      const [after] = await trx('requisitions').where({ id: r.id }).update({ steps_done: done, ...(last ? { status: 'approved' } : {}) }).returning('*');
      if (!last) await askStep(trx, after);
      else await tellHolders(trx, 'procurement.manage', scopeOf(r), null, 'requisition_approved', `${r.requisition_number} is approved`, `${r.title}, estimated at ${sle(r.estimated_total)}, can now be quoted and ordered.`);
    },
    reject: (trx, a) => trx('requisitions').where({ id: a.entity_id }).update({ status: a.status === 'rejected' ? 'rejected' : 'cancelled' }),
  });
}
export const listRequisitions = (actor, f) => {
  const q = scopeQuery(requisitions(), actor, 'procurement.read', SCOPE);
  for (const [k, col] of Object.entries({ campusId: 'r.campus_id', departmentId: 'r.department_id', status: 'r.status' })) if (f[k]) q.where(col, f[k]);
  if (f.toOrder === 'true') q.where('r.status', 'approved').whereRaw(`EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = r.id AND NOT ${ON_ORDER})`);
  if (f.search) q.where((w) => w.whereILike('r.title', like(f.search)).orWhereILike('r.requisition_number', like(f.search)));
  return paginate(q, f, [{ column: 'r.created_at', order: 'desc' }, 'r.id']);
};
export const myRequisitions = (actor) => requisitions().where('r.requested_by', actor.id).orderBy('r.created_at', 'desc').limit(100);
const linesOf = (conn, id) => conn('requisition_lines as l').leftJoin('stock_items as s', 's.id', 'l.stock_item_id').where('l.requisition_id', id).orderBy('l.description').select('l.*', 's.name as stock_item_name', conn.raw(`${ON_ORDER} as on_order`));
export const getRequisition = async (actor, id) => {
  const r = await requisitions().where('r.id', id).first();
  if (!r) throw new HttpError(404, 'Requisition not found');
  const reads = can(actor, 'procurement.read', scopeOf(r)) || Object.values(STEPS).some((p) => can(actor, p, scopeOf(r)));
  if (!reads && r.requested_by !== actor.id) throw new HttpError(404, 'Requisition not found');
  return {
    ...r, lines: await linesOf(db, id),
    approvals: await db('approval_requests as a').leftJoin('users as u', 'u.id', 'a.decided_by').leftJoin('persons as p', 'p.id', 'u.person_id').where({ 'a.entity_type': 'requisition', 'a.entity_id': id }).orderBy('a.requested_at')
      .select('a.id', 'a.kind', 'a.status', 'a.decided_at', 'a.decision_note', db.raw(`${fullNameSql()} as decided_by_name`)),
    orders: await db('purchase_orders as o').join('suppliers as s', 's.id', 'o.supplier_id').whereIn('o.id', db('purchase_order_items as i').join('requisition_lines as l', 'l.id', 'i.requisition_line_id').where('l.requisition_id', id).select('i.purchase_order_id'))
      .select('o.id', 'o.po_number', 'o.status', 's.name as supplier_name', ...(reads ? ['o.total'] : [])),
  };
};
export const cancelRequisition = async (actor, id) => {
  const a = await db('approval_requests').where({ entity_type: 'requisition', entity_id: id, requested_by: actor.id, status: 'pending' }).first('id');
  if (!a) throw new HttpError(409, 'Only your own requisition can be cancelled, and only while it waits for approval');
  await cancelApproval(actor, a.id);
};
const enter = async (trx, actor, id, permission = 'procurement.manage') => {
  const r = await lock(trx, 'requisitions', id, 'Requisition');
  assertAt(actor, permission, r, 'Requisition');
  if (r.status !== 'approved') throw new HttpError(409, `This requisition is ${r.status.replace('_', ' ')}`);
  return r;
};
export const closeRequisition = (actor, id, reason) => db.transaction(async (trx) => {
  const r = await enter(trx, actor, id);
  await trx('requisitions').where({ id }).update({ status: 'closed', close_note: reason });
  await audit(trx, actor, 'requisition.closed', 'requisition', id, { after: { reason } });
  await notify(trx, r.requested_by, 'requisition_closed', `${r.requisition_number} was closed`, reason);
});

// ---- Quotations ----

// Names only. Payment details stay with finance.
export const suppliers = (f) => paginate(db('suppliers').where({ is_active: true }).select('id', 'name', 'contact_name', 'email', 'phone').modify((q) => { if (f.search) q.whereILike('name', like(f.search)); }), f, ['name']);
export const addQuotation = (actor, id, b, file) => db.transaction(async (trx) => {
  await enter(trx, actor, id);
  if (!(await trx('suppliers').where({ id: b.supplierId, is_active: true }).first('id'))) throw new HttpError(404, 'Supplier not found');
  if (b.quotedOn > today()) throw new HttpError(400, 'quotedOn cannot be in the future');
  const ids = b.lines.map((l) => l.requisitionLineId);
  if (new Set(ids).size !== ids.length || (await trx('requisition_lines').where({ requisition_id: id }).whereIn('id', ids).pluck('id')).length !== ids.length) throw new HttpError(400, 'Price lines of this requisition, each once');
  const [q] = await trx('quotations').insert({ ...pick(b, ['supplierId', 'reference', 'quotedOn', 'validUntil', 'deliveryDays', 'terms']), requisition_id: id, recorded_by: actor.id, file_id: file ? (await saveFile(trx, file, actor.id, { office: true })).id : null })
    .onConflict(trx.raw('(requisition_id, supplier_id) WHERE withdrawn_at IS NULL')).ignore().returning('*');
  if (!q) throw new HttpError(409, 'This supplier already has a quotation here. Withdraw it first');
  await trx('quotation_lines').insert(b.lines.map((l) => ({ quotation_id: q.id, requisition_line_id: l.requisitionLineId, unit_price: l.unitPrice })));
  await audit(trx, actor, 'quotation.recorded', 'quotation', q.id, { after: { ...q, lines: b.lines } });
  return q;
});
export const withdrawQuotation = (actor, id, reason) => db.transaction(async (trx) => {
  const q = await lock(trx, 'quotations', id, 'Quotation');
  await enter(trx, actor, q.requisition_id);
  if (q.withdrawn_at) throw new HttpError(409, 'This quotation is already withdrawn');
  if (await trx('purchase_order_items as i').join('purchase_orders as o', 'o.id', 'i.purchase_order_id').where('i.quotation_id', id).whereNot('o.status', 'rejected').first('i.id')) throw new HttpError(409, 'An order was made from this quotation');
  await trx('quotations').where({ id }).update({ withdrawn_at: trx.fn.now(), withdrawn_reason: reason });
  await audit(trx, actor, 'quotation.withdrawn', 'quotation', id, { after: { reason } });
});
export const quotationFile = async (actor, id) => {
  const q = await find(db, 'quotations', id, 'Quotation');
  assertAt(actor, 'procurement.read', await find(db, 'requisitions', q.requisition_id, 'Requisition'), 'Quotation');
  if (!q.file_id) throw new HttpError(404, 'No file was attached');
  return q.file_id;
};
const quotationsNeeded = async (conn, estimate) => Math.max(0, ...(await getSetting('procurement.quotation_rules', conn)).filter((r) => estimate >= r.from).map((r) => r.quotations));
const quotationsOf = async (conn, r) => {
  const lines = await linesOf(conn, r.id);
  const list = await conn('quotations as q').join('suppliers as s', 's.id', 'q.supplier_id').where('q.requisition_id', r.id).whereNull('q.withdrawn_at').select('q.*', 's.name as supplier_name');
  const prices = await conn('quotation_lines').whereIn('quotation_id', list.map((q) => q.id));
  return { lines, list: list.map((q) => {
    const own = prices.filter((p) => p.quotation_id === q.id).map((p) => { const l = lines.find((x) => x.id === p.requisition_line_id); return { line_id: l.id, unit_price: p.unit_price, amount: money(cents(p.unit_price * l.quantity)) }; });
    return { ...q, expired: Boolean(q.valid_until && q.valid_until < today()), prices: own, covers_all: own.length === lines.length, total: money(own.reduce((t, p) => t + cents(p.amount), 0)) };
  }) };
};
export const comparison = async (actor, id) => {
  const r = await find(db, 'requisitions', id, 'Requisition');
  assertAt(actor, 'procurement.read', r, 'Requisition');
  const { lines, list } = await quotationsOf(db, r);
  const live = list.filter((q) => !q.expired);
  const whole = live.filter((q) => q.covers_all).map((q) => q.total);
  return {
    requisition_id: id, estimated_total: r.estimated_total, quotations_needed: await quotationsNeeded(db, r.estimated_total), quotations_recorded: list.length,
    lines: lines.map((l) => {
      const offers = live.flatMap((q) => q.prices.filter((p) => p.line_id === l.id).map((p) => p.unit_price));
      return { id: l.id, description: l.description, quantity: l.quantity, unit: l.unit, estimated_price: l.estimated_price, on_order: l.on_order, lowest_price: offers.length ? Math.min(...offers) : null };
    }),
    quotations: list.map(({ file_id: f, ...q }) => ({ ...q, has_file: Boolean(f), lowest: !q.expired && q.covers_all && q.total === Math.min(...whole) })).sort((a, b) => a.total - b.total),
  };
};

// ---- Orders ----

// Finance's own purchase order, filled from a quotation. It still needs finance's approval.
export const raiseOrder = (actor, id, b) => db.transaction(async (trx) => {
  const r = await enter(trx, actor, id);
  const { lines, list } = await quotationsOf(trx, r);
  const q = list.find((x) => x.id === b.quotationId);
  if (!q) throw new HttpError(404, 'Quotation not found');
  if (q.expired) throw new HttpError(409, `This quotation was valid until ${q.valid_until}`);
  const want = b.lines ?? q.prices.filter((p) => !lines.find((l) => l.id === p.line_id).on_order).map((p) => ({ requisitionLineId: p.line_id }));
  if (!want.length || new Set(want.map((w) => w.requisitionLineId)).size !== want.length) throw new HttpError(400, 'Name at least one line, each once');
  const chosen = want.map((w) => {
    const line = lines.find((l) => l.id === w.requisitionLineId);
    const price = q.prices.find((p) => p.line_id === w.requisitionLineId);
    if (!line || !price) throw new HttpError(400, 'This quotation does not price that line');
    if (line.on_order) throw new HttpError(409, `${line.description} is already on order`);
    const accountId = w.accountId ?? line.account_id;
    if (!accountId) throw new HttpError(400, `Give the account that ${line.description} is charged to`);
    return { line, price, accountId };
  });
  const sum = (x) => chosen.reduce((t, c) => { const p = x.prices.find((y) => y.line_id === c.line.id); return p && t !== null ? t + cents(p.amount) : null; }, 0);
  const notes = [];
  const needed = await quotationsNeeded(trx, r.estimated_total);
  if (list.length < needed) {
    if (!b.exceptionReason) throw new HttpError(409, `${needed} quotations are needed and ${list.length} ${list.length === 1 ? 'is' : 'are'} recorded. Record more, or give exceptionReason`);
    notes.push(`Only ${list.length} of ${needed} quotations: ${b.exceptionReason}`);
  }
  if (list.some((x) => !x.expired && sum(x) !== null && sum(x) < sum(q))) {
    if (!b.choiceReason) throw new HttpError(409, 'Another supplier is cheaper for these lines. Give choiceReason');
    notes.push(`Not the lowest price: ${b.choiceReason}`);
  }
  const o = await placeOrder(trx, actor, {
    supplierId: q.supplier_id, note: b.note, reason: [`${r.requisition_number}: ${r.title}`, ...notes].join('. '),
    lines: chosen.map(({ line, price, accountId }) => ({ accountId, description: `${line.quantity} ${line.unit} ${line.description}`.slice(0, 500), amount: price.amount, campusId: r.campus_id, departmentId: r.department_id, costCentreId: line.cost_centre_id })),
  });
  await trx('purchase_order_items').insert(chosen.map(({ line, price }) => ({ purchase_order_id: o.id, requisition_line_id: line.id, quotation_id: q.id, quantity: line.quantity, unit_price: price.unit_price })));
  await audit(trx, actor, 'requisition.ordered', 'requisition', id, { after: { orderId: o.id, number: o.po_number, notes } });
  return o;
});
const orders = (actor, permission, conn = db) => scopeQuery(conn('purchase_orders as o').join('suppliers as s', 's.id', 'o.supplier_id')
  .joinRaw('JOIN LATERAL (SELECT q.* FROM purchase_order_items i JOIN requisition_lines l ON l.id = i.requisition_line_id JOIN requisitions q ON q.id = l.requisition_id WHERE i.purchase_order_id = o.id LIMIT 1) r ON true'), actor, permission, SCOPE)
  .select('o.*', 's.name as supplier_name', 'r.id as requisition_id', 'r.requisition_number', 'r.campus_id', 'r.department_id');
const readable = (actor) => (actor.grants.some((g) => g.permissions.includes('procurement.read')) ? 'procurement.read' : 'goods.receive');
export const listOrders = (actor, f) => paginate(orders(actor, readable(actor)).modify((q) => { if (f.status) q.where('o.status', f.status); if (f.campusId) q.where('r.campus_id', f.campusId); }), f, [{ column: 'o.created_at', order: 'desc' }, 'o.id']);
// The order with its deliveries, and how ordered, received, billed and paid compare.
export const getOrder = async (actor, id) => {
  const o = await orders(actor, readable(actor)).where('o.id', id).first();
  if (!o) throw new HttpError(404, 'Order not found');
  const { items, ...match } = await matchOrder(db, o);
  const receipts = await db('goods_receipts as g').join('users as u', 'u.id', 'g.received_by').join('persons as p', 'p.id', 'u.person_id').where('g.purchase_order_id', id).orderBy('g.created_at').select('g.*', db.raw(`${fullNameSql()} as received_by_name`));
  const lines = await db('goods_receipt_lines').whereIn('receipt_id', receipts.map((g) => g.id));
  return {
    ...o, items, match, receipts: receipts.map(({ file_id: f, ...g }) => ({ ...g, has_file: Boolean(f), lines: lines.filter((l) => l.receipt_id === g.id) })),
    bills: can(actor, 'procurement.read', scopeOf(o)) ? await db('payables').where({ purchase_order_id: id }).orderBy('created_at').select('id', 'payable_number', 'supplier_reference', 'total', 'status', 'match_warning') : undefined,
  };
};

// ---- Goods received ----

export const receiveGoods = (actor, id, b, file) => db.transaction(async (trx) => {
  const o = await lock(trx, 'purchase_orders', id, 'Order');
  const r = await orders(actor, 'goods.receive', trx).where('o.id', id).first();
  if (!r) throw new HttpError(404, 'Order not found');
  if (o.status !== 'approved') throw new HttpError(409, `This order is ${o.status.replace('_', ' ')}`);
  if (o.created_by === actor.id) throw new HttpError(403, 'Someone else must receive what you ordered');
  const on = b.receivedOn ?? today();
  if (on > today()) throw new HttpError(400, 'receivedOn cannot be in the future');
  const items = await orderItems(trx, id);
  if (new Set(b.lines.map((l) => l.orderItemId)).size !== b.lines.length) throw new HttpError(400, 'Name each item once');
  const [g] = await trx('goods_receipts').insert({ ...pick(b, ['deliveryNote', 'note']), receipt_number: await nextNumber(trx, 'goods_receipt', thisYear()), purchase_order_id: id, campus_id: r.campus_id, received_on: on, received_by: actor.id, file_id: file ? (await saveFile(trx, file, actor.id)).id : null }).returning('*');
  const assets = [];
  const work = b.lines.map((l) => ({ l, item: items.find((i) => i.id === l.orderItemId) })).sort((x, y) => String(x.item?.stock_item_id).localeCompare(String(y.item?.stock_item_id)));
  for (const { l, item } of work) {
    if (!item) throw new HttpError(400, 'This item is not on the order');
    if (cents(item.accepted) + cents(l.accepted) > cents(item.quantity)) throw new HttpError(409, `${item.description}: ${item.quantity} ordered, ${item.accepted} already received`);
    if (l.rejected && !l.rejectedReason) throw new HttpError(400, 'Say why goods were rejected');
    await trx('goods_receipt_lines').insert({ receipt_id: g.id, order_item_id: item.id, accepted: l.accepted, rejected: l.rejected ?? 0, rejected_reason: l.rejectedReason ?? null });
    if (!l.accepted) continue;
    if (item.stock_item_id) await move(trx, actor, { itemId: item.stock_item_id, campusId: r.campus_id, kind: 'purchase', quantity: l.accepted, sourceType: 'goods_receipt', sourceId: g.id });
    if (item.asset_category) assets.push(...await registerAssets(trx, actor, { o, r, item, l, on }));
  }
  await audit(trx, actor, 'goods.received', 'goods_receipt', g.id, { after: { number: g.receipt_number, orderId: id, lines: b.lines } });
  const { requested_by: asked } = await trx('requisitions').where({ id: r.requisition_id }).first('requested_by');
  await notify(trx, asked, 'goods_received', `Delivered: ${r.requisition_number}`, `Goods from ${r.supplier_name} for ${r.requisition_number} have arrived (${g.receipt_number}).`);
  return { ...g, assets: assets.map((a) => ({ id: a.id, asset_tag: a.asset_tag, name: a.name })) };
});
// Each piece gets its own tag. A software licence is one asset with that many seats.
const registerAssets = async (trx, actor, { o, r, item, l, on }) => {
  if (!Number.isInteger(l.accepted)) throw new HttpError(400, 'Assets are counted in whole numbers');
  const serials = l.serialNumbers ?? [];
  const software = item.asset_category === 'software_licence';
  const pieces = software ? 1 : l.accepted;
  if (pieces > 500) throw new HttpError(400, 'Receive at most 500 assets at a time');
  if (serials.length > pieces) throw new HttpError(400, 'There are more serial numbers than pieces');
  const list = [];
  for (let n = 0; n < pieces; n += 1) {
    list.push(await addAsset(trx, actor, {
      name: item.description, category: item.asset_category, campusId: r.campus_id, departmentId: r.department_id, condition: 'new', supplierId: o.supplier_id, purchaseOrderId: o.id, acquiredOn: on,
      cost: software ? money(cents(item.unit_price * l.accepted)) : item.unit_price, serialNumber: serials[n], warrantyUntil: l.warrantyMonths ? monthsLater(on, l.warrantyMonths) : undefined, licenceSeats: software ? l.accepted : undefined,
    }));
  }
  return list;
};
const monthsLater = (date, months) => {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0));
  return addDays(last.toISOString().slice(0, 10), Math.min(0, d - last.getUTCDate()));
};
// For a receipt entered by mistake. Assets are left alone, because they may already be in someone's hands.
export const reverseReceipt = (actor, id, reason) => db.transaction(async (trx) => {
  const g = await lock(trx, 'goods_receipts', id, 'Receipt');
  assertCan(actor, 'goods.receive', { campusId: g.campus_id });
  if (g.reversed_at) throw new HttpError(409, 'This receipt is already reversed');
  await lock(trx, 'purchase_orders', g.purchase_order_id, 'Order');
  const lines = await trx('goods_receipt_lines as l').join('purchase_order_items as i', 'i.id', 'l.order_item_id').join('requisition_lines as r', 'r.id', 'i.requisition_line_id').where('l.receipt_id', id).where('l.accepted', '>', 0).orderBy('r.stock_item_id').select('l.accepted', 'r.stock_item_id', 'r.asset_category');
  if (lines.some((l) => l.asset_category)) throw new HttpError(409, 'This receipt registered assets. Correct those in the asset register');
  for (const l of lines) if (l.stock_item_id) await move(trx, actor, { itemId: l.stock_item_id, campusId: g.campus_id, kind: 'purchase_reversed', quantity: -l.accepted, sourceType: 'goods_receipt', sourceId: id, note: reason });
  await trx('goods_receipts').where({ id }).update({ reversed_at: trx.fn.now(), reversed_by: actor.id, reversed_reason: reason });
  await audit(trx, actor, 'goods.receipt_reversed', 'goods_receipt', id, { after: { reason } });
});
export const receiptFile = async (actor, id) => {
  const g = await find(db, 'goods_receipts', id, 'Receipt');
  if (!can(actor, 'goods.receive', { campusId: g.campus_id })) {
    const o = await orders(actor, readable(actor)).where('o.id', g.purchase_order_id).first('o.id');
    if (!o) throw new HttpError(404, 'Receipt not found');
  }
  if (!g.file_id) throw new HttpError(404, 'No file was attached');
  return g.file_id;
};
