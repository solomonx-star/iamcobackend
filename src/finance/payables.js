// Suppliers, purchase orders, bills, staff claims and the vouchers that pay them.
import db from '../config/db.js';
import { can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { checkBudget } from './budgets.js';
import { matchWarning } from '../resources/matching.js';
import { cents, find, fullNameSql, lock, money, sle, thisYear, today, total } from './common.js';
import { bankLedger, post, postReverse } from './ledger.js';

// ---- Suppliers ----

export const listSuppliers = (f) => paginate(db('suppliers').modify((q) => { if (f.search) q.whereILike('name', like(f.search)); if (f.active === 'true') q.where({ is_active: true }); }), f, ['name']);
export const saveSupplier = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'suppliers', id, 'Supplier');
  const row = pick(b, ['name', 'taxNumber', 'contactName', 'email', 'phone', 'address', 'paymentDetails', 'isActive']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [s] = id ? await trx('suppliers').where({ id }).update(row).returning('*') : await trx('suppliers').insert(row).returning('*');
  await audit(trx, actor, `supplier.${id ? 'updated' : 'created'}`, 'supplier', s.id, { before, after: s });
  return s;
});
const activeSupplier = async (trx, id) => {
  const s = await find(trx, 'suppliers', id, 'Supplier');
  if (!s.is_active) throw new HttpError(409, 'This supplier is not active');
  return s;
};

const lineRows = async (trx, lines, parentId) => {
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const good = await trx('ledger_accounts').whereIn('id', ids).where({ is_active: true }).where((q) => q.where({ type: 'expense' }).orWhere((a) => a.where({ type: 'asset', is_cash: false }).whereNull('system_key'))).pluck('id');
  if (good.length !== ids.length) throw new HttpError(400, 'Each line needs an active expense or asset account');
  return lines.map((l) => ({ parent_id: parentId, ...pick(l, ['accountId', 'description', 'amount', 'campusId', 'departmentId', 'costCentreId']) }));
};

// ---- Purchase orders ----

// Also used when an order is raised from a requisition.
export const placeOrder = async (trx, actor, b) => {
  await activeSupplier(trx, b.supplierId);
  const warning = await checkBudget(trx, b.lines, b.orderedOn ?? today());
  const [o] = await trx('purchase_orders').insert({
    po_number: await nextNumber(trx, 'purchase_order', thisYear()), supplier_id: b.supplierId, ordered_on: b.orderedOn ?? today(), note: b.note ?? null, total: total(b.lines), budget_warning: warning, created_by: actor.id,
  }).returning('*');
  await trx('purchase_order_lines').insert(await lineRows(trx, b.lines, o.id));
  await requestApproval(trx, actor, { kind: 'purchase_order.approve', entityType: 'purchase_order', entityId: o.id, reason: b.reason, payload: { number: o.po_number, total: o.total, budgetWarning: warning } });
  return o;
};
export const createOrder = (actor, b) => db.transaction((trx) => placeOrder(trx, actor, b));
registerApproval('purchase_order.approve', {
  permission: 'approve.payable',
  apply: async (trx, r, actor) => {
    const o = await lock(trx, 'purchase_orders', r.entity_id, 'Purchase order');
    const lines = await trx('purchase_order_lines').where({ parent_id: o.id });
    const warning = await checkBudget(trx, lines.map(camelLine), o.ordered_on); // others may have spent since
    await trx('purchase_orders').where({ id: o.id }).update({ status: 'approved', approval_id: r.id, budget_warning: warning });
    await audit(trx, actor, 'purchase_order.approved', 'purchase_order', o.id);
  },
  reject: (trx, r) => trx('purchase_orders').where({ id: r.entity_id }).update({ status: 'rejected' }),
});
const camelLine = (l) => ({ accountId: l.account_id, campusId: l.campus_id, departmentId: l.department_id, costCentreId: l.cost_centre_id, amount: l.amount });
export const closeOrder = (actor, id) => db.transaction(async (trx) => {
  const o = await lock(trx, 'purchase_orders', id, 'Purchase order');
  if (o.status !== 'approved') throw new HttpError(409, `This order is ${o.status.replace('_', ' ')}`);
  await trx('purchase_orders').where({ id }).update({ status: 'closed' });
  await audit(trx, actor, 'purchase_order.closed', 'purchase_order', id);
});
const billedSql = "(SELECT coalesce(sum(b.total), 0) FROM payables b WHERE b.purchase_order_id = o.id AND b.status IN ('awaiting_approval','approved'))";
export const listOrders = (f) => paginate(db('purchase_orders as o').join('suppliers as s', 's.id', 'o.supplier_id').select('o.*', 's.name as supplier_name', db.raw(`${billedSql} as billed`))
  .modify((q) => { if (f.status) q.where('o.status', f.status); if (f.supplierId) q.where('o.supplier_id', f.supplierId); }), f, [{ column: 'o.created_at', order: 'desc' }, 'o.id']);
export const getOrder = async (id) => ({ ...(await find(db, 'purchase_orders', id, 'Purchase order')), lines: await db('purchase_order_lines').where({ parent_id: id }) });

// ---- Bills and staff claims ----

const createPayable = async (trx, actor, b, extra, file) => {
  const warning = await checkBudget(trx, b.lines, b.billedOn, extra.purchase_order_id);
  const [p] = await trx('payables').insert({
    payable_number: await nextNumber(trx, 'payable', thisYear()), ...pick(b, ['billedOn', 'note']), due_on: b.dueOn ?? b.billedOn, total: total(b.lines), budget_warning: warning,
    file_id: file ? (await saveFile(trx, file, actor.id)).id : null, created_by: actor.id, ...extra,
  }).returning('*');
  await trx('payable_lines').insert(await lineRows(trx, b.lines, p.id));
  await requestApproval(trx, actor, { kind: 'payable.approve', entityType: 'payable', entityId: p.id, reason: b.note || `${p.kind === 'supplier_bill' ? 'Supplier bill' : 'Expense claim'} ${p.payable_number}`, payload: { number: p.payable_number, total: p.total, budgetWarning: warning, ...(p.match_warning ? { matchWarning: p.match_warning } : {}) } });
  return p;
};
export const createBill = (actor, b, file) => db.transaction(async (trx) => {
  await activeSupplier(trx, b.supplierId);
  let warning = null;
  if (b.purchaseOrderId) {
    const o = await lock(trx, 'purchase_orders', b.purchaseOrderId, 'Purchase order');
    if (o.supplier_id !== b.supplierId || o.status !== 'approved') throw new HttpError(409, 'Choose an approved order from this supplier');
    const { n } = await trx('payables').where({ purchase_order_id: o.id }).whereIn('status', ['awaiting_approval', 'approved']).sum({ n: 'total' }).first();
    if (cents(n ?? 0) + cents(total(b.lines)) > cents(o.total)) throw new HttpError(409, `Bills would pass the order total of ${sle(o.total)}`);
    warning = await matchWarning(trx, o, total(b.lines));
  }
  return createPayable(trx, actor, b, { kind: 'supplier_bill', supplier_id: b.supplierId, purchase_order_id: b.purchaseOrderId ?? null, supplier_reference: b.supplierReference, match_warning: warning }, file);
});
export const createClaim = (actor, b, file) => db.transaction((trx) => {
  if (!['super_admin', 'admin', 'lecturer'].includes(actor.role)) throw new HttpError(403, 'Only staff can claim expenses');
  return createPayable(trx, actor, b, { kind: 'expense_claim', claimant_id: actor.id }, file);
});
const control = (p) => (p.kind === 'supplier_bill' ? '#payables' : '#claims_payable');
registerApproval('payable.approve', {
  permission: 'approve.payable',
  apply: async (trx, r, actor) => {
    const p = await lock(trx, 'payables', r.entity_id, 'Bill');
    const lines = await trx('payable_lines').where({ parent_id: p.id });
    // Approved first, so that the budget check does not count this bill as waiting as well.
    await trx('payables').where({ id: p.id }).update({ status: 'approved', approval_id: r.id });
    await trx('payables').where({ id: p.id }).update({ budget_warning: await checkBudget(trx, lines.map(camelLine), p.billed_on, p.purchase_order_id) });
    // More may have been delivered since the bill arrived.
    if (p.purchase_order_id) await trx('payables').where({ id: p.id }).update({ match_warning: await matchWarning(trx, await lock(trx, 'purchase_orders', p.purchase_order_id, 'Purchase order'), p.total, p.id) });
    await post(trx, actor, {
      description: `${p.payable_number}${p.supplier_reference ? ` (${p.supplier_reference})` : ''}`, sourceType: 'payable', sourceId: p.id,
      lines: [...lines.map((l) => ({ ...l, account: l.account_id, debit: l.amount, memo: l.description })), { account: control(p), credit: p.total }],
    });
    await audit(trx, actor, 'payable.approved', 'payable', p.id);
  },
  reject: (trx, r) => trx('payables').where({ id: r.entity_id }).update({ status: 'rejected' }),
});
export const requestVoid = (actor, id, reason) => db.transaction(async (trx) => {
  const p = await voidable(trx, id);
  return requestApproval(trx, actor, { kind: 'payable.void', entityType: 'payable', entityId: id, reason, payload: { number: p.payable_number, total: p.total } });
});
const voidable = async (trx, id) => {
  const p = await lock(trx, 'payables', id, 'Bill');
  if (p.status !== 'approved') throw new HttpError(409, `This bill is ${p.status.replace('_', ' ')}`);
  if (await trx('voucher_lines as l').join('payment_vouchers as v', 'v.id', 'l.voucher_id').where('l.payable_id', id).whereIn('v.status', ['awaiting_approval', 'approved', 'paid']).first('v.id')) throw new HttpError(409, 'A payment voucher already covers this bill');
  return p;
};
registerApproval('payable.void', {
  permission: 'approve.payable',
  apply: async (trx, r, actor) => {
    const p = await voidable(trx, r.entity_id);
    await trx('payables').where({ id: p.id }).update({ status: 'voided' });
    await postReverse(trx, actor, { sourceType: 'payable', sourceId: p.id, description: `Voids ${p.payable_number}: ${r.reason}` });
    await audit(trx, actor, 'payable.voided', 'payable', p.id, { after: { reason: r.reason } });
  },
});

const paidSql = "(SELECT coalesce(sum(l.amount), 0) FROM voucher_lines l JOIN payment_vouchers v ON v.id = l.voucher_id WHERE l.payable_id = b.id AND v.status = 'paid')";
const payables = () => db('payables as b').leftJoin('suppliers as s', 's.id', 'b.supplier_id').leftJoin('users as u', 'u.id', 'b.claimant_id').leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('b.*', db.raw(`coalesce(s.name::text, ${fullNameSql()}) as payee_name, ${paidSql} as paid, CASE WHEN b.status = 'approved' THEN b.total - ${paidSql} ELSE 0 END as outstanding`));
export const listPayables = (f) => {
  const q = payables();
  for (const [k, col] of Object.entries({ kind: 'b.kind', status: 'b.status', supplierId: 'b.supplier_id' })) if (f[k]) q.where(col, f[k]);
  if (f.unpaid === 'true') q.where('b.status', 'approved').whereRaw(`b.total > ${paidSql}`);
  return paginate(q, f, [{ column: 'b.due_on' }, 'b.id']);
};
export const myClaims = (actor) => payables().where('b.claimant_id', actor.id).orderBy('b.created_at', 'desc');
export const getPayable = async (actor, id) => {
  const b = await payables().where('b.id', id).first();
  if (!b || (b.claimant_id !== actor.id && !can(actor, 'ledger.read') && !can(actor, 'payables.manage'))) throw new HttpError(404, 'Bill not found');
  return { ...b, lines: await db('payable_lines as l').join('ledger_accounts as a', 'a.id', 'l.account_id').where('l.parent_id', id).select('l.*', 'a.code as account_code', 'a.name as account_name') };
};
export const payableFile = async (actor, id) => {
  const b = await getPayable(actor, id);
  if (!b.file_id) throw new HttpError(404, 'No file was attached');
  return b.file_id;
};

// ---- Payment vouchers ----

export const createVoucher = (actor, b) => db.transaction(async (trx) => {
  const ids = b.payables.map((p) => p.payableId);
  const bills = await trx('payables').whereIn('id', ids).orderBy('id').forUpdate();
  if (bills.length !== new Set(ids).size || ids.length !== new Set(ids).size) throw new HttpError(400, 'Name each bill once');
  const payees = new Set(bills.map((p) => p.supplier_id ?? p.claimant_id));
  if (payees.size !== 1) throw new HttpError(400, 'One voucher pays one supplier or one member of staff');
  const taken = Object.fromEntries((await trx('voucher_lines as l').join('payment_vouchers as v', 'v.id', 'l.voucher_id').whereIn('l.payable_id', ids).whereIn('v.status', ['awaiting_approval', 'approved', 'paid'])
    .groupBy('l.payable_id').select('l.payable_id', trx.raw('sum(l.amount) as n'))).map((r) => [r.payable_id, r.n]));
  for (const p of bills) {
    const want = b.payables.find((x) => x.payableId === p.id).amount;
    if (p.status !== 'approved') throw new HttpError(409, `${p.payable_number} is not approved`);
    if (cents(want) > cents(p.total) - cents(taken[p.id] ?? 0)) throw new HttpError(409, `${p.payable_number} has ${sle(money(cents(p.total) - cents(taken[p.id] ?? 0)))} left to pay`);
  }
  const [v] = await trx('payment_vouchers').insert({
    voucher_number: await nextNumber(trx, 'voucher', thisYear()), supplier_id: bills[0].supplier_id, claimant_id: bills[0].claimant_id, total: total(b.payables), method: b.method, bank_account_id: b.bankAccountId ?? null, note: b.note ?? null, created_by: actor.id,
  }).returning('*');
  await trx('voucher_lines').insert(b.payables.map((p) => ({ voucher_id: v.id, payable_id: p.payableId, amount: p.amount })));
  await requestApproval(trx, actor, { kind: 'voucher.approve', entityType: 'payment_voucher', entityId: v.id, reason: b.note || `Payment voucher ${v.voucher_number}`, payload: { number: v.voucher_number, total: v.total } });
  return v;
});
registerApproval('voucher.approve', {
  permission: 'approve.payable',
  apply: async (trx, r, actor) => {
    const v = await lock(trx, 'payment_vouchers', r.entity_id, 'Voucher');
    if (v.claimant_id === actor.id) throw new HttpError(403, 'You cannot approve a payment to yourself');
    await trx('payment_vouchers').where({ id: v.id }).update({ status: 'approved', approval_id: r.id, approved_by: actor.id });
    await audit(trx, actor, 'voucher.approved', 'payment_voucher', v.id);
  },
  reject: (trx, r) => trx('payment_vouchers').where({ id: r.entity_id }).update({ status: 'rejected' }),
});
export const payVoucher = (actor, id, { reference }) => db.transaction(async (trx) => {
  const v = await lock(trx, 'payment_vouchers', id, 'Voucher');
  if (v.status !== 'approved') throw new HttpError(409, `This voucher is ${v.status.replace('_', ' ')}`);
  if (v.approved_by === actor.id) throw new HttpError(403, 'Someone else must pay a voucher you approved');
  if (v.claimant_id === actor.id) throw new HttpError(403, 'You cannot pay yourself');
  const [after] = await trx('payment_vouchers').where({ id }).update({ status: 'paid', paid_by: actor.id, paid_at: trx.fn.now(), reference }).returning('*');
  await post(trx, actor, {
    description: `${v.voucher_number} ${reference}`, sourceType: 'payment_voucher', sourceId: id,
    lines: [{ account: v.supplier_id ? '#payables' : '#claims_payable', debit: v.total }, { account: await bankLedger(trx, v.method, v.bank_account_id), credit: v.total }],
  });
  await audit(trx, actor, 'voucher.paid', 'payment_voucher', id, { after });
  return after;
});
export const cancelVoucher = (actor, id, reason) => db.transaction(async (trx) => {
  const v = await lock(trx, 'payment_vouchers', id, 'Voucher');
  if (v.status !== 'approved') throw new HttpError(409, 'Only an approved, unpaid voucher can be cancelled');
  await trx('payment_vouchers').where({ id }).update({ status: 'cancelled' });
  await audit(trx, actor, 'voucher.cancelled', 'payment_voucher', id, { after: { reason } });
});
const vouchers = () => db('payment_vouchers as v').leftJoin('suppliers as s', 's.id', 'v.supplier_id').leftJoin('users as u', 'u.id', 'v.claimant_id').leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('v.*', 's.payment_details', db.raw(`coalesce(s.name::text, ${fullNameSql()}) as payee_name`));
export const listVouchers = (f) => paginate(vouchers().modify((q) => { if (f.status) q.where('v.status', f.status); if (f.supplierId) q.where('v.supplier_id', f.supplierId); }), f, [{ column: 'v.created_at', order: 'desc' }, 'v.id']);
export const getVoucher = async (id) => {
  const v = await vouchers().where('v.id', id).first();
  if (!v) throw new HttpError(404, 'Voucher not found');
  return { ...v, payables: await db('voucher_lines as l').join('payables as b', 'b.id', 'l.payable_id').where('l.voucher_id', id).select('b.id', 'b.payable_number', 'b.supplier_reference', 'b.total', 'l.amount') };
};
