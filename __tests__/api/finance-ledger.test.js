import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { api, db, expectOk, makeUser, on, PDF, resetDb } from './helpers.js';

let manager; let cashier; let principal; let owner; let auditor; let hr; let lecturer; let bank; let supplier;
const acct = {};
const approve = async (user, kind, ok = true) => {
  const r = await db('approval_requests').where({ kind, status: 'pending' }).first();
  return api(user).post(`/approvals/${r.id}/decision`, { approve: ok, note: 'Checked' });
};
const set = async (key, value) => expectOk(await api(owner).put(`/settings/${key}`, { value }));
const line = (accountId, amount, extra = {}) => ({ accountId, amount, description: 'Item', ...extra });
const journal = (debit, credit, amount, date = on(0)) => api(manager).post('/finance/journals', { date, description: 'Entry', lines: [{ accountId: debit, debit: amount }, { accountId: credit, credit: amount }] });
let ref = 0;
const bill = async (lines, extra = {}) => { ref += 1; return api(manager).post('/finance/bills', { supplierId: supplier.id, supplierReference: `INV-${ref}`, billedOn: on(0), lines, ...extra }); };
const balance = async (code) => { const t = expectOk(await api(manager).get('/finance/reports/trial-balance')); const r = t.rows.find((x) => x.code === code); return r ? r.debit - r.credit : 0; };

beforeAll(async () => {
  await resetDb();
  [manager, cashier, principal, owner, auditor, hr] = await Promise.all(['finance_manager', 'cashier', 'principal', 'super_admin', 'auditor', 'hr_officer'].map((role) => makeUser({ role })));
  lecturer = await makeUser({ portalRole: 'lecturer' });
  for (const a of expectOk(await api(manager).get('/finance/accounts'))) acct[a.code] = a.id;
  bank = expectOk(await api(manager).post('/account/create-account', { bankName: 'Bank', bankAddress: 'Freetown', bankNo: '0011' }));
  supplier = expectOk(await api(manager).post('/finance/suppliers', { name: 'Paper Ltd', email: 'a@example.test' }));
});
afterAll(() => db.destroy());

describe('journals and periods', () => {
  test('a journal must balance, needs a second person, and is corrected only by reversal', async () => {
    expect((await api(auditor).post('/finance/journals', {})).status).toBe(403);
    expect((await api(manager).post('/finance/journals', { date: on(0), description: 'Bad', lines: [{ accountId: acct['1000'], debit: 5 }, { accountId: acct['3000'], credit: 4 }] })).status).toBe(400);
    const j = expectOk(await journal(acct['1000'], acct['3000'], 1000));
    expect(await balance('1000')).toBe(0); // still pending
    expect((await approve(manager, 'journal.post')).status).toBe(403);
    expectOk(await approve(principal, 'journal.post'));
    expect(await balance('1000')).toBe(1000);
    await expect(db('journal_entries').where({ id: j.id }).update({ description: 'x' })).rejects.toThrow();
    await expect(db('journal_lines').where({ entry_id: j.id }).del()).rejects.toThrow();
    await expect(db('journal_lines').insert({ entry_id: j.id, account_id: acct['1000'], debit: 1 })).rejects.toThrow(/equal/);
    expectOk(await api(manager).post(`/finance/journals/${j.id}/reversal`, { reason: 'Test' }));
    expectOk(await approve(principal, 'journal.reversal'));
    expect(await balance('1000')).toBe(0);
    expect((await api(manager).post(`/finance/journals/${j.id}/reversal`, { reason: 'Again' })).status).toBe(409);
  });

  test('a closed period takes no more entries until it is reopened with approval', async () => {
    const p = expectOk(await api(manager).post('/finance/periods', { name: 'Past', startsOn: on(-60), endsOn: on(-30) }));
    expect((await api(manager).post('/finance/periods', { name: 'Overlap', startsOn: on(-40), endsOn: on(-10) })).status).toBe(409);
    const now = expectOk(await api(manager).post('/finance/periods', { name: 'Now', startsOn: on(-5), endsOn: on(5) }));
    expect((await api(manager).post(`/finance/periods/${now.id}/close`)).status).toBe(409);
    expectOk(await journal(acct['1000'], acct['3000'], 10, on(-40)));
    expect((await api(manager).post(`/finance/periods/${p.id}/close`)).status).toBe(409); // one is waiting
    expectOk(await approve(principal, 'journal.post'));
    expectOk(await api(manager).post(`/finance/periods/${p.id}/close`));
    expectOk(await journal(acct['1000'], acct['3000'], 10, on(-40)));
    expect((await approve(principal, 'journal.post')).status).toBe(409);
    expectOk(await approve(principal, 'journal.post', false));
    expectOk(await api(manager).post(`/finance/periods/${p.id}/reopen`, { reason: 'Late bill' }));
    expectOk(await approve(principal, 'period.reopen'));
  });

  test('manual journals stop when the books are kept elsewhere', async () => {
    await set('accounting.source_of_truth', 'external');
    expect((await journal(acct['1000'], acct['3000'], 5)).status).toBe(409);
    await set('accounting.source_of_truth', 'undecided');
  });
});

describe('suppliers, claims and vouchers', () => {
  test('bill, voucher and payment each need the right people, and nothing is paid twice', async () => {
    const b = expectOk(await bill([line(acct['5600'], 300)]));
    expect((await bill([line(acct['5600'], 1)], { supplierReference: 'inv-1' })).status).toBe(409);
    expect((await bill([line(acct['4000'], 1)])).status).toBe(400);
    expect((await api(manager).post('/finance/vouchers', { payables: [{ payableId: b.id, amount: 300 }], method: 'bank_transfer', bankAccountId: bank._id })).status).toBe(409);
    expect((await approve(manager, 'payable.approve')).status).toBe(403);
    expectOk(await approve(principal, 'payable.approve'));
    expect(await balance('2000')).toBe(-300);

    const voucher = (amount) => api(manager).post('/finance/vouchers', { payables: [{ payableId: b.id, amount }], method: 'bank_transfer', bankAccountId: bank._id });
    const two = await Promise.all([voucher(200), voucher(200)]);
    expect(two.map((r) => r.status).sort()).toEqual([202, 409]);
    const v = two.find((r) => r.status === 202).body.data;
    expect((await api(cashier).post(`/finance/vouchers/${v.id}/pay`, { reference: 'T1' })).status).toBe(409);
    expectOk(await approve(principal, 'voucher.approve'));
    expectOk(await api(cashier).post(`/finance/vouchers/${v.id}/pay`, { reference: 'TRF-777' }));
    expect((await api(cashier).post(`/finance/vouchers/${v.id}/pay`, { reference: 'TRF-777' })).status).toBe(409);
    expect(await balance('2000')).toBe(-100);
    expect(expectOk(await api(manager).get(`/finance/payables/${b.id}`))).toMatchObject({ paid: 200, outstanding: 100 });
    expect((await api(manager).post(`/finance/payables/${b.id}/void`, { reason: 'x' })).status).toBe(409);
    const w = expectOk(await voucher(100));
    expectOk(await approve(principal, 'voucher.approve'));
    expectOk(await api(manager).post(`/finance/vouchers/${w.id}/cancel`, { reason: 'Wrong account' }));
    expect(expectOk(await api(auditor).get('/finance/reports/payables-ageing')).totals.total).toBe(100);
  });

  test('a claim is filed with its receipt and cannot be approved or paid by the claimant', async () => {
    const claim = (user) => api(user).post('/finance/expense-claims').field('data', JSON.stringify({ billedOn: on(0), note: 'Chalk', lines: [line(acct['5400'], 40)] })).attach('file', PDF, 'r.pdf');
    expect((await claim(await makeUser({ portalRole: 'student' }))).status).toBe(403);
    const c = expectOk(await claim(lecturer));
    expect((await api(lecturer).get(`/finance/payables/${c.id}/file`)).status).toBe(200);
    expect((await api(hr).get(`/finance/payables/${c.id}`)).status).toBe(404);
    expectOk(await approve(principal, 'payable.approve'));
    expectOk(await api(manager).post(`/finance/payables/${c.id}/void`, { reason: 'Filed twice' }));
    expectOk(await approve(principal, 'payable.void'));
    expect(await balance('5400')).toBe(0);
    expect(expectOk(await api(lecturer).get('/finance/my/expense-claims'))[0].status).toBe('voided');
  });
});

describe('budgets', () => {
  test('orders are commitments, bills replace them, and a strict budget blocks', async () => {
    const b = expectOk(await api(manager).post('/finance/budgets', { name: '2027', startsOn: on(-100), endsOn: on(100), lines: [{ accountId: acct['5500'], amount: 1000 }] }));
    expectOk(await api(manager).post(`/finance/budgets/${b.id}/submit`, { reason: 'Year' }));
    expectOk(await approve(principal, 'budget.approve'));
    expect((await api(manager).put(`/finance/budgets/${b.id}`, { lines: [{ accountId: acct['5500'], amount: 9000 }] })).status).toBe(409);
    const only = async () => expectOk(await api(auditor).get(`/finance/budgets/${b.id}`)).lines[0];

    const o = expectOk(await api(manager).post('/finance/purchase-orders', { supplierId: supplier.id, reason: 'Roof', lines: [line(acct['5500'], 800)] }));
    expect(o.budgetWarning).toBeNull();
    expectOk(await approve(principal, 'purchase_order.approve'));
    expect(await only()).toMatchObject({ committed: 800, actual: 0, variance: 200 });
    expect((await bill([line(acct['5500'], 900)], { purchaseOrderId: o.id })).status).toBe(409);
    expectOk(await bill([line(acct['5500'], 400)], { purchaseOrderId: o.id }));
    expect(await only()).toMatchObject({ committed: 800, variance: 200 });
    expectOk(await approve(principal, 'payable.approve'));
    expect(await only()).toMatchObject({ committed: 400, actual: 400, variance: 200, usedPercent: 80 });

    expect(expectOk(await bill([line(acct['5500'], 201)])).budgetWarning).toMatch(/Over budget/);
    expectOk(await approve(principal, 'payable.approve', false));
    await set('budgets.control', 'block');
    expect((await bill([line(acct['5500'], 201)])).status).toBe(409);
    expectOk(await bill([line(acct['5500'], 200)]));
    expectOk(await approve(principal, 'payable.approve'));
    expect(await only()).toMatchObject({ actual: 600, variance: 0 });
    expectOk(await api(manager).post(`/finance/purchase-orders/${o.id}/close`));
    expect(await only()).toMatchObject({ committed: 0, variance: 400 });
    expectOk(await api(manager).put(`/finance/budget-lines/${(await only()).id}/explanation`, { explanation: 'Storm damage' }));
  });
});

describe('bank', () => {
  test('statement lines match by reference and amount, and the balance must be explained', async () => {
    const lines = [{ date: on(0), description: 'Transfer TRF-777', amount: -200 }, { date: on(0), description: 'Monthly charge', amount: -5 }];
    const load = () => api(manager).post(`/finance/bank-accounts/${bank._id}/statement`, { lines });
    expect(expectOk(await load())).toMatchObject({ added: 2, matched: 1, unmatched: 1 });
    expect(expectOk(await load())).toMatchObject({ added: 0, skipped: 2 });
    const finish = (statementBalance, note) => api(manager).post(`/finance/bank-accounts/${bank._id}/reconciliations`, { statementDate: on(0), statementBalance, note });
    expect((await finish(-200)).status).toBe(409);
    const own = (await db('bank_accounts').where({ id: bank._id }).first()).ledger_account_id;
    expectOk(await journal(acct['5200'], own, 5));
    expectOk(await approve(principal, 'journal.post'));
    const open = (await api(manager).get(`/finance/bank-accounts/${bank._id}/statement?unmatched=true`)).body.data[0];
    const { candidates } = expectOk(await api(manager).get(`/finance/statement-lines/${open.id}/candidates`));
    expectOk(await api(manager).post(`/finance/statement-lines/${open.id}/match`, { journalLineIds: [candidates[0].id] }));
    expect(expectOk(await api(manager).get(`/finance/bank-accounts/${bank._id}/position`))).toMatchObject({ ledgerBalance: -205, expectedStatementBalance: -205, unmatchedLedger: [] });
    expectOk(await finish(-205));
    expect((await api(manager).post(`/finance/statement-lines/${open.id}/unmatch`, { reason: 'x' })).status).toBe(409);
  });

  test('cash cannot be banked beyond what the records hold', async () => {
    const deposit = (amount) => api(manager).post('/finance/cash-deposits', { bankAccountId: bank._id, amount, depositedOn: on(0), reference: `D-${amount}` });
    expect((await deposit(11)).status).toBe(409);
    expectOk(await deposit(10));
  });
});

describe('payroll', () => {
  test('uses only approved components, and the payslip shows them', async () => {
    const add = (body) => api(hr).post('/finance/payroll/components', { effectiveFrom: '2027-01', reason: 'Policy', ...body });
    const ded = expectOk(await add({ name: 'Pension', kind: 'deduction', basis: 'percent_of_salary', value: 5 }));
    const s = expectOk(await api(hr).post('/salary/pay-salary', { lecturerId: lecturer.id, role: 'lecturer', salaryMonth: '2027-01', date: on(0), salary: 1000 }));
    const use = () => api(hr).put(`/finance/payroll/salaries/${s._id}/components`, { componentIds: [ded.id] });
    expect((await use()).status).toBe(409);
    expectOk(await approve(principal, 'payroll.component'));
    expect(expectOk(await use())).toMatchObject({ deduction: 50, totalAmount: 950 });
    expect((await api(lecturer).get(`/finance/payroll/salaries/${s._id}/payslip`)).status).toBe(409);
    expectOk(await api(principal).patch(`/salary/${s._id}/mark-paid`));
    expect(await balance('5000')).toBe(950);
    expect(expectOk(await api(lecturer).get(`/finance/payroll/salaries/${s._id}/payslip`)).components).toEqual([{ name: 'Pension', kind: 'deduction', amount: 50 }]);
    expect((await api(lecturer).get(`/finance/payroll/salaries/${s._id}/payslip.pdf`)).status).toBe(200);
    expect((await api(cashier).get(`/finance/payroll/salaries/${s._id}/payslip`)).status).toBe(404);
  });
});

describe('reports and exports', () => {
  test('every report answers, in each format', async () => {
    for (const r of ['collections', 'receivables-ageing', 'payables-ageing', 'forecast', 'trial-balance', 'income-expenditure', 'cash-flow']) {
      expect(expectOk(await api(auditor).get(`/finance/reports/${r}`)).generatedAt).toBeTruthy();
      expect((await api(auditor).get(`/finance/reports/${r}?format=csv`)).headers['content-type']).toMatch(/csv/);
      expect((await api(auditor).get(`/finance/reports/${r}?format=pdf`)).headers['content-type']).toBe('application/pdf');
    }
    expect((await api(hr).get('/finance/reports/trial-balance')).status).toBe(403);
    expect((await api(auditor).get('/finance/reports/dashboard')).status).toBe(200);
    const book = expectOk(await api(auditor).get(`/finance/accounts/${acct['5500']}/book`));
    expect(book.closing).toBe(600);
  });

  test('journals export once, balanced, and not twice by accident', async () => {
    const out = (format, extra = {}) => api(manager).post('/finance/exports/journals', { from: on(-365), to: on(0), format, ...extra });
    const xero = await out('xero', { includeExported: true });
    const rows = xero.text.split('\r\n').slice(1).map((l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((x) => x.replace(/,$/, '')));
    expect(Math.abs(rows.reduce((t, r) => t + Number(r[5]), 0))).toBeLessThan(0.001);
    expect(rows.some((r) => Number(r[5]) < 0)).toBe(true);
    const qb = await out('quickbooks');
    expect(qb.text.split('\r\n')[0]).toBe('Journal No.,Journal Date,Account Name,Description,Debits,Credits,Name');
    expect((await out('generic')).status).toBe(409);
    expectOk(await api(manager).get('/finance/exports'));
  });
});
