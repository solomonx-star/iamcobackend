import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, paginate, pick } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { nextNumber } from './settings.service.js';

// ---- Fee items and class fees ----

export const createFeeItems = (actor, fees) => db.transaction(async (trx) => {
  const titles = fees.map((f) => f.title.trim().toLowerCase());
  if (new Set(titles).size !== titles.length) throw new HttpError(400, 'Duplicate fee titles in request');
  const rows = await trx('fee_items').insert(fees.map((f) => ({ title: f.title.trim(), amount: f.amount, created_by: actor.id }))).returning('*');
  await audit(trx, actor, 'fee_items.created', 'fee_item', null, { after: { fees } });
  return rows.map(out);
});
export const listFeeItems = async () => (await db('fee_items').orderBy('title')).map(out);

export const setClassFees = (actor, classId, fees) => db.transaction(async (trx) => {
  if (!(await trx('class_groups').where({ id: classId }).forUpdate().first('id'))) throw new HttpError(404, 'Class not found');
  const before = await trx('class_fees').where({ class_id: classId });
  await trx('class_fees').where({ class_id: classId }).del();
  await trx('class_fees').insert(fees.map((f) => ({ class_id: classId, fee_item_id: f.fee, amount: f.amount })));
  await audit(trx, actor, 'class_fees.set', 'class', classId, { before, after: { fees } });
});

// ---- Fee structures ----

const structureQuery = (conn = db) => conn('fee_structures as f').leftJoin('class_groups as c', 'c.id', 'f.class_id').leftJoin('students as s', 's.id', 'f.student_id')
  .leftJoin('persons as p', 'p.id', 's.person_id').whereNull('f.archived_at')
  .select('f.*', 'c.name as class_name', conn.raw("p.first_name || ' ' || p.last_name as student_name"))
  .select(conn.raw('EXISTS (SELECT 1 FROM student_invoices i WHERE i.fee_structure_id = f.id) AS is_assigned'));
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
  const particulars = (b.particulars ?? old.particulars).map((p) => ({ label: p.label.trim(), amount: Number(p.amount) }));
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
export const createStructure = (actor, b) => db.transaction(async (trx) => {
  const [f] = await trx('fee_structures').insert({ ...structureRow(b), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'fee_structure.created', 'fee_structure', f.id, { after: f });
  return structureView(await loadStructure(trx, f.id));
});
// Invoices already issued keep the amounts they were issued with.
export const updateStructure = (actor, id, b) => db.transaction(async (trx) => {
  const before = await loadStructure(trx, id);
  await trx('fee_structures').where({ id }).update(structureRow(b, before));
  const after = await loadStructure(trx, id);
  await audit(trx, actor, 'fee_structure.updated', 'fee_structure', id, { before, after });
  return structureView(after);
});
export const archiveStructure = (actor, id) => db.transaction(async (trx) => {
  const f = await loadStructure(trx, id);
  await trx('fee_structures').where({ id }).update({ archived_at: trx.fn.now() });
  await audit(trx, actor, 'fee_structure.archived', 'fee_structure', id, { before: f });
  return structureView(f);
});

// ---- Invoices ----

const invoiceQuery = (conn = db) => conn('student_invoices as i').join('students as s', 's.id', 'i.student_id').join('persons as p', 'p.id', 's.person_id')
  .leftJoin('class_groups as c', 'c.id', 'i.class_id')
  .select('i.*', 's.student_number', 's.person_id', 'p.email', 'c.name as class_name', conn.raw("p.first_name || ' ' || p.last_name as student_name"))
  .select(conn.raw('(SELECT coalesce(sum(amount), 0) FROM fee_payments f WHERE f.invoice_id = i.id) AS paid')).orderBy('i.created_at');

// The front end shows what has been paid against each line, so payments fill the lines in order.
const invoiceView = (i) => {
  let left = Math.round(i.paid * 100);
  const fees = i.lines.map((l) => {
    const paid = Math.min(left, Math.round(l.amount * 100));
    left -= paid;
    return { label: l.label, fee: { _id: l.feeItemId ?? null, title: l.label, amount: l.amount }, amount: l.amount, paid: paid / 100 };
  });
  const balance = (Math.round(i.total_amount * 100) - Math.round(i.paid * 100)) / 100;
  return {
    _id: i.id, invoiceNumber: i.invoice_number, student: { _id: i.student_id, fullName: i.student_name, email: i.email, studentProfile: { registrationNumber: i.student_number } },
    class: i.class_id && { _id: i.class_id, name: i.class_name }, fees, totalAmount: i.total_amount, paidAmount: i.paid, balance, currency: i.currency,
    status: balance <= 0 ? 'paid' : i.paid > 0 ? 'partial' : 'unpaid', createdAt: i.created_at, updatedAt: i.created_at,
  };
};

const issue = async (trx, actor, { studentId, classId, structure, termId }) => {
  const lines = structure ? structure.particulars
    : (await trx('class_fees as cf').join('fee_items as f', 'f.id', 'cf.fee_item_id').where('cf.class_id', classId).orderBy('f.title').select('f.id', 'f.title', 'cf.amount'))
      .map((f) => ({ label: f.title, amount: f.amount, feeItemId: f.id }));
  if (!lines.length || sumOf(lines) <= 0) throw new HttpError(404, "No fees assigned to student's class");
  const [row] = await trx('student_invoices').insert({
    invoice_number: await nextNumber(trx, 'invoice', new Date().getFullYear()), student_id: studentId, class_id: classId ?? null,
    fee_structure_id: structure?.id ?? null, term_id: termId ?? null, lines: JSON.stringify(lines), total_amount: sumOf(lines), created_by: actor.id,
  }).onConflict().ignore().returning('id');
  if (!row) return null;
  await audit(trx, actor, 'invoice.issued', 'student_invoice', row.id, { after: { studentId, lines } });
  return row.id;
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

export const billClass = (actor, { classId, feeStructureId, termId }) => db.transaction(async (trx) => {
  const structure = feeStructureId ? await loadStructure(trx, feeStructureId) : null;
  if (structure && (structure.student_id || (structure.class_id && structure.class_id !== classId))) throw new HttpError(409, 'That fee structure is for someone else');
  const students = await trx('class_members').where({ class_id: classId }).whereNull('left_at').pluck('student_id');
  let assigned = 0;
  for (const studentId of students) if (await issue(trx, actor, { studentId, classId, structure, termId })) assigned += 1;
  return { assigned, skipped: students.length - assigned };
});

export const invoicesOf = async (studentId) => (await invoiceQuery().where('i.student_id', studentId)).map(invoiceView);
export const allInvoices = async () => (await invoiceQuery()).map(invoiceView);

// ---- Payments ----

const paymentQuery = (conn = db) => conn('fee_payments as f').join('student_invoices as i', 'i.id', 'f.invoice_id').join('students as s', 's.id', 'i.student_id')
  .join('users as u', 'u.id', 'f.recorded_by').join('persons as p', 'p.id', 'u.person_id')
  .select('f.*', 'i.student_id', 'i.currency', 's.person_id', 'u.id as recorder_id', conn.raw("p.first_name || ' ' || p.last_name as recorder_name"))
  .select(conn.raw('EXISTS (SELECT 1 FROM fee_payments r WHERE r.reverses_id = f.id) AS is_reversed')).orderBy('f.created_at', 'desc');
const paymentView = ({ recorder_id, recorder_name, person_id, invoice_id, student_id, ...f }) => ({
  ...out(f), studentFee: invoice_id, student: student_id, recordedBy: { _id: recorder_id, fullName: recorder_name },
});

// Pays the oldest unpaid invoice unless one is named. One receipt belongs to one invoice.
export const recordPayment = (actor, studentId, b) => db.transaction(async (trx) => {
  await trx('students').where({ id: studentId }).forUpdate().first('id'); // one payment per student at a time
  const invoices = (await invoiceQuery(trx).where('i.student_id', studentId)).map(invoiceView).filter((i) => i.balance > 0);
  const invoice = b.invoiceId ? invoices.find((i) => i._id === b.invoiceId) : invoices[0];
  if (!invoice) throw new HttpError(409, 'There is nothing to pay');
  if (b.amount > invoice.balance) throw new HttpError(400, `The balance on ${invoice.invoiceNumber} is SLE ${invoice.balance.toFixed(2)}`);
  const [row] = await trx('fee_payments').insert({
    receipt_number: await nextNumber(trx, 'receipt', new Date().getFullYear()), invoice_id: invoice._id, amount: b.amount, method: b.method,
    reference: b.reference || null, notes: b.notes || null, recorded_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'payment.recorded', 'fee_payment', row.id, { after: row });
  return paymentView(await paymentQuery(trx).where('f.id', row.id).first());
});
export const paymentsOf = async (studentId) => (await paymentQuery().where('i.student_id', studentId)).map(paymentView);

export const receipt = async (actor, id) => {
  const f = await paymentQuery().where('f.id', id).first();
  if (!f || (f.person_id !== actor.personId && !can(actor, 'fees.read'))) throw new HttpError(404, 'Payment not found');
  const invoice = invoiceView(await invoiceQuery().where('i.id', f.invoice_id).first());
  const institute = out(await db('institution').first());
  return { payment: { ...paymentView(f), student: { ...invoice.student, class: invoice.class } }, institute, studentFee: invoice };
};

export const requestReversal = (actor, id, reason) => db.transaction(async (trx) => {
  assertCan(actor, 'fees.record_payment');
  const f = await paymentQuery(trx).where('f.id', id).first();
  if (!f) throw new HttpError(404, 'Payment not found');
  if (f.reverses_id || f.is_reversed) throw new HttpError(409, 'This payment cannot be reversed');
  return requestApproval(trx, actor, { kind: 'payment.reversal', entityType: 'fee_payment', entityId: id, reason });
});
registerApproval('payment.reversal', {
  permission: 'approve.payment_reversal',
  apply: async (trx, r, actor) => {
    const f = await trx('fee_payments').where({ id: r.entity_id }).first();
    const [row] = await trx('fee_payments').insert({
      receipt_number: await nextNumber(trx, 'receipt', new Date().getFullYear()), invoice_id: f.invoice_id, amount: -f.amount, method: f.method,
      reference: f.reference, notes: `Reverses ${f.receipt_number}: ${r.reason}`, reverses_id: f.id, approval_id: r.id, recorded_by: actor.id,
    }).returning('*');
    await audit(trx, actor, 'payment.reversed', 'fee_payment', f.id, { after: row });
  },
});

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
  await audit(trx, actor, 'bank_account.deleted', 'bank_account', id, { before });
});
