import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { checkPayment, checkWaitingPayments } from '../../src/finance/payments.js';
import { faults, signBody } from '../../src/finance/providers/simulator.js';
import { checkWaitingRefunds } from '../../src/finance/refunds.js';
import { api, db, expectOk, makeIntake, makeUser, on, PDF, resetDb, submitted } from './helpers.js';

let manager; let cashier; let principal; let owner; let bank;
let n = 0;

// A student with one invoice.
const student = async (amount = 100) => {
  n += 1;
  const user = await makeUser({ portalRole: 'student' });
  const [s] = await db('students').insert({ person_id: user.personId, student_number: `P-${n}` }).returning('*');
  const invoice = expectOk(await api(manager).post('/finance/invoices', { studentId: s.id, lines: [{ label: 'Tuition', feeType: 'tuition', amount }] }));
  return { ...user, studentId: s.id, invoiceId: invoice.id };
};
const account = async (s) => expectOk(await api(s).get('/finance/my/account'));
const receipts = (s) => db('fee_payments').where({ student_id: s.studentId });
const checkout = (s, extra = {}, key) => { const r = api(s).post('/payments/checkout', { invoiceId: s.invoiceId, provider: 'simulator', ...extra }); return key ? r.set('Idempotency-Key', key) : r; };
const send = (event, headers) => { const body = JSON.stringify(event); return request(app).post('/api/v1/payments/callbacks/simulator').set('Content-Type', 'application/json').set(headers ?? signBody(body)).send(body); };
const play = async (p, outcome, extra = {}) => expectOk(await api(owner).post(`/payments/simulator/${p.providerReference}`, { outcome, ...extra }));
const approve = async (user, kind) => {
  const r = await db('approval_requests').where({ kind, status: 'pending' }).first();
  return api(user).post(`/approvals/${r.id}/decision`, { approve: true });
};
const ledgerAgrees = async () => {
  const x = expectOk(await api(manager).get('/finance/reports/exceptions'));
  expect(x.studentAccountsAgainstLedger.difference).toBe(0);
  expect(x.receiptSequence.missing).toBe(0);
};

beforeAll(async () => {
  await resetDb();
  [manager, cashier, principal, owner] = await Promise.all(['finance_manager', 'cashier', 'principal', 'super_admin'].map((role) => makeUser({ role })));
  bank = expectOk(await api(manager).post('/account/create-account', { bankName: 'Bank', bankAddress: 'Freetown', bankNo: '0011' }));
});
beforeEach(() => { Object.assign(faults, { createCheckout: null, fetchStatus: null, refund: null }); });
afterAll(() => db.destroy());

describe('providers', () => {
  test('are off at first, and the simulator can never be called production', async () => {
    const s = await student();
    expect((await checkout(s)).status).toBe(409);
    expect((await api(manager).patch('/payments/admin/providers/simulator', { isEnabled: true })).status).toBe(403);
    expect((await api(owner).patch('/payments/admin/providers/simulator', { mode: 'production' })).status).toBe(409);
    expectOk(await api(owner).patch('/payments/admin/providers/simulator', { isEnabled: true }));
    expect(expectOk(await api(owner).get('/payments/admin/providers'))[0]).toMatchObject({ integrationStatus: 'simulated', isConfigured: true });
    expect(expectOk(await api(s).get('/payments/providers'))).toEqual([expect.objectContaining({ code: 'simulator', isSimulated: true })]);
  });
});

describe('online payment', () => {
  test('a pending payment gives no receipt; success gives exactly one, however often it is reported', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    expect(p).toMatchObject({ status: 'pending', amount: 100 });
    expect(p.checkoutUrl).toContain('simulatedPayment');
    expect(await account(s)).toMatchObject({ outstanding: 100 });
    expect(await receipts(s)).toHaveLength(0);

    const { event } = await play(p, 'successful', { sendCallback: false });
    const same = await Promise.all([1, 2, 3, 4].map(() => send(event)));
    expect(same.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(same.map((r) => r.body.result).sort()).toEqual(['applied', 'duplicate', 'duplicate', 'duplicate']);
    expect((await send({ ...event, eventId: 'another' })).body.result).toBe('ignored');
    await checkPayment(p.id);
    expect(await receipts(s)).toHaveLength(1);
    expect(await account(s)).toMatchObject({ outstanding: 0, paid: 100 });
    await expect(db('payments').where({ id: p.id }).update({ amount: 5 })).rejects.toThrow();
    await ledgerAgrees();
  });

  test('a callback with a wrong or old signature, or changed content, is refused', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    const { event } = await play(p, 'successful', { sendCallback: false });
    const body = JSON.stringify(event);
    expect((await send(event, {})).status).toBe(401);
    expect((await send(event, signBody(body, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401);
    expect((await send({ ...event, amount: 1 }, signBody(body))).status).toBe(401);
    expect(await receipts(s)).toHaveLength(0);
    expect((await request(app).post('/api/v1/payments/callbacks/nobody').send({})).status).toBe(409);
  });

  test('a lost callback is recovered by asking the provider', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    await play(p, 'successful', { sendCallback: false });
    faults.fetchStatus = 'timeout';
    expect(expectOk(await api(s).post(`/payments/${p.id}/check`))).toMatchObject({ status: 'pending', providerUnavailable: true });
    faults.fetchStatus = null;
    await db('payments').where({ id: p.id }).first();
    expect(expectOk(await api(s).post(`/payments/${p.id}/check`))).toMatchObject({ status: 'successful' });
    expect(await receipts(s)).toHaveLength(1);
  });

  test('a timeout while starting keeps the reference, and trying again does not make a second payment', async () => {
    const s = await student();
    faults.createCheckout = 'timeout';
    const first = expectOk(await checkout(s, {}, 'key-1'));
    expect(first).toMatchObject({ status: 'initiated', checkoutUrl: null });
    faults.createCheckout = null;
    const second = expectOk(await checkout(s, {}, 'key-1'));
    expect(second).toMatchObject({ id: first.id, status: 'pending' });
    expect(expectOk(await checkout(s)).id).toBe(first.id);
    expect((await checkout(s, { amount: 50 })).status).toBe(409);
    faults.createCheckout = 'refuse';
    expect(expectOk(await checkout(await student())).status).toBe('failed');
  });

  test('two starts at the same moment make one payment', async () => {
    const s = await student();
    const both = await Promise.all([checkout(s), checkout(s)]);
    expect(new Set(both.map((r) => expectOk(r).id)).size).toBe(1);
  });

  test('a failed or cancelled payment leaves the invoice unpaid, and late money is still accepted', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    await play(p, 'failed');
    expect(await account(s)).toMatchObject({ outstanding: 100 });
    const q = expectOk(await checkout(s));
    expect(q.id).not.toBe(p.id);
    expect(expectOk(await api(s).post(`/payments/${q.id}/cancel`)).status).toBe('cancelled');
    expect(expectOk(await api(s).get(`/payments/${p.id}`)).events.map((e) => e.toStatus)).toEqual(['initiated', 'pending', 'failed']);
    await play(q, 'successful');
    expect(await account(s)).toMatchObject({ outstanding: 0 });
  });

  test('an unpaid attempt expires, and a payment nobody answered for is found by the job', async () => {
    const [s, t] = [await student(), await student()];
    const [p, q] = [expectOk(await checkout(s)), expectOk(await checkout(t))];
    await play(q, 'successful', { sendCallback: false });
    await db.raw('ALTER TABLE payments DISABLE TRIGGER fixed');
    await db('payments').whereIn('id', [p.id, q.id]).update({ initiated_at: new Date(Date.now() - 3 * 3600_000) });
    await db.raw('ALTER TABLE payments ENABLE TRIGGER fixed');
    await checkWaitingPayments();
    expect((await db('payments').where({ id: p.id }).first()).status).toBe('cancelled');
    expect((await db('payments').where({ id: q.id }).first()).status).toBe('successful');
  });

  test('a different amount waits for a person, then the receipt shows what arrived', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    await play(p, 'successful', { amount: 60 });
    expect(expectOk(await api(s).get(`/payments/${p.id}`))).toMatchObject({ status: 'pending', exception: 'amount_mismatch', reportedAmount: 60 });
    expect(await receipts(s)).toHaveLength(0);
    expect((await api(cashier).post(`/payments/${p.id}/accept-amount`, { note: 'ok' })).status).toBe(403);
    expectOk(await api(manager).post(`/payments/${p.id}/accept-amount`, { note: 'Confirmed with provider' }));
    expect(await account(s)).toMatchObject({ outstanding: 40, paid: 60 });
    await ledgerAgrees();
  });

  test('paying an invoice twice keeps the second payment on account and flags it', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    expectOk(await api(cashier).post('/payments', { studentId: s.studentId, amount: 100, method: 'cash' }));
    await play(p, 'successful');
    expect(await account(s)).toMatchObject({ outstanding: 0, creditAvailable: 100 });
    expect((await db('payments').where({ id: p.id }).first()).exception).toBe('invoice_already_settled');
  });

  test('a callback we cannot place is kept and matched by finance', async () => {
    const s = await student();
    expect((await send({ eventId: 'lost', type: 'payment', reference: 'PAY-?', providerReference: 'SIM-lost', status: 'successful', amount: 30, currency: 'SLE' })).body.result).toBe('unmatched');
    const [cb] = expectOk(await api(manager).get('/payments/unmatched'));
    expectOk(await api(manager).post(`/payments/unmatched/${cb.id}/match`, { studentId: s.studentId, note: 'Payer called' }));
    expect(await account(s)).toMatchObject({ outstanding: 70 });
    expect((await api(manager).post(`/payments/unmatched/${cb.id}/match`, { studentId: s.studentId, note: 'Again' })).status).toBe(409);
  });

  test('a reversal by the provider disputes the payment; the receipt is reversed only on approval', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    await play(p, 'successful');
    const [r] = await receipts(s);
    expect((await api(cashier).post(`/payments/receipts/${r.id}/reversal`, { reason: 'Asked' })).status).toBe(409); // the provider has not confirmed
    await play(p, 'reversed');
    expect(expectOk(await api(manager).get(`/payments/${p.id}`))).toMatchObject({ status: 'disputed', exception: 'reversed_by_provider' });
    expect(await account(s)).toMatchObject({ outstanding: 0 });
    expectOk(await api(cashier).post(`/payments/receipts/${r.id}/reversal`, { reason: 'Confirmed by provider' }));
    expectOk(await approve(principal, 'payment.reversal'));
    expect(await account(s)).toMatchObject({ outstanding: 100 });
    expect((await db('payments').where({ id: p.id }).first()).status).toBe('reversed');
    await ledgerAgrees();
  });

  test('only the owner can start, see or cancel a payment', async () => {
    const [s, t] = [await student(), await student()];
    expect((await checkout({ ...t, invoiceId: s.invoiceId })).status).toBe(404);
    const p = expectOk(await checkout(s));
    for (const r of [api(t).get(`/payments/${p.id}`), api(t).post(`/payments/${p.id}/cancel`), api(t).post(`/payments/${p.id}/check`)]) expect((await r).status).toBe(404);
  });
});

describe('transfers and other channels', () => {
  const transfer = (s, reference, amount = 100) => api(s).post('/payments/transfers').field('invoiceId', s.invoiceId).field('amount', amount).field('reference', reference).field('paidOn', on(0)).field('bankAccountId', bank._id).attach('file', PDF, 'proof.pdf');

  test('proof stays pending until a second person verifies it', async () => {
    const s = await student();
    expect((await api(s).post('/payments/transfers').field('amount', 100).field('reference', 'X').field('paidOn', on(0))).status).toBe(400);
    const p = expectOk(await transfer(s, 'FT-1'));
    expect(p.status).toBe('pending');
    expect(await receipts(s)).toHaveLength(0);
    expect((await transfer(await student(), 'ft-1')).status).toBe(409); // the same reference again
    expect((await api(manager).get(`/payments/${p.id}/proof`)).status).toBe(200);
    expect((await api(cashier).post(`/payments/${p.id}/verification`, { approve: true })).status).toBe(403);
    const both = await Promise.all([1, 2].map(() => api(manager).post(`/payments/${p.id}/verification`, { approve: true })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await receipts(s)).toHaveLength(1);
  });

  test('a rejected transfer gives its reason, and its reference can be used again', async () => {
    const s = await student();
    const p = expectOk(await transfer(s, 'FT-2'));
    expect((await api(manager).post(`/payments/${p.id}/verification`, { approve: false })).status).toBe(400);
    expectOk(await api(manager).post(`/payments/${p.id}/verification`, { approve: false, note: 'Not in the bank' }));
    expect(await account(s)).toMatchObject({ outstanding: 100 });
    expectOk(await transfer(s, 'FT-2'));
  });

  test("the template's endpoint gives a receipt for cash only", async () => {
    const s = await student();
    const body = { amount: 40, method: 'mobile_money', reference: 'MM-1' };
    const res = await api(manager).post(`/admin/fees/student/${s.studentId}/payment`, body);
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ status: 'pending', receiptNumber: null });
    expect((await api(manager).post(`/payments/${res.body.data.id}/verification`, { approve: true })).status).toBe(403); // recorded it
    await expect(db('payments').where({ id: res.body.data.id }).update({ status: 'successful' })).rejects.toThrow();
    await expect(db('fee_payments').insert({ receipt_number: 'FAKE', student_id: s.studentId, amount: 1, method: 'cash', recorded_by: manager.id })).rejects.toThrow(/verified payment/);
  });
});

describe('application fees', () => {
  test('can be paid online or verified by staff, each with one receipt', async () => {
    const { intake } = await makeIntake({ fee: 25 });
    const [one, two] = [await makeUser({ portalRole: 'applicant' }), await makeUser({ portalRole: 'applicant' })];
    const a = await submitted(one, intake);
    const p = expectOk(await api(one).post('/payments/checkout', { applicationId: a.id, provider: 'simulator' }));
    expect(p.amount).toBe(25);
    await play(p, 'successful');
    expect((await db('applications').where({ id: a.id }).first()).fee_status).toBe('paid');
    const mine = expectOk(await api(one).get(`/payments/${p.id}`));
    expect((await api(one).get(`/payments/receipts/${mine.receiptId}`)).body.data.receiptNumber).toBe(mine.receiptNumber);

    const b = await submitted(two, intake);
    const q = expectOk(await api(cashier).post(`/applications/${b.id}/payments`, { amount: 25, method: 'cash', reference: 'C-1' }));
    expect(await db('fee_payments').where({ application_id: b.id })).toHaveLength(0);
    expectOk(await api(manager).post(`/applications/${b.id}/payments/${q.id}/verification`, { approve: true }));
    expect(await db('fee_payments').where({ application_id: b.id })).toHaveLength(1);
    await ledgerAgrees();
  });
});

describe('refunds', () => {
  // Pays 100 online on top of 100 in cash, so 100 is free to refund.
  const overpaid = async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    expectOk(await api(cashier).post('/payments', { studentId: s.studentId, amount: 100, method: 'cash' }));
    await play(p, 'successful');
    return { s, p };
  };
  const ask = (s, amount, extra = {}) => api(s).post('/finance/my/refunds', { amount, reason: 'Paid twice', payeeDetails: 'Mobile money ending 282', ...extra });

  test('review, approval and payment are separate, and money in use cannot be refunded', async () => {
    const s = await student();
    expectOk(await api(cashier).post('/payments', { studentId: s.studentId, amount: 150, method: 'cash', allowCredit: true }));
    expect((await ask(s, 50.01)).status).toBe(409);
    const two = await Promise.all([ask(s, 50), ask(s, 50)]);
    expect(two.map((r) => r.status).sort()).toEqual([201, 409]);
    const { id } = two.find((r) => r.status === 201).body.data;
    expect((await api(cashier).post(`/finance/refunds/${id}/pay`, { method: 'cash', reference: 'V1' })).status).toBe(409);
    expectOk(await api(manager).post(`/finance/refunds/${id}/review`, { eligible: true, note: 'Confirmed' }));
    expect((await approve(manager, 'refund.pay')).status).toBe(403);
    expectOk(await approve(principal, 'refund.pay'));
    expect(expectOk(await api(cashier).post(`/finance/refunds/${id}/pay`, { method: 'cash', reference: 'V1' })).status).toBe('paid');
    expect(await account(s)).toMatchObject({ creditAvailable: 0, outstanding: 0 });
    const [r] = await receipts(s);
    await api(cashier).post(`/payments/receipts/${r.id}/reversal`, { reason: 'Late' });
    expect((await approve(principal, 'payment.reversal')).status).toBe(409); // 50 of it has gone back
    await db('approval_requests').where({ kind: 'payment.reversal', status: 'pending' }).update({ status: 'cancelled', decided_by: cashier.id, decided_at: new Date() });
    await ledgerAgrees();
  });

  test('a provider refund is paid only when the provider confirms, and survives a lost answer', async () => {
    const { s, p } = await overpaid();
    const { id } = expectOk(await ask(s, 100, { paymentId: p.id }));
    expectOk(await api(manager).post(`/finance/refunds/${id}/review`, { eligible: true, note: 'Duplicate' }));
    expectOk(await approve(principal, 'refund.pay'));
    faults.refund = 'refuse';
    expect(expectOk(await api(cashier).post(`/finance/refunds/${id}/pay`, { method: 'provider' }))).toMatchObject({ status: 'approved', failureNote: 'Simulated refusal' });
    faults.refund = 'timeout';
    expect(expectOk(await api(cashier).post(`/finance/refunds/${id}/pay`, { method: 'provider' })).status).toBe('processing');
    faults.refund = null;
    await checkWaitingRefunds(); // the provider never got the request, so it is sent again
    const { refund_number: refundNumber } = await db('refunds').where({ id }).first();
    expect((await db('payments').where({ id: p.id }).first()).status).toBe('successful');
    const { event } = await play(p, 'successful', { refundNumber });
    expect((await send(event)).body.result).toBe('duplicate');
    expect((await db('refunds').where({ id }).first()).status).toBe('paid');
    expect((await db('payments').where({ id: p.id }).first())).toMatchObject({ status: 'refunded', refunded_amount: 100 });
    await ledgerAgrees();
  });
});

describe('cashier', () => {
  test('counts blind, explains a difference, and someone else reviews it', async () => {
    const c = await makeUser({ role: 'cashier' });
    const s = await student(500);
    expectOk(await api(c).post('/finance/cashier/session', { openingFloat: 20 }));
    expect((await api(c).post('/finance/cashier/session', {})).status).toBe(409);
    expectOk(await api(c).post('/payments', { studentId: s.studentId, amount: 100, method: 'cash' }));
    expect((await api(c).post('/finance/cashier/session/close', { countedCash: 110 })).status).toBe(409);
    expect((await api(c).post('/finance/cashier/session/close', { countedCash: 110, countDetail: [{ value: 50, count: 1 }] })).status).toBe(400);
    const closed = expectOk(await api(c).post('/finance/cashier/session/close', { countedCash: 110, countDetail: [{ value: 10, count: 11 }], differenceReason: 'Wrong change' }));
    expect(closed).toMatchObject({ expectedCash: 120, difference: -10 });
    expect((await api(c).post(`/finance/cashier/sessions/${closed.id}/review`, {})).status).toBe(403);
    expectOk(await api(manager).post(`/finance/cashier/sessions/${closed.id}/review`, { note: 'Accepted' }));
    await expect(db('cashier_sessions').where({ id: closed.id }).update({ counted_cash: 120 })).rejects.toThrow();
  });

  test('yesterday must be closed before more cash is taken', async () => {
    const c = await makeUser({ role: 'cashier' });
    const s = await student();
    expectOk(await api(c).post('/finance/cashier/session', {}));
    await db('cashier_sessions').where({ cashier_id: c.id }).update({ opened_at: new Date(Date.now() - 86_400_000) });
    expect((await api(c).post('/payments', { studentId: s.studentId, amount: 1, method: 'cash' })).status).toBe(409);
  });
});

describe('settlement', () => {
  test('posts to the bank only when every line agrees', async () => {
    const s = await student();
    const p = expectOk(await checkout(s));
    const load = (reference, lines) => api(manager).post('/finance/settlements/simulator', { reference, settledOn: on(0), bankAccountId: bank._id, lines });
    const early = expectOk(await load('SET-1', [{ providerReference: p.providerReference, amount: 100, fee: 2 }]));
    expect(early).toMatchObject({ differences: 1, net: 98 });
    expect((await api(manager).post(`/finance/settlements/${early.id}/post`)).status).toBe(409);
    await play(p, 'successful'); // the settlement report showed a payment whose callback was late
    expect(expectOk(await api(manager).post(`/finance/settlements/${early.id}/recheck`)).differences).toBe(0);
    expect(expectOk(await api(manager).post(`/finance/settlements/${early.id}/post`)).status).toBe('posted');
    expect((await load('SET-1', [{ providerReference: 'x', amount: 1 }])).status).toBe(409);
    expect(expectOk(await load('SET-2', [{ providerReference: p.providerReference, amount: 100 }])).lines[0].result).toBe('already_settled');
  });
});

test('receipts print, and a simulated one says so', async () => {
  const r = await db('fee_payments as f').join('payments as p', 'p.id', 'f.payment_id').where({ 'p.provider_code': 'simulator' }).first('f.id');
  expect(expectOk(await api(manager).get(`/payments/receipts/${r.id}`)).isSimulated).toBe(true);
  expect((await api(manager).get(`/payments/receipts/${r.id}/pdf`)).headers['content-type']).toBe('application/pdf');
  const d = expectOk(await api(manager).get(`/finance/reports/dashboard?from=${on(-2)}`));
  expect(d.payments.map((x) => x.status)).toEqual(expect.arrayContaining(['successful', 'pending', 'failed', 'cancelled', 'reversed', 'refunded']));
});
