// What each student owed, or was owed, when the old books closed. One figure per student, not the old invoices and receipts:
// those stay in the old books, and sourceReference says where.
import { addCredit, reverseCredit } from '../finance/adjustments.js';
import { addDays, cents, latestEnrolment, lockStudent, money, sle, thisYear, today, total } from '../finance/common.js';
import { makePlan, useAccountCredit } from '../finance/invoices.js';
import { post } from '../finance/ledger.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { isDate, readAmount, registerImport, studentsByNumber, USED } from './engine.js';

const live = (conn, table) => conn(`${table} as x`).join('import_batches as b', 'b.id', 'x.import_batch_id').where({ 'x.kind': 'opening', 'b.status': 'committed' });

const loadOne = async (trx, actor, batch, approval, { student, balance, asOf, dueOn }, sourceReference) => {
  if (!balance) return null;
  await lockStudent(trx, student.id);
  const e = await latestEnrolment(trx, student.id);
  const label = `Balance brought forward, ${asOf}`;
  const note = sourceReference ? `${label} (${sourceReference})` : label;
  const dims = { campus_id: e?.campus_id, programme_id: e?.programme_id, department_id: e?.department_id };
  const amount = Math.abs(balance);
  if (balance > 0) {
    const [i] = await trx('student_invoices').insert({
      invoice_number: await nextNumber(trx, 'invoice', thisYear()), student_id: student.id, kind: 'opening', note, enrolment_id: e?.id ?? null, campus_id: e?.campus_id ?? null, programme_id: e?.programme_id ?? null,
      intake_id: e?.intake_id ?? null, lines: JSON.stringify([{ label, feeType: 'other', amount }]), total_amount: amount, created_by: batch.created_by, import_batch_id: batch.id,
    }).returning('*');
    const plan = await makePlan(trx, { invoiceId: i.id, kind: 'standard', rows: [{ seq: 1, due_on: dueOn, amount }] });
    // Loading old debts must not send everyone an overdue notice at once. Finance decides how to tell them.
    if (dueOn < today()) await trx.raw("INSERT INTO fee_reminders (instalment_id, kind) SELECT id, 'overdue' FROM plan_instalments WHERE plan_id = ?", [plan.id]);
    await post(trx, actor, { date: asOf, description: `${label}: ${i.invoice_number}`, sourceType: 'student_invoice', sourceId: i.id, dims, lines: [{ account: '#receivables', debit: amount }, { account: '#opening_balances', credit: amount }] });
    await useAccountCredit(trx, actor, student.id, i.id);
    return i.id;
  }
  const [c] = await trx('student_credits').insert({
    credit_number: await nextNumber(trx, 'credit_note', thisYear()), kind: 'opening', student_id: student.id, amount, breakdown: '[]', reason: note, approval_id: approval.id, created_by: batch.created_by, import_batch_id: batch.id,
  }).returning('*');
  await post(trx, actor, { date: asOf, description: `${label}: ${c.credit_number}`, sourceType: 'student_credit', sourceId: c.id, dims, lines: [{ account: '#opening_balances', debit: amount }, { account: '#receivables', credit: amount }] });
  await useAccountCredit(trx, actor, student.id);
  return c.id;
};

registerImport('fees', {
  manage: 'fees.manage', approve: 'approve.journal', max: 1000,
  columns: {
    studentNumber: { required: true, help: 'The student number in this system' },
    balance: { required: true, help: 'In SLE. Above zero is owed by the student, below zero is owed to the student' },
    asOf: { required: true, help: 'The day the old books closed, YYYY-MM-DD' },
    dueOn: { help: 'When the balance is due, YYYY-MM-DD. Blank means the asOf date' },
    totalBilled: { help: 'All fees billed in the old books. With totalPaid, it must explain the balance' },
    totalPaid: { help: 'All payments and discounts in the old books' },
    sourceReference: { help: 'Where the figure is in the old books, for example a ledger page' },
  },
  context: async (conn, rows) => {
    const students = await studentsByNumber(conn, rows);
    const ids = [...students.values()].map((s) => s.id);
    return {
      students,
      opened: new Set([...await live(conn, 'student_invoices').whereIn('x.student_id', ids).pluck('x.student_id'), ...await live(conn, 'student_credits').whereIn('x.student_id', ids).pluck('x.student_id')]),
      billed: new Set(await conn('student_invoices').whereIn('student_id', ids).whereNot('kind', 'opening').pluck('student_id')),
      closed: await conn('financial_periods').where({ status: 'closed' }),
    };
  },
  check: (ctx, r, { errors, warnings, once }) => {
    const student = ctx.students.get(r.studentNumber.toLowerCase());
    if (r.studentNumber && !student) errors.push(`student ${r.studentNumber} does not exist`);
    if (r.studentNumber) once([r.studentNumber]);
    const [balance, billed, paid] = ['balance', 'totalBilled', 'totalPaid'].map((c) => {
      const v = r[c] ? readAmount(r[c]) : null;
      if (r[c] && v === null) errors.push(`${c} must be an amount such as 1250.50`);
      return v;
    });
    if (Boolean(r.totalBilled) !== Boolean(r.totalPaid)) errors.push('give both totalBilled and totalPaid, or neither');
    if (billed !== null && paid !== null && balance !== null && cents(billed) - cents(paid) !== cents(balance)) errors.push(`totalBilled less totalPaid is ${sle(money(cents(billed) - cents(paid)))}, not the balance`);
    for (const c of ['asOf', 'dueOn']) if (r[c] && !isDate(r[c])) errors.push(`${c} must be a real date written YYYY-MM-DD`);
    if (isDate(r.asOf)) {
      if (r.asOf > today()) errors.push('asOf cannot be in the future');
      if (ctx.closed.some((p) => r.asOf >= p.starts_on && r.asOf <= p.ends_on)) errors.push('asOf falls in a closed financial period');
      if (r.asOf < addDays(today(), -3650)) warnings.push('asOf is more than ten years ago');
    }
    if (student && ctx.opened.has(student.id)) errors.push('this student already has an imported balance');
    if (student && ctx.billed.has(student.id)) warnings.push('this student has already been billed here. Make sure the balance does not include those invoices');
    if (balance === 0) warnings.push('the balance is zero, so nothing will be added');
    return { student, balance, asOf: r.asOf, dueOn: r.dueOn || r.asOf };
  },
  totals: (items) => {
    const owing = items.filter((i) => i.resolved.balance > 0);
    const credit = items.filter((i) => i.resolved.balance < 0);
    const sum = (list) => Math.abs(total(list, (i) => i.resolved.balance));
    return { rows: items.length, studentsOwing: owing.length, amountOwed: sum(owing), studentsInCredit: credit.length, amountInCredit: sum(credit), net: total(items, (i) => i.resolved.balance) };
  },
  load: async (trx, actor, batch, items, approval) => {
    const ids = new Map();
    for (const i of [...items].sort((a, b) => a.resolved.student.id.localeCompare(b.resolved.student.id))) ids.set(i, await loadOne(trx, actor, batch, approval, i.resolved, i.raw.sourceReference));
    return items.map((i) => ids.get(i));
  },
  // Posted money is never deleted. Each balance is cancelled by an opposite entry.
  undo: async (trx, actor, batch, approval) => {
    const invoices = await trx('student_invoices').where({ import_batch_id: batch.id }).orderBy('student_id');
    const credits = await trx('student_credits').where({ import_batch_id: batch.id }).orderBy('student_id');
    for (const id of [...new Set([...invoices, ...credits].map((x) => x.student_id))].sort()) await lockStudent(trx, id);
    if (await trx('invoice_balances').whereIn('invoice_id', invoices.map((i) => i.id)).whereRaw('balance <> total_amount').first('invoice_id')) throw new HttpError(409, USED);
    for (const invoice of invoices) {
      await addCredit(trx, actor, {
        invoice, kind: 'credit_note', breakdown: [{ line: 0, label: invoice.lines[0].label, amount: invoice.total_amount }], reason: `Import undone: ${approval.reason}`, approvalId: approval.id, debitAccount: '#opening_balances',
      });
    }
    for (const c of credits) await reverseCredit(trx, actor, c, { reason: approval.reason, approvalId: approval.id });
  },
});
