// Refunds of money on account: request, eligibility review, approval, payment, and confirmation by the provider where one is involved.
import db from '../config/db.js';
import { can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import logger from '../utils/logger.js';
import { paginate } from '../utils/rows.js';
import { sessionForCash } from './cashier.js';
import { assertStudent, cents, find, fullNameSql, isOwnStudent, latestEnrolment, limitToStudents, lock, lockStudent, money, scopeOf, sle, thisYear } from './common.js';
import { availableCredit } from './invoices.js';
import { bankLedger, post } from './ledger.js';
import { assertPayment, change, lockPayment } from './payments.js';
import { adapterFor, ProviderRefused, withTimeout } from './providers/index.js';

const LIVE = ['requested', 'awaiting_approval', 'approved', 'processing', 'paid'];

const lockRefund = async (trx, id) => {
  const r = await find(trx, 'refunds', id, 'Refund');
  if (r.payment_id) await lockPayment(trx, r.payment_id);
  else await lockStudent(trx, r.student_id);
  return lock(trx, 'refunds', id, 'Refund');
};
const assertRefund = (trx, actor, permission, r) => (r.student_id ? assertStudent(trx, actor, permission, r.student_id) : assertPayment(trx, actor, permission, r));
const save = async (trx, actor, r, patch, note) => {
  const [after] = await trx('refunds').where({ id: r.id }).update(patch).returning('*');
  await audit(trx, actor, `refund.${after.status}`, 'refund', r.id, { before: { status: r.status }, after: { ...patch, note } });
  return after;
};
const tell = async (trx, r, subject, text) => {
  const row = await (r.student_id ? trx('students').where({ id: r.student_id }) : trx('applications').where({ id: r.application_id })).first('person_id');
  await notifyPerson(trx, row.person_id, 'refund_update', `Refund ${r.refund_number}: ${subject}`, text, { category: 'finance' });
};

// A student may ask for their own. Staff may ask for a student, or for an application fee that was paid twice.
export const requestRefund = (actor, b) => db.transaction(async (trx) => {
  let studentId = b.studentId;
  let applicationId = null;
  const payment = b.paymentId && await lockPayment(trx, b.paymentId);
  if (payment?.application_id) {
    await assertPayment(trx, actor, 'fees.adjust', payment);
    if (payment.exception !== 'invoice_already_settled') throw new HttpError(409, 'This payment settled the application fee, so there is nothing to refund');
    applicationId = payment.application_id;
  } else {
    studentId ??= payment?.student_id ?? (await trx('students').where({ person_id: actor.personId }).first('id'))?.id;
    if (!studentId) throw new HttpError(403, 'Only students can do this');
    if (!(await isOwnStudent(trx, actor, studentId))) await assertStudent(trx, actor, 'fees.adjust', studentId);
    await lockStudent(trx, studentId);
    const free = await availableCredit(trx, studentId);
    if (b.amount > free) throw new HttpError(409, `Only money not used for fees can be refunded. ${sle(free)} is available`);
  }
  if (payment) {
    if (studentId && payment.student_id !== studentId) throw new HttpError(404, 'Payment not found');
    if (payment.status !== 'successful') throw new HttpError(409, `That payment is ${payment.status}`);
    const taken = (await trx('refunds').where({ payment_id: payment.id }).whereIn('status', LIVE).sum({ n: 'amount' }).first()).n ?? 0;
    if (cents(b.amount) > cents(payment.amount) - cents(taken)) throw new HttpError(409, 'That is more than is left of this payment');
  }
  const [r] = await trx('refunds').insert({
    refund_number: await nextNumber(trx, 'refund', thisYear()), student_id: applicationId ? null : studentId, application_id: applicationId, payment_id: b.paymentId ?? null,
    amount: b.amount, reason: b.reason, payee_details: b.payeeDetails, requested_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'refund.requested', 'refund', r.id, { after: { amount: r.amount, reason: r.reason } });
  return r;
});

export const reviewRefund = (actor, id, { eligible, note }) => db.transaction(async (trx) => {
  const r = await lockRefund(trx, id);
  await assertRefund(trx, actor, 'fees.adjust', r);
  if (r.status !== 'requested') throw new HttpError(409, `This refund is already ${r.status.replace('_', ' ')}`);
  if (!eligible) {
    const after = await save(trx, actor, r, { status: 'rejected', reviewed_by: actor.id, review_note: note });
    await tell(trx, r, 'not approved', note);
    return after;
  }
  const after = await save(trx, actor, r, { status: 'awaiting_approval', reviewed_by: actor.id, review_note: note });
  await requestApproval(trx, actor, {
    kind: 'refund.pay', entityType: 'refund', entityId: id, reason: note, payload: { refundNumber: r.refund_number, amount: r.amount }, scope: r.student_id ? scopeOf(await latestEnrolment(trx, r.student_id)) : {},
  });
  return after;
});
registerApproval('refund.pay', {
  permission: 'approve.refund',
  apply: async (trx, a, actor) => {
    const r = await lockRefund(trx, a.entity_id);
    if (r.requested_by === actor.id) throw new HttpError(403, 'Someone else must approve a refund you asked for');
    await save(trx, actor, r, { status: 'approved', approval_id: a.id, approved_by: actor.id });
  },
  reject: async (trx, a, actor) => {
    const r = await lockRefund(trx, a.entity_id);
    await save(trx, actor, r, { status: 'rejected' }, a.decision_note);
    await tell(trx, r, 'not approved', a.decision_note ?? 'The request was withdrawn.');
  },
});
export const cancelRefund = (actor, id) => db.transaction(async (trx) => {
  const r = await lockRefund(trx, id);
  if (r.requested_by !== actor.id) throw new HttpError(404, 'Refund not found');
  if (r.status !== 'requested') throw new HttpError(409, `This refund is already ${r.status.replace('_', ' ')}`);
  return save(trx, actor, r, { status: 'cancelled' });
});

const finish = async (trx, actor, r, patch) => {
  const after = await save(trx, actor, r, { status: 'paid', paid_at: new Date(), failure_note: null, ...patch });
  const e = r.student_id ? await latestEnrolment(trx, r.student_id) : null;
  await post(trx, actor, {
    description: `Refund ${r.refund_number}`, sourceType: 'refund', sourceId: r.id, dims: { campus_id: e?.campus_id, programme_id: e?.programme_id, department_id: e?.department_id },
    lines: [{ account: r.student_id ? '#receivables' : '#unapplied', debit: r.amount }, { account: after.method === 'provider' ? '#provider_clearing' : await bankLedger(trx, after.method, after.bank_account_id), credit: r.amount }],
  });
  if (r.payment_id) {
    const p = await trx('payments').where({ id: r.payment_id }).first();
    const refunded = money(cents(p.refunded_amount) + cents(r.amount));
    await change(trx, actor, p, { refunded_amount: refunded, ...(cents(refunded) === cents(p.amount) ? { status: 'refunded' } : {}) }, { source: actor ? 'person' : 'callback', note: r.refund_number });
  }
  await tell(trx, r, 'paid', `${sle(r.amount)} has been refunded. Reference: ${after.reference}.`);
  return after;
};

export const payRefund = async (actor, id, b) => {
  const r = await db.transaction(async (trx) => {
    const x = await lockRefund(trx, id);
    await assertRefund(trx, actor, 'fees.record_payment', x);
    if (x.status !== 'approved') throw new HttpError(409, `This refund is ${x.status.replace('_', ' ')}`);
    if (x.approved_by === actor.id) throw new HttpError(403, 'Someone else must pay a refund you approved');
    if (x.student_id && await isOwnStudent(trx, actor, x.student_id)) throw new HttpError(403, 'You cannot pay your own refund');
    if (b.method === 'provider') {
      const p = x.payment_id && await trx('payments').where({ id: x.payment_id }).first();
      if (!p?.provider_code) throw new HttpError(409, 'Only an online payment can be refunded through its provider');
      adapterFor(p.provider_code);
      return save(trx, actor, x, { status: 'processing', method: 'provider', paid_by: actor.id });
    }
    if (!b.reference) throw new HttpError(400, 'Give the transaction or voucher reference');
    return finish(trx, actor, x, { method: b.method, reference: b.reference, bank_account_id: b.bankAccountId ?? null, paid_by: actor.id, ...(b.method === 'cash' ? { cashier_session_id: (await sessionForCash(trx, actor)).id } : {}) });
  });
  return r.status === 'processing' ? askProvider(r) : r;
};

// Saved as processing before the provider is called. If its answer is lost, checkRefund() finds out what happened.
const askProvider = async (r) => {
  const p = await find(db, 'payments', r.payment_id, 'Payment');
  let report;
  try {
    report = await withTimeout(adapterFor(p.provider_code).refund({ refundNumber: r.refund_number, providerReference: p.provider_reference, amount: r.amount, currency: p.currency }));
  } catch (e) {
    if (!(e instanceof ProviderRefused)) {
      logger.error(`Refund ${r.refund_number}: ${e.message}`);
      return r;
    }
    report = { status: 'failed', reason: e.message };
  }
  return db.transaction(async (trx) => { const now = await lockRefund(trx, r.id); await applyReport(trx, now, report); return find(trx, 'refunds', r.id, 'Refund'); });
};
const applyReport = async (trx, r, report) => {
  if (r.status !== 'processing') return false;
  if (report.status === 'successful') { await finish(trx, null, r, { reference: report.refundReference }); return true; }
  // Back to approved, so it can be tried again or paid another way.
  if (report.status === 'failed') { await save(trx, null, r, { status: 'approved', method: null, paid_by: null, failure_note: report.reason ?? 'The provider could not make this refund' }); return true; }
  return false;
};
export const applyRefundReport = async (trx, providerCode, e) => {
  const r = await trx('refunds as r').join('payments as p', 'p.id', 'r.payment_id').where({ 'r.refund_number': e.refundNumber, 'p.provider_code': providerCode, 'p.provider_reference': e.providerReference }).first('r.id');
  return r ? applyReport(trx, await lockRefund(trx, r.id), e) : null;
};
export const checkRefund = async (id) => {
  const r = await find(db, 'refunds', id, 'Refund');
  if (r.status !== 'processing') return r;
  const p = await find(db, 'payments', r.payment_id, 'Payment');
  const report = await withTimeout(adapterFor(p.provider_code).fetchRefund({ refundNumber: r.refund_number, providerReference: p.provider_reference }));
  if (!report) return askProvider(r); // the request never reached the provider
  return db.transaction(async (trx) => { await applyReport(trx, await lockRefund(trx, id), report); return find(trx, 'refunds', id, 'Refund'); });
};
export const checkStaffRefund = async (actor, id) => {
  await assertRefund(db, actor, 'fees.record_payment', await find(db, 'refunds', id, 'Refund'));
  return checkRefund(id);
};
export const checkWaitingRefunds = async () => {
  const ids = await db('refunds').where({ status: 'processing' }).pluck('id');
  for (const id of ids) await checkRefund(id).catch((e) => logger.error(`Refund ${id}: ${e.message}`));
  return ids.length;
};

const query = () => db('refunds as r').leftJoin('students as s', 's.id', 'r.student_id').leftJoin('applications as a', 'a.id', 'r.application_id').joinRaw('JOIN persons AS pe ON pe.id = coalesce(s.person_id, a.person_id)')
  .leftJoin('payments as p', 'p.id', 'r.payment_id').select('r.*', 's.student_number', 'a.reference as application_reference', 'p.reference as payment_reference', db.raw(`${fullNameSql('pe')} as payee_name`));
export const listRefunds = (actor, f) => {
  const q = query().where((w) => { w.where((x) => { x.whereNotNull('r.student_id'); limitToStudents(x, actor, 'fees.read', 'r.student_id'); }); if (can(actor, 'fees.read')) w.orWhereNotNull('r.application_id'); });
  if (f.status) q.where('r.status', f.status);
  if (f.studentId) q.where('r.student_id', f.studentId);
  return paginate(q, f, [{ column: 'r.requested_at', order: 'desc' }, 'r.id']);
};
export const myRefunds = async (actor) => (await query().where('pe.id', actor.personId).orderBy('r.requested_at', 'desc'))
  .map(({ reviewed_by, approved_by, paid_by, approval_id, failure_note, cashier_session_id, ...r }) => r);
