// Credits, agreed payment plans, penalties, holds and reminders. Everything that changes what a student owes needs a second person.
import db from '../config/db.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate } from '../utils/rows.js';
import { addDays, assertStudent, cents, find, fullNameSql, latestEnrolment, limitToStudents, lock, lockStudent, money, scopeOf, sle, thisYear, today, total } from './common.js';
import { balanceOf, issueInvoice, makePlan, releaseSource, useAccountCredit } from './invoices.js';
import { post, postReverse } from './ledger.js';

const scopeFor = async (trx, studentId) => scopeOf(await latestEnrolment(trx, studentId));

// ---- Credits ----

// What is left to credit on each invoice line. This is what stops a discount and a scholarship covering the same fee twice.
const openLines = async (trx, invoice) => {
  const left = invoice.lines.map((l) => cents(l.amount));
  for (const c of await trx('student_credits').where({ invoice_id: invoice.id })) for (const b of c.breakdown) left[b.line] -= cents(b.amount);
  return left;
};
// Spreads an amount over the lines it may cover. Returns what fits.
export const spread = async (trx, invoice, amount, covers = () => true) => {
  const left = await openLines(trx, invoice);
  let need = cents(amount);
  const breakdown = [];
  invoice.lines.forEach((l, line) => {
    const part = covers(l) ? Math.min(need, left[line]) : 0;
    if (part > 0) breakdown.push({ line, label: l.label, amount: money(part) });
    need -= Math.max(0, part);
  });
  return breakdown;
};

const DEBIT = { credit_note: '#credit_notes', discount: '#discounts', waiver: '#discounts', write_off: '#bad_debts', scholarship: '#scholarships' };

// The caller holds the student lock.
export const addCredit = async (trx, actor, { invoice, kind, breakdown, reason, approvalId, awardId = null, debitAccount = DEBIT[kind] }) => {
  const amount = total(breakdown);
  const [c] = await trx('student_credits').insert({
    credit_number: await nextNumber(trx, 'credit_note', thisYear()), kind, student_id: invoice.student_id, invoice_id: invoice.id, award_id: awardId, amount,
    breakdown: JSON.stringify(breakdown), reason, approval_id: approvalId, created_by: actor?.id ?? null,
  }).returning('*');
  const department = invoice.programme_id && (await trx('programmes').where({ id: invoice.programme_id }).first('department_id')).department_id;
  await post(trx, actor, {
    description: `${c.credit_number} on ${invoice.invoice_number}`, sourceType: 'student_credit', sourceId: c.id,
    dims: { campus_id: invoice.campus_id, programme_id: invoice.programme_id, department_id: department },
    lines: [{ account: debitAccount, debit: amount }, { account: '#receivables', credit: amount }],
  });
  await audit(trx, actor, `credit.${kind}`, 'student_credit', c.id, { after: c });
  await useAccountCredit(trx, actor, invoice.student_id, invoice.id);
  return c;
};

export const requestCredit = (actor, b) => db.transaction(async (trx) => {
  const invoice = await find(trx, 'student_invoices', b.invoiceId, 'Invoice');
  await assertStudent(trx, actor, 'fees.adjust', invoice.student_id);
  await checkCredit(trx, invoice, b);
  return requestApproval(trx, actor, {
    kind: 'fee.credit', entityType: 'student_invoice', entityId: invoice.id, reason: b.reason, payload: { kind: b.kind, amount: b.amount, invoiceNumber: invoice.invoice_number },
    scope: await scopeFor(trx, invoice.student_id),
  });
});
const checkCredit = async (trx, invoice, { kind, amount }) => {
  const room = money((await openLines(trx, invoice)).reduce((a, n) => a + n, 0));
  if (amount > room) throw new HttpError(409, `At most ${sle(room)} of this invoice can still be credited`);
  const { balance } = await balanceOf(trx, invoice.id);
  if (kind === 'write_off' && amount > balance) throw new HttpError(409, `Only the unpaid ${sle(balance)} can be written off`);
  const fixed = await trx('student_credits as c').join('scholarship_awards as w', 'w.id', 'c.award_id').join('scholarship_schemes as s', 's.id', 'w.scheme_id')
    .where({ 'c.invoice_id': invoice.id, 's.can_combine': false }).groupBy('w.id', 's.name').having(trx.raw('sum(c.amount) > 0')).first('s.name');
  if (fixed && ['discount', 'waiver'].includes(kind)) throw new HttpError(409, `${fixed.name} cannot be combined with another discount`);
};
registerApproval('fee.credit', {
  permission: 'approve.fee_adjustment',
  apply: async (trx, r, actor) => {
    const { student_id: studentId } = await find(trx, 'student_invoices', r.entity_id, 'Invoice');
    await lockStudent(trx, studentId);
    const invoice = await find(trx, 'student_invoices', r.entity_id, 'Invoice');
    await checkCredit(trx, invoice, r.payload);
    await addCredit(trx, actor, { invoice, kind: r.payload.kind, breakdown: await spread(trx, invoice, r.payload.amount), reason: r.reason, approvalId: r.id });
  },
});

export const requestCreditReversal = (actor, id, reason) => db.transaction(async (trx) => {
  const c = await find(trx, 'student_credits', id, 'Credit');
  await assertStudent(trx, actor, 'fees.adjust', c.student_id);
  if (c.kind === 'opening') throw new HttpError(409, 'This balance was imported. Undo the import instead');
  if (c.reverses_id || await trx('student_credits').where({ reverses_id: id }).first('id')) throw new HttpError(409, 'This credit cannot be reversed');
  return requestApproval(trx, actor, { kind: 'fee.credit_reversal', entityType: 'student_credit', entityId: id, reason, payload: { creditNumber: c.credit_number, amount: c.amount }, scope: await scopeFor(trx, c.student_id) });
});
// A credit is taken back by a second, negative row. The caller holds the student lock.
export const reverseCredit = async (trx, actor, c, { reason, approvalId }) => {
  await releaseSource(trx, actor, c.student_id, 'credit_id', c.id, c.amount);
  const [row] = await trx('student_credits').insert({
    credit_number: await nextNumber(trx, 'credit_note', thisYear()), kind: c.kind, student_id: c.student_id, invoice_id: c.invoice_id, award_id: c.award_id, amount: -c.amount, import_batch_id: c.import_batch_id,
    breakdown: JSON.stringify(c.breakdown.map((b) => ({ ...b, amount: -b.amount }))), reason: `Reverses ${c.credit_number}: ${reason}`, reverses_id: c.id, approval_id: approvalId, created_by: actor.id,
  }).returning('*');
  await postReverse(trx, actor, { sourceType: 'student_credit', sourceId: c.id, description: `Reverses ${c.credit_number}` });
  await audit(trx, actor, 'credit.reversed', 'student_credit', c.id, { after: row });
  await useAccountCredit(trx, actor, c.student_id);
};
registerApproval('fee.credit_reversal', {
  permission: 'approve.fee_adjustment',
  apply: async (trx, r, actor) => {
    const c = await find(trx, 'student_credits', r.entity_id, 'Credit');
    await lockStudent(trx, c.student_id);
    await reverseCredit(trx, actor, c, { reason: r.reason, approvalId: r.id });
  },
});

export const listCredits = (actor, f) => {
  const q = limitToStudents(db('student_credits as c').join('students as s', 's.id', 'c.student_id').join('persons as p', 'p.id', 's.person_id').leftJoin('student_invoices as i', 'i.id', 'c.invoice_id'), actor, 'fees.read', 'c.student_id')
    .select('c.*', 's.student_number', 'i.invoice_number', db.raw(`${fullNameSql()} as student_name`));
  if (f.studentId) q.where('c.student_id', f.studentId);
  if (f.kind) q.where('c.kind', f.kind);
  return paginate(q, f, [{ column: 'c.created_at', order: 'desc' }, 'c.id']);
};

// ---- Agreed payment plans ----

const checkPlan = async (trx, invoiceId, rows) => {
  const { balance } = await balanceOf(trx, invoiceId);
  if (balance <= 0) throw new HttpError(409, 'This invoice is already settled');
  if (cents(total(rows)) !== cents(balance)) throw new HttpError(400, `The instalments must add up to the unpaid ${sle(balance)}`);
  return balance;
};
export const requestPlan = (actor, invoiceId, { instalments, reason }) => db.transaction(async (trx) => {
  const invoice = await find(trx, 'student_invoices', invoiceId, 'Invoice');
  await assertStudent(trx, actor, 'fees.adjust', invoice.student_id);
  const rows = instalments.map((i) => ({ dueOn: i.dueOn, amount: i.amount, label: i.label })).sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  if (rows[0].dueOn < today()) throw new HttpError(400, 'An instalment cannot be due in the past');
  await checkPlan(trx, invoiceId, rows);
  return requestApproval(trx, actor, { kind: 'fee.payment_plan', entityType: 'student_invoice', entityId: invoiceId, reason, payload: { instalments: rows, invoiceNumber: invoice.invoice_number }, scope: await scopeFor(trx, invoice.student_id) });
});
registerApproval('fee.payment_plan', {
  permission: 'approve.fee_adjustment',
  apply: async (trx, r, actor) => {
    const invoice = await find(trx, 'student_invoices', r.entity_id, 'Invoice');
    await lockStudent(trx, invoice.student_id);
    const balance = await checkPlan(trx, invoice.id, r.payload.instalments);
    await trx('payment_plans').where({ invoice_id: invoice.id }).whereNull('superseded_at').update({ superseded_at: trx.fn.now() });
    await makePlan(trx, {
      invoiceId: invoice.id, kind: 'agreed', settledBefore: money(cents(invoice.total_amount) - cents(balance)), approvalId: r.id,
      rows: r.payload.instalments.map((i, n) => ({ seq: n + 1, label: i.label ?? null, due_on: i.dueOn, amount: i.amount })),
    });
    await audit(trx, actor, 'payment_plan.agreed', 'student_invoice', invoice.id, { after: r.payload });
  },
});

// ---- Late payment penalties ----

// Charges each overdue instalment once, under the College's approved policy.
export const runPenalties = (actor, { preview }) => db.transaction(async (trx) => {
  const policy = await getSetting('fees.late_penalty', trx);
  if (!policy) throw new HttpError(409, 'The College has not approved a late payment policy. Set fees.late_penalty first');
  const due = await trx('instalment_balances as n').join('student_invoices as i', 'i.id', 'n.invoice_id').join('students as s', 's.id', 'i.student_id')
    .whereNotIn('i.kind', ['penalty', 'opening']).where('n.outstanding', '>', 0).where('n.due_on', '<', addDays(today(), -policy.graceDays))
    .whereNotExists(trx('student_invoices as x').whereRaw('x.penalty_for_id = n.id').select(trx.raw('1')))
    .orderBy(['i.student_id', 'n.due_on']).select('n.id', 'n.outstanding', 'n.due_on', 'i.student_id', 'i.invoice_number', 's.student_number');
  const charges = due.map((d) => ({ ...d, penalty: policy.type === 'fixed' ? policy.value : money(Math.round((cents(d.outstanding) * policy.value) / 100)) })).filter((d) => d.penalty > 0);
  const result = { policy, count: charges.length, totalAmount: total(charges, (c) => c.penalty), charges: charges.map(({ id, ...c }) => c), preview: Boolean(preview) };
  if (preview) return result;
  for (const c of charges) {
    await lockStudent(trx, c.student_id);
    await issueInvoice(trx, actor, {
      studentId: c.student_id, kind: 'penalty', penaltyForId: c.id, dueOn: today(), note: `Late payment of ${c.invoice_number}, due ${c.due_on}`,
      lines: [{ label: `Late payment penalty (${c.invoice_number})`, feeType: 'penalty', amount: c.penalty }],
    });
  }
  return result;
});

// ---- Financial holds ----

export const requestHold = (actor, studentId, { services, reason }) => db.transaction(async (trx) => {
  await assertStudent(trx, actor, 'fees.adjust', studentId);
  await checkHold(trx, services);
  return requestApproval(trx, actor, { kind: 'student.financial_hold', entityType: 'student', entityId: studentId, reason, payload: { services }, scope: await scopeFor(trx, studentId) });
});
const checkHold = async (trx, services) => {
  const policy = await getSetting('fees.hold_policy', trx);
  if (!policy) throw new HttpError(409, 'The College has not approved a hold policy. Set fees.hold_policy first');
  const bad = services.filter((s) => !policy.services.includes(s));
  if (bad.length) throw new HttpError(400, `The hold policy does not cover: ${bad.join(', ')}`);
};
registerApproval('student.financial_hold', {
  permission: 'approve.fee_adjustment',
  apply: async (trx, r, actor) => {
    await checkHold(trx, r.payload.services);
    await trx('financial_holds').insert({ student_id: r.entity_id, services: r.payload.services, reason: r.reason, approval_id: r.id });
    await audit(trx, actor, 'financial_hold.placed', 'student', r.entity_id, { after: r.payload });
  },
});
export const releaseHold = (actor, id, note) => db.transaction(async (trx) => {
  const h = await lock(trx, 'financial_holds', id, 'Hold');
  await assertStudent(trx, actor, 'fees.adjust', h.student_id);
  if (h.released_at) throw new HttpError(409, 'This hold is already released');
  await trx('financial_holds').where({ id }).update({ released_by: actor.id, released_at: trx.fn.now(), release_note: note });
  await audit(trx, actor, 'financial_hold.released', 'student', h.student_id, { after: { note } });
});
// For other modules: true when an approved hold covers this service. Used for registration, transcript and certificate.
export const isHeld = async (studentId, service, conn = db) =>
  Boolean(await conn('financial_holds').where({ student_id: studentId }).whereNull('released_at').whereRaw('? = ANY(services)', [service]).first('id'));
export const assertNotHeld = async (trx, studentId, service) => {
  if (await isHeld(studentId, service, trx)) throw new HttpError(409, `An approved financial hold covers this (${service}). Finance can release it`);
};

// ---- Reminders (run by npm run jobs) ----

export const sendFeeReminders = () => db.transaction(async (trx) => {
  const soon = addDays(today(), await getSetting('fees.reminder_days_before', trx));
  const due = await trx('instalment_balances as n').join('student_invoices as i', 'i.id', 'n.invoice_id').join('students as s', 's.id', 'i.student_id').where('n.outstanding', '>', 0).where('n.due_on', '<=', soon)
    .whereNotExists(trx('fee_reminders as r').whereRaw("r.instalment_id = n.id AND r.kind = CASE WHEN n.due_on < ? THEN 'overdue' ELSE 'due_soon' END", [today()]).select(trx.raw('1')))
    .select('n.id', 'n.due_on', 'n.outstanding', 'i.invoice_number', 's.person_id').limit(500);
  for (const d of due) {
    const overdue = d.due_on < today();
    const { rowCount } = await trx.raw('INSERT INTO fee_reminders (instalment_id, kind) VALUES (?, ?) ON CONFLICT DO NOTHING', [d.id, overdue ? 'overdue' : 'due_soon']);
    if (!rowCount) continue;
    await notifyPerson(trx, d.person_id, overdue ? 'fee_overdue' : 'fee_due_soon', `${d.invoice_number}: ${overdue ? 'payment overdue' : 'payment due soon'}`,
      `${sle(d.outstanding)} on invoice ${d.invoice_number} ${overdue ? 'was' : 'is'} due on ${d.due_on}. Sign in to see how to pay. If you have already paid, please upload your proof of payment.`, { category: 'finance' });
  }
  return due.length;
});
