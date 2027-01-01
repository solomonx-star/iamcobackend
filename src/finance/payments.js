// Every payment, from any channel, goes through here. Only markSuccessful() makes a receipt.
import db from '../config/db.js';
import { can, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import logger from '../utils/logger.js';
import { like, paginate } from '../utils/rows.js';
import { sessionForCash } from './cashier.js';
import { assertStudent, cents, find, fullNameSql, isOwnStudent, latestEnrolment, limitToStudents, lock, lockStudent, money, scopeOf, sle, thisYear } from './common.js';
import { balanceOf, releaseSource, useAccountCredit } from './invoices.js';
import { bankLedger, post, postReverse } from './ledger.js';
import { adapterFor, isUsable, ProviderRefused, withTimeout } from './providers/index.js';
import { applyRefundReport } from './refunds.js';

// ---- Who may see or act on a payment ----

const applicationScope = async (conn, id) => {
  const a = await conn('applications as a').join('intakes as i', 'i.id', 'a.intake_id').join('programmes as pr', 'pr.id', 'i.programme_id').where('a.id', id)
    .select('a.*', 'i.campus_id', 'i.programme_id', 'pr.department_id').first();
  if (!a) throw new HttpError(404, 'Application not found');
  return { application: a, scope: { campusId: a.campus_id, departmentId: a.department_id, programmeId: a.programme_id } };
};
export const assertPayment = async (conn, actor, permission, p) => {
  if (p.student_id) { await assertStudent(conn, actor, permission, p.student_id); return; }
  const { application, scope } = await applicationScope(conn, p.application_id);
  if (!can(actor, permission, scope)) throw new HttpError(404, 'Payment not found');
  if (application.person_id === actor.personId) throw new HttpError(403, 'You cannot process your own application');
};
const isOwn = async (conn, actor, p) => (p.student_id ? isOwnStudent(conn, actor, p.student_id)
  : conn('applications').where({ id: p.application_id, person_id: actor.personId }).first('id'));
const personOf = async (conn, p) => (await (p.student_id ? conn('students').where({ id: p.student_id }) : conn('applications').where({ id: p.application_id })).first('person_id')).person_id;

// Locks the account before the payment. Every path uses this order, so two can never wait on each other.
export const lockPayment = async (trx, id) => {
  const p = await find(trx, 'payments', id, 'Payment');
  if (p.student_id) await lockStudent(trx, p.student_id);
  else await trx('applications').where({ id: p.application_id }).forUpdate().first('id');
  return lock(trx, 'payments', id, 'Payment');
};

// ---- Status changes ----

const event = (trx, actor, p, from, to, { source = 'person', callbackId = null, note = null } = {}) =>
  trx('payment_events').insert({ payment_id: p.id, from_status: from, to_status: to, source, callback_id: callbackId, note, actor_id: actor?.id ?? null });

export const change = async (trx, actor, p, patch, how = {}) => {
  const [after] = await trx('payments').where({ id: p.id }).update(patch).returning('*');
  await event(trx, actor, p, p.status, after.status, how);
  await audit(trx, actor, `payment.${after.status}`, 'payment', p.id, { before: { status: p.status }, after: { ...patch, source: how.source ?? 'person', note: how.note } });
  return after;
};
const create = async (trx, actor, row, how) => {
  const [p] = await trx('payments').insert({ reference: await nextNumber(trx, 'payment', thisYear()), initiated_by: actor.id, ...row }).returning('*');
  await event(trx, actor, p, null, p.status, how);
  await audit(trx, actor, `payment.${p.status}`, 'payment', p.id, { after: p });
  return p;
};

const debitFor = async (trx, p) => (p.provider_code ? '#provider_clearing' : bankLedger(trx, p.method, p.bank_account_id));

// Writes the one receipt a successful payment gets, and puts the money to use. The caller holds the locks.
const receipt = async (trx, actor, p) => {
  const [r] = await trx('fee_payments').insert({
    receipt_number: await nextNumber(trx, 'receipt', thisYear()), student_id: p.student_id, application_id: p.application_id, invoice_id: p.invoice_id, payment_id: p.id,
    amount: p.amount, method: p.method, reference: p.external_reference ?? p.provider_reference, notes: p.note, recorded_by: actor?.id ?? null,
  }).returning('*');
  const debit = await debitFor(trx, p);
  let note = '';
  if (p.student_id) {
    const e = await latestEnrolment(trx, p.student_id);
    const alreadySettled = p.invoice_id && (await balanceOf(trx, p.invoice_id)).balance <= 0;
    await useAccountCredit(trx, actor, p.student_id, p.invoice_id);
    if (alreadySettled) {
      await trx('payments').where({ id: p.id }).update({ exception: 'invoice_already_settled' });
      note = '\n\nThat invoice was already settled, so the money is on your account.';
    }
    await post(trx, actor, {
      description: `Receipt ${r.receipt_number}`, sourceType: 'fee_payment', sourceId: r.id, dims: { campus_id: e?.campus_id, programme_id: e?.programme_id, department_id: e?.department_id },
      lines: [{ account: debit, debit: p.amount }, { account: '#receivables', credit: p.amount }],
    });
  } else {
    const { application: a } = await applicationScope(trx, p.application_id);
    const fee = a.fee_status === 'unpaid' && p.amount >= a.fee_amount ? a.fee_amount : 0;
    if (fee) {
      await trx('applications').where({ id: a.id }).update({ fee_status: 'paid' });
      await audit(trx, actor, 'application_fee.verified', 'application', a.id, { before: { feeStatus: 'unpaid' }, after: { feeStatus: 'paid', receipt: r.receipt_number } });
    } else {
      await trx('payments').where({ id: p.id }).update({ exception: 'invoice_already_settled' });
      note = '\n\nYour application fee was already settled. Please contact the finance office about a refund.';
    }
    await post(trx, actor, {
      description: `Receipt ${r.receipt_number} for application ${a.reference}`, sourceType: 'fee_payment', sourceId: r.id, dims: { campus_id: a.campus_id, programme_id: a.programme_id, department_id: a.department_id },
      lines: [{ account: debit, debit: p.amount }, { account: '#application_income', credit: fee }, { account: '#unapplied', credit: money(cents(p.amount) - cents(fee)) }],
    });
  }
  await audit(trx, actor, 'payment.recorded', 'fee_payment', r.id, { after: r });
  await notifyPerson(trx, await personOf(trx, p), 'payment_received', `Receipt ${r.receipt_number}`, `We have received ${sle(p.amount)}. Your receipt number is ${r.receipt_number}.${note}`, { category: 'finance' });
  return r;
};

const markSuccessful = async (trx, actor, p, patch, how) => {
  const after = await change(trx, actor, p, { status: 'successful', settled_at: new Date(), exception: null, ...patch }, how);
  return receipt(trx, actor, after);
};

// ---- Recorded by staff or sent in by the payer ----

const checkPayer = async (trx, { studentId, applicationId, invoiceId }) => {
  if (Boolean(studentId) === Boolean(applicationId)) throw new HttpError(400, 'Give either a student or an application');
  if (applicationId) return;
  await lockStudent(trx, studentId);
  if (invoiceId && !(await trx('student_invoices').where({ id: invoiceId, student_id: studentId }).first('id'))) throw new HttpError(404, 'Invoice not found');
};
const owed = async (trx, studentId, invoiceId) => (invoiceId ? (await balanceOf(trx, invoiceId)).balance
  : (await trx('invoice_balances').where({ student_id: studentId }).sum({ n: 'balance' }).first()).n ?? 0);

// Cash gives a receipt at once. Anything else waits for a second person to see the money arrive.
export const recordPayment = (actor, b) => db.transaction(async (trx) => {
  await assertStudent(trx, actor, 'fees.record_payment', b.studentId);
  if (await isOwnStudent(trx, actor, b.studentId)) throw new HttpError(403, 'You cannot record a payment on your own account');
  await checkPayer(trx, b);
  const balance = await owed(trx, b.studentId, b.invoiceId);
  if (!b.allowCredit && balance <= 0) throw new HttpError(409, 'There is nothing to pay');
  if (!b.allowCredit && b.amount > balance) throw new HttpError(400, `The balance is ${sle(balance)}. Send allowCredit to keep the rest on the student's account`);
  const row = { student_id: b.studentId, invoice_id: b.invoiceId ?? null, amount: b.amount, method: b.method, note: b.note ?? null };
  if (b.method === 'cash') {
    const e = await latestEnrolment(trx, b.studentId);
    const p = await create(trx, actor, { ...row, status: 'successful', settled_at: new Date(), external_reference: b.reference ?? null, cashier_session_id: (await sessionForCash(trx, actor, e?.campus_id)).id });
    return { payment: p, receipt: await receipt(trx, actor, p) };
  }
  if (!b.reference) throw new HttpError(400, 'Give the bank, mobile money, card or cheque reference');
  return { payment: await create(trx, actor, { ...row, status: 'pending', external_reference: b.reference, bank_account_id: b.bankAccountId ?? null, paid_on: b.paidOn ?? null }), receipt: null };
});

// A payer's own transfer, with proof. It stays pending until finance finds it in the bank.
export const submitTransfer = (actor, b, file) => db.transaction(async (trx) => {
  const row = { amount: b.amount, method: b.method ?? 'bank_transfer', status: 'pending', external_reference: b.reference, bank_account_id: b.bankAccountId ?? null, paid_on: b.paidOn, note: b.note ?? null };
  if (b.applicationId) {
    const a = await ownApplication(trx, actor, b.applicationId);
    if (cents(b.amount) !== cents(a.fee_amount)) throw new HttpError(400, `The application fee is ${sle(a.fee_amount)}`);
    row.application_id = a.id;
  } else {
    const s = await trx('students').where({ person_id: actor.personId }).first('id');
    if (!s) throw new HttpError(403, 'Only students and applicants can do this');
    await checkPayer(trx, { studentId: s.id, invoiceId: b.invoiceId });
    Object.assign(row, { student_id: s.id, invoice_id: b.invoiceId ?? null });
  }
  if (b.bankAccountId && !(await trx('bank_accounts').where({ id: b.bankAccountId, is_active: true }).first('id'))) throw new HttpError(400, 'Choose one of the College accounts');
  row.proof_file_id = (await saveFile(trx, file, actor.id)).id;
  return create(trx, actor, row);
});
const ownApplication = async (trx, actor, id) => {
  const a = await trx('applications').where({ id, person_id: actor.personId }).forUpdate().first();
  if (!a) throw new HttpError(404, 'Application not found');
  if (a.fee_status !== 'unpaid') throw new HttpError(409, 'There is no unpaid fee on this application');
  return a;
};

export const verifyPayment = (actor, id, { approve, note }) => db.transaction(async (trx) => {
  const p = await lockPayment(trx, id);
  await assertPayment(trx, actor, 'payments.verify', p);
  if (p.provider_code) throw new HttpError(409, 'The provider confirms this payment, not a person');
  if (p.status !== 'pending') throw new HttpError(409, `This payment is already ${p.status}`);
  if (p.initiated_by === actor.id) throw new HttpError(403, 'Someone else must verify a payment you recorded');
  if (await isOwn(trx, actor, p)) throw new HttpError(403, 'You cannot verify your own payment');
  if (approve) return { status: 'successful', receipt: await markSuccessful(trx, actor, p, { verified_by: actor.id }, { note }) };
  if (!note) throw new HttpError(400, 'Say why the payment was not accepted');
  await change(trx, actor, p, { status: 'failed', verified_by: actor.id }, { note });
  await notifyPerson(trx, await personOf(trx, p), 'payment_not_confirmed', `Payment ${p.reference} could not be confirmed`, `We could not confirm your payment of ${sle(p.amount)}.\n\n${note}`, { category: 'finance' });
  return { status: 'failed', receipt: null };
});

// Called when admissions staff verify an application fee on the older endpoint, so that it too gets a receipt and reaches the ledger.
export const receiptForApplicationFee = async (trx, actor, a) => {
  const p = await create(trx, { ...actor, id: a.recorded_by }, {
    application_id: a.application_id, amount: a.amount, method: a.method, status: 'successful', settled_at: new Date(), external_reference: a.external_reference, verified_by: actor.id,
    cashier_session_id: a.cashier_session_id, application_fee_payment_id: a.id,
  });
  return receipt(trx, actor, p);
};

// ---- Online payments ----

const checkReturnUrl = (url) => {
  const allowed = process.env.CORS_ORIGINS?.split(',').map((o) => o.trim());
  if (url && allowed && !allowed.includes(new URL(url).origin)) throw new HttpError(400, 'returnUrl must be a page of the College portal');
};

// Saved before the provider is called, so a lost answer can always be followed up by its reference.
export const startCheckout = async (actor, b, idempotencyKey) => {
  checkReturnUrl(b.returnUrl);
  const adapter = adapterFor(b.provider);
  const p = await db.transaction(async (trx) => {
    const provider = await trx('payment_providers').where({ code: b.provider, is_enabled: true }).first();
    if (!provider) throw new HttpError(409, 'This payment provider is not available');
    let row;
    let most;
    if (b.applicationId) {
      const a = await ownApplication(trx, actor, b.applicationId);
      row = { application_id: a.id };
      most = a.fee_amount;
      if (b.amount && cents(b.amount) !== cents(most)) throw new HttpError(400, `The application fee is ${sle(most)}`);
    } else {
      const i = await trx('student_invoices as i').join('students as s', 's.id', 'i.student_id').where({ 'i.id': b.invoiceId, 's.person_id': actor.personId }).first('i.id', 'i.student_id');
      if (!i) throw new HttpError(404, 'Invoice not found');
      await lockStudent(trx, i.student_id);
      row = { student_id: i.student_id, invoice_id: i.id };
      most = (await balanceOf(trx, i.id)).balance;
    }
    if (idempotencyKey) {
      const same = await trx('payments').where({ initiated_by: actor.id, idempotency_key: idempotencyKey }).first();
      if (same) {
        if (same.invoice_id !== (row.invoice_id ?? null) || same.application_id !== (row.application_id ?? null)) throw new HttpError(409, 'That Idempotency-Key was used for another payment');
        return same;
      }
    }
    if (most <= 0) throw new HttpError(409, 'There is nothing to pay');
    const amount = b.amount ?? most;
    if (amount > most) throw new HttpError(400, `The balance is ${sle(most)}`);
    const open = await trx('payments').where(row).whereNotNull('provider_code').whereIn('status', ['initiated', 'pending']).first();
    if (open && open.provider_code === b.provider && cents(open.amount) === cents(amount)) return open;
    if (open) throw new HttpError(409, 'An online payment is already in progress. Finish or cancel it first', [{ field: 'paymentId', message: open.id }]);
    return create(trx, actor, { ...row, amount, method: b.method ?? 'mobile_money', status: 'initiated', provider_code: b.provider, idempotency_key: idempotencyKey ?? null });
  });
  return p.status === 'initiated' ? openCheckout(actor, adapter, p, b.returnUrl) : p;
};
const openCheckout = async (actor, adapter, p, returnUrl) => {
  let answer;
  try {
    answer = await withTimeout(adapter.createCheckout({ reference: p.reference, amount: p.amount, currency: p.currency, description: `I AM Community College ${p.reference}`, returnUrl }));
  } catch (e) {
    if (!(e instanceof ProviderRefused)) { // it may still have gone through, so it stays open for a later check
      logger.error(`Payment ${p.reference}: ${e.message}`);
      return p;
    }
  }
  return db.transaction(async (trx) => {
    const now = await lockPayment(trx, p.id);
    if (now.status !== 'initiated') return now; // a callback was quicker
    if (!answer) return change(trx, actor, now, { status: 'failed' }, { source: 'system', note: 'The provider refused the request' });
    return change(trx, actor, now, { status: 'pending', provider_reference: answer.providerReference, checkout_url: answer.checkoutUrl }, { source: 'system' });
  });
};

// Applies what a provider says about a payment, whether it called us or we asked. Returns false when there is nothing to do.
const applyReport = async (trx, p, report, how) => {
  const { status } = report;
  const open = ['initiated', 'pending'].includes(p.status);
  const reference = p.provider_reference ? {} : { provider_reference: report.providerReference ?? null };
  if (status === 'successful') {
    if (p.status === 'disputed' && p.exception !== 'reversed_by_provider') { await change(trx, null, p, { status: 'successful' }, { ...how, note: 'Dispute closed in our favour' }); return true; }
    if (!open && !['failed', 'cancelled'].includes(p.status)) return false;
    const wrong = report.currency !== p.currency ? 'currency_mismatch' : cents(report.amount) !== cents(p.amount) ? 'amount_mismatch' : null;
    if (wrong) {
      if (p.exception === wrong) return false;
      await change(trx, null, p, { ...reference, exception: wrong, reported_amount: report.amount, ...(p.status === 'initiated' ? { status: 'pending' } : {}) }, { ...how, note: `The provider reported ${report.currency} ${report.amount}` });
      return true;
    }
    await markSuccessful(trx, null, p, reference, how);
    return true;
  }
  if (['failed', 'cancelled'].includes(status) && open && !p.exception) { await change(trx, null, p, { ...reference, status }, how); return true; }
  if (['disputed', 'reversed'].includes(status) && ['successful', 'disputed'].includes(p.status)) {
    const exception = status === 'reversed' ? 'reversed_by_provider' : p.exception;
    if (p.status === 'disputed' && p.exception === exception) return false;
    // The receipt stands until an authorised person approves its reversal.
    await change(trx, null, p, { status: 'disputed', exception }, how);
    return true;
  }
  if (status === 'pending' && p.status === 'initiated') { await change(trx, null, p, { ...reference, status }, how); return true; }
  return false;
};

// parseCallback has already checked the signature. Saving the callback and acting on it succeed or fail together,
// so after any error the provider's next attempt starts clean.
export const receiveCallback = (code, { rawBody, headers }) => {
  const e = adapterFor(code).parseCallback({ rawBody, headers });
  return db.transaction(async (trx) => {
    const [cb] = await trx('payment_callbacks').insert({
      provider_code: code, event_id: e.eventId, event_type: `${e.type}.${e.status}`, provider_reference: e.providerReference ?? null, reference: e.reference ?? e.refundNumber ?? null,
      amount: e.amount ?? null, currency: e.currency ?? null, payload: JSON.stringify(e),
    }).onConflict(['provider_code', 'event_id']).ignore().returning('*');
    if (!cb) {
      await trx('payment_callbacks').where({ provider_code: code, event_id: e.eventId }).increment('deliveries', 1);
      return 'duplicate';
    }
    const done = (outcome, paymentId = null) => trx('payment_callbacks').where({ id: cb.id }).update({ outcome, payment_id: paymentId }).then(() => outcome);
    if (e.type === 'refund') {
      const applied = await applyRefundReport(trx, code, e);
      return done(applied === null ? 'unmatched' : applied ? 'applied' : 'ignored');
    }
    const found = await trx('payments').where({ provider_code: code }).where((q) => q.where({ reference: e.reference ?? '' }).orWhere({ provider_reference: e.providerReference ?? '' })).first();
    if (!found || (found.provider_reference && found.provider_reference !== e.providerReference)) return done('unmatched');
    const p = await lockPayment(trx, found.id);
    return done(await applyReport(trx, p, e, { source: 'callback', callbackId: cb.id }) ? 'applied' : 'ignored', p.id);
  });
};

// Asks the provider directly. This is how a payment recovers when its callback never arrives.
export const checkPayment = async (id, { expire = false } = {}) => {
  const p = await find(db, 'payments', id, 'Payment');
  if (!p.provider_code) throw new HttpError(409, 'Only online payments can be checked with a provider');
  const report = await withTimeout(adapterFor(p.provider_code).fetchStatus({ reference: p.reference, providerReference: p.provider_reference }));
  return db.transaction(async (trx) => {
    const now = await lockPayment(trx, id);
    if (report) await applyReport(trx, now, report, { source: 'status_check' });
    const after = await trx('payments').where({ id }).first();
    if (expire && ['initiated', 'pending'].includes(after.status) && !after.exception && (!report || report.status === 'pending')) {
      return change(trx, null, after, { status: 'cancelled' }, { source: 'system', note: 'No payment was made in time' });
    }
    return after;
  });
};
export const checkOwnPayment = async (actor, id) => {
  const p = await find(db, 'payments', id, 'Payment');
  if (!(await isOwn(db, actor, p))) await assertPayment(db, actor, 'fees.read', p);
  try {
    return await checkPayment(id);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    logger.error(`Payment ${p.reference}: ${e.message}`);
    return { ...p, provider_unavailable: true };
  }
};
// Money that left the payer before they cancelled is still accepted when the provider reports it.
export const cancelPayment = async (actor, id) => {
  const p = await find(db, 'payments', id, 'Payment');
  if (!(await isOwn(db, actor, p))) throw new HttpError(404, 'Payment not found');
  const now = p.provider_code ? await checkOwnPayment(actor, id) : p;
  if (!['initiated', 'pending'].includes(now.status)) throw new HttpError(409, `This payment is already ${now.status}`);
  return db.transaction(async (trx) => {
    const locked = await lockPayment(trx, id);
    if (!['initiated', 'pending'].includes(locked.status) || locked.exception) throw new HttpError(409, 'This payment can no longer be cancelled');
    return change(trx, actor, locked, { status: 'cancelled' });
  });
};

// Run by npm run jobs.
export const checkWaitingPayments = async () => {
  const minutes = await getSetting('payments.expire_minutes');
  const rows = await db('payments').whereNotNull('provider_code').whereIn('status', ['initiated', 'pending']).whereNull('exception')
    .whereRaw("initiated_at < now() - interval '2 minutes'").orderBy('updated_at').limit(100).select('id', 'reference', 'provider_code', db.raw('initiated_at < now() - make_interval(mins => ?) as expired', [minutes]));
  for (const p of rows) {
    if (!isUsable(p.provider_code)) continue;
    await checkPayment(p.id, { expire: p.expired }).catch((e) => logger.error(`Payment ${p.reference}: ${e.message}`));
  }
  return rows.length;
};

// ---- Exceptions ----

// The payer sent a different amount. Accepting it makes the receipt for what really arrived.
export const acceptAmount = (actor, id, note) => db.transaction(async (trx) => {
  const p = await lockPayment(trx, id);
  await assertPayment(trx, actor, 'payments.verify', p);
  if (p.exception !== 'amount_mismatch') throw new HttpError(409, 'This payment has no amount difference to accept');
  if (p.initiated_by === actor.id) throw new HttpError(403, 'Someone else must accept this payment');
  return markSuccessful(trx, actor, p, { amount: p.reported_amount, verified_by: actor.id }, { note });
});

export const unmatchedCallbacks = () => db('payment_callbacks').where({ outcome: 'unmatched' }).orderBy('received_at');
export const matchCallback = (actor, callbackId, b) => db.transaction(async (trx) => {
  const cb = await lock(trx, 'payment_callbacks', callbackId, 'Callback');
  if (cb.outcome !== 'unmatched') throw new HttpError(409, 'This callback is already matched');
  if (cb.event_type !== 'payment.successful' || cb.currency !== 'SLE') throw new HttpError(409, 'Only a successful SLE payment can be matched');
  await checkPayer(trx, b);
  if (b.applicationId && cb.amount < (await trx('applications').where({ id: b.applicationId }).first('fee_amount'))?.fee_amount) throw new HttpError(409, 'This is less than the application fee');
  const target = { student_id: b.studentId ?? null, application_id: b.applicationId ?? null };
  await assertPayment(trx, actor, 'payments.verify', target);
  if (await isOwn(trx, actor, target)) throw new HttpError(403, 'You cannot match a payment to your own account');
  const p = await create(trx, { ...actor, id: null }, {
    ...target, invoice_id: b.invoiceId ?? null, amount: cb.amount, method: b.method ?? 'mobile_money', status: 'pending', provider_code: cb.provider_code, provider_reference: cb.provider_reference, note: b.note,
  }, { source: 'callback', callbackId });
  const r = await markSuccessful(trx, actor, p, { verified_by: actor.id }, { callbackId, note: b.note });
  await trx('payment_callbacks').where({ id: callbackId }).update({ outcome: 'matched', payment_id: p.id, matched_by: actor.id });
  return r;
});

// ---- Reversals ----

const reversible = async (trx, receiptId) => {
  const f = await find(trx, 'fee_payments', receiptId, 'Payment');
  const p = f.payment_id && await find(trx, 'payments', f.payment_id, 'Payment');
  if (f.reverses_id || await trx('fee_payments').where({ reverses_id: f.id }).first('id')) throw new HttpError(409, 'This payment cannot be reversed');
  if (p?.provider_code && p.exception !== 'reversed_by_provider') throw new HttpError(409, 'The provider holds this payment. Refund it, or wait for the provider to confirm a reversal');
  if (p && await trx('refunds').where({ payment_id: p.id }).whereNotIn('status', ['rejected', 'cancelled']).first('id')) throw new HttpError(409, 'This payment has a refund against it');
  return { f, p };
};
export const requestReversal = (actor, receiptId, reason) => db.transaction(async (trx) => {
  const { f } = await reversible(trx, receiptId);
  await assertPayment(trx, actor, 'fees.record_payment', f);
  const scope = f.student_id ? scopeOf(await latestEnrolment(trx, f.student_id)) : (await applicationScope(trx, f.application_id)).scope;
  return requestApproval(trx, actor, { kind: 'payment.reversal', entityType: 'fee_payment', entityId: receiptId, reason, payload: { receiptNumber: f.receipt_number, amount: f.amount }, scope });
});
registerApproval('payment.reversal', {
  permission: 'approve.payment_reversal',
  apply: async (trx, r, actor) => {
    const first = await find(trx, 'fee_payments', r.entity_id, 'Payment');
    if (first.payment_id) await lockPayment(trx, first.payment_id);
    else await lockStudent(trx, first.student_id);
    const { f, p } = await reversible(trx, r.entity_id);
    if (f.student_id) await releaseSource(trx, actor, f.student_id, 'fee_payment_id', f.id, f.amount);
    const [row] = await trx('fee_payments').insert({
      receipt_number: await nextNumber(trx, 'receipt', thisYear()), student_id: f.student_id, application_id: f.application_id, invoice_id: f.invoice_id, payment_id: f.payment_id, amount: -f.amount, method: f.method,
      reference: f.reference, notes: `Reverses ${f.receipt_number}: ${r.reason}`, reverses_id: f.id, approval_id: r.id, recorded_by: actor.id,
    }).returning('*');
    await postReverse(trx, actor, { sourceType: 'fee_payment', sourceId: f.id, description: `Reverses ${f.receipt_number}` });
    if (p) await change(trx, actor, p, { status: 'reversed' }, { note: r.reason });
    if (f.application_id && p.exception !== 'invoice_already_settled') {
      const a = await trx('applications').where({ id: f.application_id }).first('status', 'fee_status');
      await trx('applications').where({ id: f.application_id }).update({ fee_status: 'unpaid' });
      await audit(trx, actor, 'application_fee.reversed', 'application', f.application_id, { before: a, after: { feeStatus: 'unpaid' } });
    }
    await audit(trx, actor, 'payment.reversed', 'fee_payment', f.id, { after: row });
    if (f.student_id) await useAccountCredit(trx, actor, f.student_id);
  },
});

// ---- Reading ----

const paymentQuery = () => db('payments as p').leftJoin('students as s', 's.id', 'p.student_id').leftJoin('applications as a', 'a.id', 'p.application_id')
  .joinRaw('JOIN persons AS pe ON pe.id = coalesce(s.person_id, a.person_id)').leftJoin('student_invoices as i', 'i.id', 'p.invoice_id').leftJoin('intakes as n', 'n.id', 'a.intake_id')
  .leftJoin('programmes as pr', 'pr.id', 'n.programme_id').leftJoin('fee_payments as f', (j) => j.on('f.payment_id', 'p.id').andOnNull('f.reverses_id')).leftJoin('payment_providers as v', 'v.code', 'p.provider_code')
  .select('p.id', 'p.reference', 'p.student_id', 'p.application_id', 'p.invoice_id', 'p.amount', 'p.currency', 'p.method', 'p.status', 'p.provider_code', 'p.provider_reference', 'p.checkout_url', 'p.external_reference',
    'p.exception', 'p.reported_amount', 'p.refunded_amount', 'p.paid_on', 'p.note', 'p.initiated_at', 'p.settled_at', 's.student_number', 'a.reference as application_reference', 'i.invoice_number',
    'f.id as receipt_id', 'f.receipt_number', 'pe.id as person_id', db.raw(`${fullNameSql('pe')} as payer_name, p.proof_file_id IS NOT NULL as has_proof, coalesce(v.is_simulator, false) as is_simulated`));

const visibleTo = (q, actor, permission) => q.where((w) => {
  w.where((x) => { x.whereNotNull('p.student_id'); limitToStudents(x, actor, permission, 'p.student_id'); });
  w.orWhere((x) => { x.whereNotNull('p.application_id'); scopeQuery(x, actor, permission, { campusId: 'n.campus_id', departmentId: 'pr.department_id', programmeId: 'n.programme_id' }); });
});
export const listPayments = (actor, f) => {
  const q = visibleTo(paymentQuery(), actor, 'fees.read');
  for (const [k, col] of Object.entries({ status: 'p.status', method: 'p.method', provider: 'p.provider_code', studentId: 'p.student_id', applicationId: 'p.application_id', invoiceId: 'p.invoice_id', exception: 'p.exception' })) if (f[k]) q.where(col, f[k]);
  if (f.hasException === 'true') q.whereNotNull('p.exception');
  if (f.awaitingVerification === 'true') q.where('p.status', 'pending').whereNull('p.provider_code');
  if (f.from) q.where('p.initiated_at', '>=', f.from);
  if (f.to) q.whereRaw('p.initiated_at < ?::date + 1', [f.to]);
  if (f.search) q.where((w) => ['p.reference', 'p.external_reference', 'p.provider_reference', 'f.receipt_number', 's.student_number'].forEach((c) => w.orWhereILike(c, like(f.search))));
  return paginate(q, f, [{ column: 'p.initiated_at', order: 'desc' }, 'p.id']);
};
export const myPayments = (actor, f) => paginate(paymentQuery().where('pe.id', actor.personId), f, [{ column: 'p.initiated_at', order: 'desc' }, 'p.id']);
export const getPayment = async (actor, id) => {
  const p = await paymentQuery().where('p.id', id).first();
  if (!p) throw new HttpError(404, 'Payment not found');
  const own = p.person_id === actor.personId;
  if (!own) await assertPayment(db, actor, 'fees.read', p);
  const events = await db('payment_events').where({ payment_id: id }).orderBy('id').select('from_status', 'to_status', 'source', 'at', ...(own ? [] : ['note', 'actor_id']));
  return { ...p, events };
};
export const proofFile = async (actor, id) => {
  await getPayment(actor, id);
  const { proof_file_id: fileId } = await db('payments').where({ id }).first('proof_file_id');
  if (!fileId) throw new HttpError(404, 'No proof was uploaded');
  return fileId;
};

export const getReceipt = async (actor, id) => {
  const f = await db('fee_payments as f').leftJoin('students as s', 's.id', 'f.student_id').leftJoin('applications as a', 'a.id', 'f.application_id').joinRaw('JOIN persons AS pe ON pe.id = coalesce(s.person_id, a.person_id)')
    .leftJoin('payments as p', 'p.id', 'f.payment_id').leftJoin('payment_providers as v', 'v.code', 'p.provider_code').leftJoin('users as u', 'u.id', 'f.recorded_by').leftJoin('persons as rp', 'rp.id', 'u.person_id').where('f.id', id)
    .select('f.*', 's.student_number', 'a.reference as application_reference', 'pe.id as person_id', 'p.reference as payment_reference', 'p.currency',
      db.raw(`${fullNameSql('pe')} as payer_name, ${fullNameSql('rp')} as recorded_by_name, coalesce(v.is_simulator, false) as is_simulated, EXISTS (SELECT 1 FROM fee_payments r WHERE r.reverses_id = f.id) as is_reversed`)).first();
  if (!f) throw new HttpError(404, 'Receipt not found');
  if (f.person_id !== actor.personId) await assertPayment(db, actor, 'fees.read', f);
  const settled = await db('payment_allocations as a').join('student_invoices as i', 'i.id', 'a.invoice_id').where('a.fee_payment_id', id).groupBy('i.id').having(db.raw('sum(a.amount) > 0'))
    .select('i.id as invoice_id', 'i.invoice_number', db.raw('sum(a.amount) as amount'));
  return { ...f, settled, institution: await db('institution').first() };
};

// ---- Providers ----

const providerStatus = (v) => (v.is_simulator ? 'simulated' : v.production_tested_at && v.mode === 'production' ? 'verified_in_production' : v.sandbox_tested_at ? 'sandbox_tested' : 'not_tested');
export const providersForPayers = async () => (await db('payment_providers').where({ is_enabled: true })).filter((v) => isUsable(v.code)).map((v) => ({ code: v.code, name: v.name, isSimulated: v.is_simulator }));
export const listProviders = async () => (await db('payment_providers').orderBy('name')).map((v) => ({ ...v, is_configured: isUsable(v.code), integration_status: providerStatus(v) }));
export const updateProvider = (actor, code, b) => db.transaction(async (trx) => {
  const before = await trx('payment_providers').where({ code }).forUpdate().first();
  if (!before) throw new HttpError(404, 'Provider not found');
  const patch = {};
  if (b.sandboxEvidence) Object.assign(patch, { sandbox_evidence: b.sandboxEvidence, sandbox_tested_at: new Date() });
  if (b.productionEvidence) {
    if (before.is_simulator) throw new HttpError(409, 'The simulated provider can never go into production');
    Object.assign(patch, { production_evidence: b.productionEvidence, production_tested_at: new Date() });
  }
  if (b.mode === 'production') {
    if (before.is_simulator) throw new HttpError(409, 'The simulated provider can never go into production');
    if (!before.sandbox_tested_at) throw new HttpError(409, 'Record a passed sandbox test first');
  }
  if (b.mode) patch.mode = b.mode;
  if (b.bankAccountId) patch.bank_account_id = b.bankAccountId;
  if (b.isEnabled !== undefined) {
    if (b.isEnabled) adapterFor(code); // refuses when its secrets are missing
    patch.is_enabled = b.isEnabled;
  }
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const [after] = await trx('payment_providers').where({ code }).update(patch).returning('*');
  await audit(trx, actor, 'payment_provider.updated', 'payment_provider', null, { before, after });
  return { ...after, integration_status: providerStatus(after) };
});
