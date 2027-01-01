import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, paginate, pick } from '../utils/rows.js';
import { can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { lockStudent, sle } from '../finance/common.js';
import { issueInvoice } from '../finance/invoices.js';
import * as finance from '../finance/payments.js';

// ---- Fee items and class fees ----

export const createFeeItems = (actor, fees) => db.transaction(async (trx) => {
  const titles = fees.map((f) => f.title.trim().toLowerCase());
  if (new Set(titles).size !== titles.length) throw new HttpError(400, 'Duplicate fee titles in request');
  const rows = await trx('fee_items').insert(fees.map((f) => ({ title: f.title.trim(), amount: f.amount, created_by: actor.id }))).returning('*');
  await audit(trx, actor, 'fee_items.created', 'fee_item', null, { after: { fees } });
  return rows.map(out);
});
export const listFeeItems = async () => (await db('fee_items').orderBy('title')).map(out);

const noPending = async (trx, kind, entityId) => {
  if (await trx('approval_requests').where({ kind, entity_id: entityId, status: 'pending' }).first('id')) throw new HttpError(409, 'A change to these fees already waits for approval');
};

// Bills the class now when the fees are the approved ones. New or changed fees first go to a second person.
export const assignClassFees = (actor, { classId, fees, feeStructureId, termId }) => db.transaction(async (trx) => {
  const group = await trx('class_groups').where({ id: classId }).forUpdate().first('id', 'name');
  if (!group) throw new HttpError(404, 'Class not found');
  if (!fees) return billClass(trx, actor, { classId, feeStructureId, termId });
  if (new Set(fees.map((f) => f.fee)).size !== fees.length) throw new HttpError(400, 'A fee is listed twice');
  const approved = await trx('class_fees').where({ class_id: classId }).whereNotNull('approval_id');
  const same = approved.length === fees.length && fees.every((f) => approved.some((a) => a.fee_item_id === f.fee && a.amount === Number(f.amount)));
  if (same) return billClass(trx, actor, { classId, feeStructureId, termId });
  await noPending(trx, 'class_fees.approve', classId);
  const titles = new Map((await trx('fee_items').whereIn('id', fees.map((f) => f.fee))).map((f) => [f.id, f.title]));
  if (titles.size !== fees.length) throw new HttpError(400, 'Unknown fee');
  const lines = fees.map((f) => ({ fee: f.fee, title: titles.get(f.fee), amount: Number(f.amount) }));
  const total = sumOf(lines);
  return { approval: await requestApproval(trx, actor, {
    kind: 'class_fees.approve', entityType: 'class', entityId: classId, reason: `Fees for class ${group.name}: ${sle(total)}`,
    payload: { className: group.name, fees: lines, total, feeStructureId: feeStructureId ?? null, termId: termId ?? null },
  }) };
});
registerApproval('class_fees.approve', {
  permission: 'approve.fee_schedule',
  apply: async (trx, r, actor) => {
    const { fees, feeStructureId, termId } = r.payload;
    await trx('class_groups').where({ id: r.entity_id }).forUpdate().first('id');
    const before = await trx('class_fees').where({ class_id: r.entity_id });
    await trx('class_fees').where({ class_id: r.entity_id }).del();
    await trx('class_fees').insert(fees.map((f) => ({ class_id: r.entity_id, fee_item_id: f.fee, amount: f.amount, approval_id: r.id })));
    await audit(trx, actor, 'class_fees.set', 'class', r.entity_id, { before, after: { fees } });
    await billClass(trx, actor, { classId: r.entity_id, feeStructureId, termId });
  },
});

// ---- Fee structures ----

const structureQuery = (conn = db) => conn('fee_structures as f').leftJoin('class_groups as c', 'c.id', 'f.class_id').leftJoin('students as s', 's.id', 'f.student_id')
  .leftJoin('persons as p', 'p.id', 's.person_id').whereNull('f.archived_at').whereNot('f.category', 'schedule') // approved schedules: src/finance
  .select('f.*', 'c.name as class_name', conn.raw("p.first_name || ' ' || p.last_name as student_name"))
  .select(conn.raw('EXISTS (SELECT 1 FROM student_invoices i WHERE i.fee_structure_id = f.id) AS is_assigned'))
  .select(conn.raw("(SELECT a.id FROM approval_requests a WHERE a.kind = 'fee_structure.approve' AND a.entity_id = f.id AND a.status = 'pending') AS pending_approval_id"));
const structureView = ({ class_name, student_name, ...f }) => ({
  ...out(f), classId: f.class_id && { _id: f.class_id, name: class_name }, studentId: f.student_id && { _id: f.student_id, fullName: student_name },
});
const loadStructure = async (conn, id) => {
  const f = await structureQuery(conn).where('f.id', id).first();
  if (!f) throw new HttpError(404, 'Fee structure not found');
  return f;
};
const structureRow = (b, old = {}) => {
  const category = b.category ?? old.category;
  const class_id = category === 'class' ? b.classId ?? old.class_id : null;
  const student_id = category === 'student' ? b.studentId ?? old.student_id : null;
  if (category === 'class' && !class_id) throw new HttpError(400, 'classId is required for class category');
  if (category === 'student' && !student_id) throw new HttpError(400, 'studentId is required for student category');
  const particulars = (b.particulars ?? old.particulars).map((p) => ({ label: p.label.trim(), amount: Number(p.amount), ...(p.feeType ? { feeType: p.feeType } : {}) }));
  return { category, class_id, student_id, particulars: JSON.stringify(particulars), total_amount: sumOf(particulars) };
};
// Adds in cents, so that 0.1 + 0.2 is 0.3.
const sumOf = (lines) => lines.reduce((t, l) => t + Math.round(l.amount * 100), 0) / 100;

export const listStructures = async (f) => {
  const q = structureQuery();
  for (const [k, col] of Object.entries({ category: 'f.category', classId: 'f.class_id', studentId: 'f.student_id' })) if (f[k]) q.where(col, f[k]);
  const page = await paginate(q, f, [{ column: 'f.created_at', order: 'desc' }, 'f.id']);
  return { ...page, data: page.data.map(structureView) };
};
export const getStructure = async (id) => structureView(await loadStructure(db, id));
const askApproval = (trx, actor, f, reason, change = null) => requestApproval(trx, actor, {
  kind: 'fee_structure.approve', entityType: 'fee_structure', entityId: f.id, reason,
  payload: { change, particulars: change ? JSON.parse(change.particulars) : f.particulars, total: change?.total_amount ?? f.total_amount, previousTotal: change ? f.total_amount : null },
});
export const createStructure = (actor, b) => db.transaction(async (trx) => {
  const [f] = await trx('fee_structures').insert({ ...structureRow(b), status: 'submitted', created_by: actor.id }).returning('*');
  await audit(trx, actor, 'fee_structure.created', 'fee_structure', f.id, { after: f });
  await askApproval(trx, actor, f, b.reason || 'New fee structure');
  return structureView(await loadStructure(trx, f.id));
});
// An approved structure keeps its amounts until the change is approved. Invoices already issued never change.
export const updateStructure = (actor, id, b) => db.transaction(async (trx) => {
  await trx('fee_structures').where({ id }).forUpdate().first('id');
  const before = await loadStructure(trx, id);
  await noPending(trx, 'fee_structure.approve', id);
  const change = structureRow(b, before);
  if (before.status === 'active') {
    await askApproval(trx, actor, before, b.reason || 'Change to a fee structure', change);
  } else {
    const [f] = await trx('fee_structures').where({ id }).update({ ...change, status: 'submitted' }).returning('*');
    await audit(trx, actor, 'fee_structure.updated', 'fee_structure', id, { before, after: f });
    await askApproval(trx, actor, f, b.reason || 'New fee structure');
  }
  return structureView(await loadStructure(trx, id));
});
registerApproval('fee_structure.approve', {
  permission: 'approve.fee_schedule',
  apply: async (trx, r, actor) => {
    const before = await loadStructure(trx, r.entity_id);
    await trx('fee_structures').where({ id: r.entity_id }).update({ ...r.payload.change, ...(r.payload.change ? { particulars: JSON.stringify(r.payload.particulars) } : {}), status: 'active', approval_id: r.id });
    await audit(trx, actor, 'fee_structure.approved', 'fee_structure', r.entity_id, { before, after: await loadStructure(trx, r.entity_id) });
  },
  reject: (trx, r) => trx('fee_structures').where({ id: r.entity_id, status: 'submitted' }).update({ status: 'draft' }),
});
export const archiveStructure = (actor, id) => db.transaction(async (trx) => {
  await trx('fee_structures').where({ id }).forUpdate().first('id');
  const f = await loadStructure(trx, id);
  await trx('approval_requests').where({ kind: 'fee_structure.approve', entity_id: id, status: 'pending' }).update({ status: 'cancelled', decided_by: actor.id, decided_at: trx.fn.now() });
  await trx('fee_structures').where({ id }).update({ archived_at: trx.fn.now() });
  await audit(trx, actor, 'fee_structure.archived', 'fee_structure', id, { before: f });
  return structureView(f);
});

// ---- Invoices ----

const invoiceQuery = (conn = db) => conn('student_invoices as i').join('students as s', 's.id', 'i.student_id').join('persons as p', 'p.id', 's.person_id')
  .leftJoin('class_groups as c', 'c.id', 'i.class_id')
  .select('i.*', 's.student_number', 's.person_id', 'p.email', 'c.name as class_name', conn.raw("p.first_name || ' ' || p.last_name as student_name"))
  .join('invoice_balances as b', 'b.invoice_id', 'i.id').select('b.paid', 'b.credited', 'b.balance').orderBy('i.created_at');

// The front end shows what has been paid against each line, so payments fill the lines in order.
const invoiceView = (i) => {
  let left = Math.round(i.paid * 100);
  const fees = i.lines.map((l) => {
    const paid = Math.min(left, Math.round(l.amount * 100));
    left -= paid;
    return { label: l.label, fee: { _id: l.feeItemId ?? null, title: l.label, amount: l.amount }, amount: l.amount, paid: paid / 100 };
  });
  return {
    _id: i.id, invoiceNumber: i.invoice_number, student: { _id: i.student_id, fullName: i.student_name, email: i.email, studentProfile: { registrationNumber: i.student_number } },
    class: i.class_id && { _id: i.class_id, name: i.class_name }, fees, totalAmount: i.total_amount, paidAmount: i.paid, creditedAmount: i.credited, balance: i.balance, currency: i.currency,
    status: i.balance <= 0 ? 'paid' : i.balance < i.total_amount ? 'partial' : 'unpaid', createdAt: i.created_at, updatedAt: i.created_at,
  };
};

const issue = async (trx, actor, { studentId, classId, structure, termId }) => {
  if (structure && structure.status !== 'active') throw new HttpError(409, 'This fee structure is not approved yet');
  const lines = structure ? structure.particulars
    : (await trx('class_fees as cf').join('fee_items as f', 'f.id', 'cf.fee_item_id').where('cf.class_id', classId).whereNotNull('cf.approval_id').orderBy('f.title').select('f.id', 'f.title', 'cf.amount'))
      .map((f) => ({ label: f.title, amount: f.amount, feeItemId: f.id }));
  if (!lines.length || sumOf(lines) <= 0) throw new HttpError(404, "No approved fees for the student's class");
  await lockStudent(trx, studentId);
  return (await issueInvoice(trx, actor, { studentId, lines, classId, structureId: structure?.id, termId }))?.id ?? null;
};
const currentClass = (trx, studentId) => trx('class_members').where({ student_id: studentId }).whereNull('left_at').orderBy('joined_at', 'desc').first('class_id');

export const billStudent = (actor, { studentId, feeStructureId, termId }) => db.transaction(async (trx) => {
  if (!(await trx('students').where({ id: studentId }).first('id'))) throw new HttpError(404, 'Student not found');
  const classId = (await currentClass(trx, studentId))?.class_id;
  const structure = feeStructureId ? await loadStructure(trx, feeStructureId) : null;
  if (structure && ((structure.class_id && structure.class_id !== classId) || (structure.student_id && structure.student_id !== studentId))) {
    throw new HttpError(409, 'That fee structure is for someone else');
  }
  if (!structure && !classId) throw new HttpError(404, 'The student is not in a class');
  const id = await issue(trx, actor, { studentId, classId, structure, termId });
  if (!id) throw new HttpError(409, 'The student has already been billed for these fees');
  return invoiceView(await invoiceQuery(trx).where('i.id', id).first());
});

async function billClass(trx, actor, { classId, feeStructureId, termId }) {
  const structure = feeStructureId ? await loadStructure(trx, feeStructureId) : null;
  if (structure && (structure.student_id || (structure.class_id && structure.class_id !== classId))) throw new HttpError(409, 'That fee structure is for someone else');
  const students = await trx('class_members').where({ class_id: classId }).whereNull('left_at').pluck('student_id');
  let assigned = 0;
  for (const studentId of students) if (await issue(trx, actor, { studentId, classId, structure, termId })) assigned += 1;
  return { assigned, skipped: students.length - assigned };
}

export const invoicesOf = async (studentId) => (await invoiceQuery().where('i.student_id', studentId)).map(invoiceView);
export const allInvoices = async () => (await invoiceQuery()).map(invoiceView);

// ---- Payments ----

const paymentQuery = (conn = db) => conn('fee_payments as f').join('students as s', 's.id', 'f.student_id').leftJoin('payments as y', 'y.id', 'f.payment_id')
  .leftJoin('users as u', 'u.id', 'f.recorded_by').leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('f.*', 's.person_id', 'u.id as recorder_id', conn.raw("coalesce(y.currency, 'SLE') as currency, p.first_name || ' ' || p.last_name as recorder_name"))
  .select(conn.raw('EXISTS (SELECT 1 FROM fee_payments r WHERE r.reverses_id = f.id) AS is_reversed')).orderBy('f.created_at', 'desc');
const paymentView = ({ recorder_id, recorder_name, person_id, invoice_id, student_id, ...f }) => ({
  ...out(f), studentFee: invoice_id, student: student_id, recordedBy: { _id: recorder_id, fullName: recorder_name },
});

// Pays the oldest unpaid invoice unless one is named. Cash gives a receipt now; anything else waits for a second person.
export const recordPayment = async (actor, studentId, b) => {
  const open = (await invoiceQuery().where('i.student_id', studentId)).filter((i) => i.balance > 0);
  const invoice = b.invoiceId ? open.find((i) => i.id === b.invoiceId) : open[0];
  if (!invoice) throw new HttpError(409, 'There is nothing to pay');
  const { payment, receipt: r } = await finance.recordPayment(actor, { studentId, invoiceId: invoice.id, amount: b.amount, method: b.method, reference: b.reference, note: b.notes });
  if (!r) return { ...out(payment), studentFee: invoice.id, student: studentId, receiptNumber: null };
  return paymentView(await paymentQuery().where('f.id', r.id).first());
};
export const paymentsOf = async (studentId) => (await paymentQuery().where('f.student_id', studentId)).map(paymentView);

export const receipt = async (actor, id) => {
  const f = await paymentQuery().where('f.id', id).first();
  if (!f || (f.person_id !== actor.personId && !can(actor, 'fees.read'))) throw new HttpError(404, 'Payment not found');
  const row = f.invoice_id && await invoiceQuery().where('i.id', f.invoice_id).first();
  const invoice = row ? invoiceView(row) : null;
  const institute = out(await db('institution').first());
  return { payment: { ...paymentView(f), student: invoice ? { ...invoice.student, class: invoice.class } : f.student_id }, institute, studentFee: invoice };
};
export const requestReversal = finance.requestReversal;

// ---- Bank accounts shown on invoices ----

const ACCOUNT = ['bankName', 'bankAddress', 'bankNo', 'bankLogo', 'instructions', 'accountHolderName', 'routingNumber', 'swiftCode', 'isActive'];
export const listAccounts = async (onlyActive) => (await db('bank_accounts').modify((q) => { if (onlyActive) q.where({ is_active: true }); }).orderBy('created_at', 'desc')).map(out);
export const getAccount = async (id, conn = db) => {
  const a = await conn('bank_accounts').where({ id }).first();
  if (!a) throw new HttpError(404, 'Account not found');
  return out(a);
};
export const createAccount = (actor, b) => db.transaction(async (trx) => {
  const [a] = await trx('bank_accounts').insert(pick(b, ACCOUNT)).returning('*');
  await audit(trx, actor, 'bank_account.created', 'bank_account', a.id, { after: a });
  return out(a);
});
export const updateAccount = (actor, id, change) => db.transaction(async (trx) => {
  const before = await getAccount(id, trx);
  const patch = pick(change === 'toggle' ? { isActive: !before.isActive } : change, ACCOUNT);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const [a] = await trx('bank_accounts').where({ id }).update(patch).returning('*');
  await audit(trx, actor, 'bank_account.updated', 'bank_account', id, { before, after: a });
  return out(a);
});
export const deleteAccount = (actor, id) => db.transaction(async (trx) => {
  const before = await getAccount(id, trx);
  await trx('bank_accounts').where({ id }).del();
  await trx('ledger_accounts').where({ id: before.ledgerAccountId }).del(); // refused when anything was posted to it
  await audit(trx, actor, 'bank_account.deleted', 'bank_account', id, { before });
});
