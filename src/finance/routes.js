// /api/v1/finance and /api/v1/payments. Every path is described in docs/FINANCE.md.
import express, { Router } from 'express';
import db from '../config/db.js';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { audit } from '../services/audit.service.js';
import { sendFile } from '../services/file.service.js';
import { ownStudentId } from '../services/student.service.js';
import HttpError from '../utils/httpError.js';
import logger from '../utils/logger.js';
import { ids } from '../validators/common.js';
import * as adj from './adjustments.js';
import * as bank from './banking.js';
import * as budgets from './budgets.js';
import * as cashier from './cashier.js';
import { view } from './common.js';
import * as inv from './invoices.js';
import * as ledger from './ledger.js';
import * as owe from './payables.js';
import * as pay from './payments.js';
import * as payroll from './payroll.js';
import * as pdf from './pdf.js';
import { CallbackRejected } from './providers/errors.js';
import { signBody, simulate, simulatorOn } from './providers/simulator.js';
import * as refunds from './refunds.js';
import * as reports from './reports.js';
import * as r from './rules.js';
import * as sch from './scholarships.js';

// Sends { data }, or { data, total, page, ... } for a page of a list.
const h = (fn, status = 200) => async (req, res) => {
  const result = await fn(req);
  if (result?.pagination) res.status(status).json({ ...result, data: view(result.data) });
  else res.status(status).json({ data: view(result) ?? null });
};
const made = (fn) => h(fn, 201);
const waits = (fn) => h(fn, 202); // sent for approval
const done = (fn) => h(async (req) => { await fn(req); return { done: true }; });
const file = (fn) => async (req, res) => sendFile(db, res, await fn(req));
const sendPdf = (name, load, make) => async (req, res) => {
  const buffer = await make(await load(req));
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name}.pdf"`, 'Cache-Control': 'private, no-store' }).send(buffer);
};
// Uploads with a structured body send the JSON in a field called data, next to the file.
const withData = [upload.single('file'), (req, res, next) => {
  if (typeof req.body?.data !== 'string') return next();
  try { req.body = JSON.parse(req.body.data); } catch { throw new HttpError(400, 'data must be valid JSON'); }
  return next();
}];
const id = ids('id');

// ---- /finance ----

export const financeRouter = Router();
const f = financeRouter;
f.use(auth);

// The signed-in student
f.get('/my/account', h(async (q) => inv.accountSummary(q.user, await ownStudentId(q.user))));
f.get('/my/statement', r.filters, h(async (q) => inv.statement(q.user, await ownStudentId(q.user), q.query)));
f.get('/my/statement.pdf', r.filters, sendPdf('statement', async (q) => inv.statement(q.user, await ownStudentId(q.user), q.query), pdf.statementPdf));
f.get('/my/refunds', h((q) => refunds.myRefunds(q.user)));
f.post('/my/refunds', r.refund, made((q) => refunds.requestRefund(q.user, { ...q.body, studentId: undefined })));
f.get('/my/scholarship-applications', h((q) => sch.myApplications(q.user)));
f.get('/my/awards', h((q) => sch.myAwards(q.user)));
f.get('/my/expense-claims', h((q) => owe.myClaims(q.user)));

// Fee set-up
f.get('/fee-types', need('fees.read'), h(inv.listFeeTypes));
f.put('/fee-types/:code', global('fees.manage'), r.feeType, h((q) => inv.saveFeeType(q.user, q.params.code, q.body ?? {})));
f.get('/schedules', need('fees.read'), r.filters, h((q) => inv.listSchedules(q.query)));
f.post('/schedules', global('fees.manage'), r.schedule, made((q) => inv.saveSchedule(q.user, null, q.body)));
f.get('/schedules/:id', need('fees.read'), id, h((q) => inv.getSchedule(q.params.id)));
f.put('/schedules/:id', global('fees.manage'), id, r.schedule, h((q) => inv.saveSchedule(q.user, q.params.id, q.body)));
f.post('/schedules/:id/submit', global('fees.manage'), id, r.reason, waits((q) => inv.submitSchedule(q.user, q.params.id, q.body.reason)));
f.post('/schedules/:id/retire', global('fees.manage'), id, h((q) => inv.retireSchedule(q.user, q.params.id)));
f.post('/schedules/:id/bill', global('fees.manage'), id, r.bill, h((q) => inv.billSchedule(q.user, q.params.id, q.body)));

// Student accounts
f.get('/students/:id/account', id, h((q) => inv.accountSummary(q.user, q.params.id)));
f.get('/students/:id/statement', id, r.filters, h((q) => inv.statement(q.user, q.params.id, q.query)));
f.get('/students/:id/statement.pdf', id, r.filters, sendPdf('statement', (q) => inv.statement(q.user, q.params.id, q.query), pdf.statementPdf));
f.put('/students/:id/category', need('fees.manage'), id, r.category, done((q) => inv.setCategory(q.user, q.params.id, q.body.category)));
f.post('/students/:id/holds', need('fees.adjust'), id, r.hold, waits((q) => adj.requestHold(q.user, q.params.id, q.body)));
f.post('/holds/:id/release', need('fees.adjust'), id, r.note, done((q) => adj.releaseHold(q.user, q.params.id, q.body.note)));
f.get('/invoices', need('fees.read'), r.filters, h((q) => inv.listInvoices(q.user, q.query)));
f.post('/invoices', need('fees.manage'), r.invoice, made(async (q) => inv.getInvoice(q.user, await inv.createInvoice(q.user, q.body))));
f.get('/invoices/:id', id, h((q) => inv.getInvoice(q.user, q.params.id)));
f.get('/invoices/:id/pdf', id, sendPdf('invoice', (q) => inv.getInvoice(q.user, q.params.id), pdf.invoicePdf));
f.post('/invoices/:id/payment-plan', need('fees.adjust'), id, r.plan, waits((q) => adj.requestPlan(q.user, q.params.id, q.body)));
f.get('/credits', need('fees.read'), r.filters, h((q) => adj.listCredits(q.user, q.query)));
f.post('/credits', need('fees.adjust'), r.credit, waits((q) => adj.requestCredit(q.user, q.body)));
f.post('/credits/:id/reversal', need('fees.adjust'), id, r.reason, waits((q) => adj.requestCreditReversal(q.user, q.params.id, q.body.reason)));
f.post('/penalties/run', global('fees.manage'), r.preview, h((q) => adj.runPenalties(q.user, q.body ?? {})));

// Refunds
f.get('/refunds', need('fees.read'), r.filters, h((q) => refunds.listRefunds(q.user, q.query)));
f.post('/refunds', need('fees.adjust'), r.refund, made((q) => refunds.requestRefund(q.user, q.body)));
f.post('/refunds/:id/review', need('fees.adjust'), id, r.refundReview, h((q) => refunds.reviewRefund(q.user, q.params.id, q.body)));
f.post('/refunds/:id/pay', need('fees.record_payment'), id, r.refundPay, h((q) => refunds.payRefund(q.user, q.params.id, q.body)));
f.post('/refunds/:id/check', need('fees.record_payment'), id, h((q) => refunds.checkStaffRefund(q.user, q.params.id)));
f.post('/refunds/:id/cancel', id, h((q) => refunds.cancelRefund(q.user, q.params.id)));

// Scholarships and sponsors
const scholars = global('scholarships.manage');
const panel = global('scholarships.review');
f.get('/scholarships/open', h(sch.openSchemes));
f.get('/scholarships', panel, h(sch.listSchemes));
f.post('/scholarships', scholars, r.scheme, made((q) => sch.saveScheme(q.user, null, q.body)));
f.put('/scholarships/:id', scholars, id, r.scheme, h((q) => sch.saveScheme(q.user, q.params.id, q.body)));
f.post('/scholarships/:id/status', scholars, id, r.schemeStatus, done((q) => sch.setSchemeStatus(q.user, q.params.id, q.body.status)));
f.put('/scholarships/:id/my-application', id, r.scholarshipApplication, h((q) => sch.saveApplication(q.user, q.params.id, q.body)));
f.get('/scholarship-applications', panel, r.filters, h((q) => sch.listApplications(q.query)));
f.get('/scholarship-applications/:id', id, h((q) => sch.getApplication(q.user, q.params.id)));
f.post('/scholarship-applications/:id/documents', id, upload.single('file'), r.documentType, made((q) => sch.addDocument(q.user, q.params.id, q.body.type, q.file)));
f.get('/scholarship-applications/:id/documents/:documentId', ids('id', 'documentId'), file((q) => sch.documentFile(q.user, q.params.id, q.params.documentId)));
f.post('/scholarship-applications/:id/submit', id, done((q) => sch.submitApplication(q.user, q.params.id)));
f.post('/scholarship-applications/:id/withdraw', id, done((q) => sch.withdrawApplication(q.user, q.params.id)));
f.put('/scholarship-applications/:id/score', panel, id, r.scores, done((q) => sch.score(q.user, q.params.id, q.body)));
f.post('/scholarship-applications/:id/shortlist', panel, id, r.shortlist, done((q) => sch.shortlist(q.user, q.params.id, q.body)));
f.post('/scholarship-applications/:id/award', scholars, id, r.award, waits((q) => sch.proposeAward(q.user, q.params.id, q.body)));
f.get('/awards', panel, r.filters, h((q) => sch.listAwards(q.query)));
f.post('/awards/:id/renewal', scholars, id, r.renewal, waits((q) => sch.proposeRenewal(q.user, q.params.id, q.body)));
f.post('/awards/:id/end', scholars, id, r.reason, done((q) => sch.endAward(q.user, q.params.id, q.body.reason)));
f.get('/awards/:id/letter', id, h((q) => sch.awardLetter(q.user, q.params.id)));
f.get('/awards/:id/letter.pdf', id, sendPdf('award-letter', (q) => sch.awardLetter(q.user, q.params.id), pdf.awardLetterPdf));
f.get('/sponsors', scholars, h(sch.listSponsors));
f.post('/sponsors', scholars, r.sponsor(true), made((q) => sch.saveSponsor(q.user, null, q.body)));
f.patch('/sponsors/:id', scholars, id, r.sponsor(false), h((q) => sch.saveSponsor(q.user, q.params.id, q.body)));
f.get('/sponsors/:id/payments', scholars, id, h((q) => sch.listSponsorPayments(q.params.id)));
f.post('/sponsors/:id/payments', global('fees.record_payment'), id, r.sponsorPayment, made((q) => sch.recordSponsorPayment(q.user, q.params.id, q.body)));
f.post('/sponsor-payments/:id/verification', global('payments.verify'), id, r.decision, h((q) => sch.verifySponsorPayment(q.user, q.params.id, q.body.approve)));

// Cashier
f.get('/cashier/session', need('fees.record_payment'), h((q) => cashier.mySession(q.user)));
f.post('/cashier/session', need('fees.record_payment'), r.sessionOpen, made((q) => cashier.openSession(q.user, q.body ?? {})));
f.post('/cashier/session/close', need('fees.record_payment'), r.sessionClose, h((q) => cashier.closeSession(q.user, q.body)));
f.get('/cashier/sessions', global('cashier.review'), r.filters, h((q) => cashier.listSessions(q.query)));
f.get('/cashier/sessions/:id', id, h((q) => cashier.getSession(q.user, q.params.id)));
f.post('/cashier/sessions/:id/review', global('cashier.review'), id, r.optNote, h((q) => cashier.reviewSession(q.user, q.params.id, q.body?.note)));

// Ledger
const read = global('ledger.read');
const keep = global('ledger.manage');
f.get('/accounts', read, h(ledger.listAccounts));
f.post('/accounts', keep, r.account, made((q) => ledger.saveAccount(q.user, null, q.body)));
f.patch('/accounts/:id', keep, id, r.accountUpdate, h((q) => ledger.saveAccount(q.user, q.params.id, q.body)));
f.get('/accounts/:id/book', read, id, r.filters, h((q) => reports.accountBook(q.params.id, q.query)));
f.get('/cost-centres', read, h(ledger.listCostCentres));
f.post('/cost-centres', keep, r.costCentre, made((q) => ledger.saveCostCentre(q.user, null, q.body)));
f.put('/cost-centres/:id', keep, id, r.costCentre, h((q) => ledger.saveCostCentre(q.user, q.params.id, q.body)));
f.get('/periods', read, h(ledger.listPeriods));
f.post('/periods', keep, r.period, made((q) => ledger.createPeriod(q.user, q.body)));
f.post('/periods/:id/close', keep, id, h((q) => ledger.closePeriod(q.user, q.params.id)));
f.post('/periods/:id/reopen', keep, id, r.reason, waits((q) => ledger.requestReopen(q.user, q.params.id, q.body.reason)));
f.get('/journals', read, r.filters, h((q) => ledger.listJournals(q.query)));
f.post('/journals', keep, r.journal, waits((q) => ledger.createJournal(q.user, q.body)));
f.get('/journals/:id', read, id, h((q) => ledger.getJournal(q.params.id)));
f.post('/journals/:id/reversal', keep, id, r.reason, waits((q) => ledger.requestJournalReversal(q.user, q.params.id, q.body.reason)));

// Suppliers, orders, bills, claims, vouchers
const payables = global('payables.manage');
f.get('/suppliers', read, r.filters, h((q) => owe.listSuppliers(q.query)));
f.post('/suppliers', payables, r.supplier(true), made((q) => owe.saveSupplier(q.user, null, q.body)));
f.patch('/suppliers/:id', payables, id, r.supplier(false), h((q) => owe.saveSupplier(q.user, q.params.id, q.body)));
f.get('/purchase-orders', read, r.filters, h((q) => owe.listOrders(q.query)));
f.post('/purchase-orders', payables, r.order, waits((q) => owe.createOrder(q.user, q.body)));
f.get('/purchase-orders/:id', read, id, h((q) => owe.getOrder(q.params.id)));
f.post('/purchase-orders/:id/close', payables, id, done((q) => owe.closeOrder(q.user, q.params.id)));
f.get('/payables', read, r.filters, h((q) => owe.listPayables(q.query)));
f.post('/bills', payables, withData, r.supplierBill, waits((q) => owe.createBill(q.user, q.body, q.file)));
f.post('/expense-claims', withData, r.claim, waits((q) => owe.createClaim(q.user, q.body, q.file)));
f.get('/expense-accounts', h(() => db('ledger_accounts').where({ type: 'expense', is_active: true }).whereNull('system_key').orderBy('code').select('id', 'code', 'name'))); // for the claim form
f.get('/payables/:id', id, h((q) => owe.getPayable(q.user, q.params.id)));
f.get('/payables/:id/file', id, file((q) => owe.payableFile(q.user, q.params.id)));
f.post('/payables/:id/void', payables, id, r.reason, waits((q) => owe.requestVoid(q.user, q.params.id, q.body.reason)));
const seeVouchers = (q, s, next) => (q.user.grants.some((g) => g.permissions.includes('vouchers.pay')) ? next() : read(q, s, next));
f.get('/vouchers', seeVouchers, r.filters, h((q) => owe.listVouchers(q.query)));
f.post('/vouchers', payables, r.voucher, waits((q) => owe.createVoucher(q.user, q.body)));
f.get('/vouchers/:id', seeVouchers, id, h((q) => owe.getVoucher(q.params.id)));
f.post('/vouchers/:id/pay', global('vouchers.pay'), id, r.reference, h((q) => owe.payVoucher(q.user, q.params.id, q.body)));
f.post('/vouchers/:id/cancel', payables, id, r.reason, done((q) => owe.cancelVoucher(q.user, q.params.id, q.body.reason)));

// Budgets
const plan = global('budgets.manage');
f.get('/budgets', read, h(budgets.listBudgets));
f.post('/budgets', plan, r.budget(true), made((q) => budgets.saveBudget(q.user, null, q.body)));
f.get('/budgets/:id', read, id, h((q) => budgets.budgetReport(q.params.id)));
f.put('/budgets/:id', plan, id, r.budget(false), h((q) => budgets.saveBudget(q.user, q.params.id, { lines: q.body.lines })));
f.post('/budgets/:id/submit', plan, id, r.reason, waits((q) => budgets.submitBudget(q.user, q.params.id, q.body.reason)));
f.post('/budgets/:id/retire', plan, id, done((q) => budgets.retireBudget(q.user, q.params.id)));
f.put('/budget-lines/:id/explanation', plan, id, r.explanation, done((q) => budgets.explainVariance(q.user, q.params.id, q.body.explanation)));

// Bank
const reconcile = global('bank.reconcile');
f.post('/cash-deposits', reconcile, r.deposit, made((q) => bank.depositCash(q.user, q.body)));
f.get('/bank-accounts/:id/statement', read, id, r.filters, h((q) => bank.listStatement(q.params.id, q.query)));
f.post('/bank-accounts/:id/statement', reconcile, id, r.statement, made((q) => bank.loadStatement(q.user, q.params.id, q.body.lines)));
f.get('/bank-accounts/:id/position', read, id, r.filters, h((q) => bank.bankPosition(q.params.id, q.query.date ?? new Date().toISOString().slice(0, 10))));
f.get('/bank-accounts/:id/reconciliations', read, id, h((q) => bank.listReconciliations(q.params.id)));
f.post('/bank-accounts/:id/reconciliations', reconcile, id, r.reconciliation, made((q) => bank.completeReconciliation(q.user, q.params.id, q.body)));
f.get('/statement-lines/:id/candidates', reconcile, id, h((q) => bank.suggestMatches(q.params.id)));
f.post('/statement-lines/:id/match', reconcile, id, r.matchLines, done((q) => bank.matchLine(q.user, q.params.id, q.body.journalLineIds)));
f.post('/statement-lines/:id/unmatch', reconcile, id, r.reason, done((q) => bank.unmatchLine(q.user, q.params.id, q.body.reason)));
f.get('/settlements', read, r.filters, h((q) => bank.listSettlements(q.query)));
f.post('/settlements/:provider', reconcile, r.settlement, made(async (q) => bank.getSettlement(await bank.loadSettlement(q.user, q.params.provider, q.body))));
f.get('/settlements/:id', read, id, h((q) => bank.getSettlement(q.params.id)));
f.post('/settlements/:id/recheck', reconcile, id, h(async (q) => { await bank.recheckSettlement(q.user, q.params.id); return bank.getSettlement(q.params.id); }));
f.post('/settlements/:id/post', reconcile, id, h(async (q) => { await bank.postSettlement(q.user, q.params.id); return bank.getSettlement(q.params.id); }));

// Payroll components and payslips. Salaries themselves stay on /salary.
f.get('/payroll/components', global('payroll.manage'), h(payroll.listComponents));
f.post('/payroll/components', global('payroll.manage'), r.component, waits((q) => payroll.createComponent(q.user, q.body)));
f.post('/payroll/components/:id/retire', global('payroll.manage'), id, done((q) => payroll.retireComponent(q.user, q.params.id)));
f.put('/payroll/salaries/:id/components', global('payroll.manage'), id, r.components, h((q) => payroll.applyComponents(q.user, q.params.id, q.body.componentIds)));
f.get('/payroll/salaries/:id/payslip', id, h((q) => payroll.payslip(q.user, q.params.id)));
f.get('/payroll/salaries/:id/payslip.pdf', id, sendPdf('payslip', (q) => payroll.payslip(q.user, q.params.id), pdf.payslipPdf));

// Reports. Add format=csv or format=pdf to any that returns rows.
const report = (path, title, fn) => f.get(`/reports/${path}`, read, r.filters, async (req, res) => {
  const { format } = req.query;
  const data = view(await fn(req.query));
  if (!format || format === 'json') return res.json({ data });
  if (!Array.isArray(data.rows) || !['csv', 'pdf'].includes(format)) throw new HttpError(400, 'This report is available as json, csv or pdf where it has rows');
  await audit(db, req.user, 'report.exported', 'report', path, { after: { format, filters: req.query } });
  res.set('Cache-Control', 'private, no-store').attachment(`${path}.${format}`);
  if (format === 'pdf') return res.type('application/pdf').send(await pdf.reportPdf(title, data));
  return res.type('text/csv').send(reports.csv(data.rows, Object.keys(data.rows[0] ?? {}).map((k) => [k, k])));
});
report('dashboard', 'Finance dashboard', reports.dashboard);
report('collections', 'Billing and collections', reports.collections);
report('receivables-ageing', 'Money owed by students', reports.receivablesAgeing);
report('payables-ageing', 'Money owed to suppliers and staff', reports.payablesAgeing);
report('forecast', 'Instalments still to come', reports.forecast);
report('trial-balance', 'Trial balance', reports.trialBalance);
report('income-expenditure', 'Income and expenditure', reports.incomeExpenditure);
report('cash-flow', 'Cash flow', reports.cashFlow);
report('exceptions', 'Exceptions', reports.exceptions);
f.get('/exports', read, h(reports.listExports));
f.post('/exports/journals', keep, r.ledgerExport, async (req, res) => {
  const text = await reports.exportJournals(req.user, req.body);
  res.set('Cache-Control', 'private, no-store').attachment(`journals-${req.body.format}-${req.body.from}-${req.body.to}.csv`).type('text/csv').send(text);
});

// ---- /payments ----

export const paymentsRouter = Router();
const p = paymentsRouter;
p.use(auth);

p.get('/providers', h(pay.providersForPayers));
p.get('/mine', r.filters, h((q) => pay.myPayments(q.user, q.query)));
p.post('/checkout', r.checkout, made((q) => pay.startCheckout(q.user, q.body, q.get('idempotency-key')?.slice(0, 200))));
p.post('/transfers', upload.single('file'), r.transfer, made((q) => pay.submitTransfer(q.user, q.body, q.file)));

p.get('/', need('fees.read'), r.filters, h((q) => pay.listPayments(q.user, q.query)));
p.post('/', need('fees.record_payment'), r.payment, h((q) => pay.recordPayment(q.user, q.body), 201));
p.get('/unmatched', global('payments.verify'), h(pay.unmatchedCallbacks));
p.post('/unmatched/:id/match', need('payments.verify'), id, r.match, h((q) => pay.matchCallback(q.user, q.params.id, q.body)));
p.get('/admin/providers', global('providers.manage'), h(pay.listProviders));
p.patch('/admin/providers/:code', global('providers.manage'), r.provider, h((q) => pay.updateProvider(q.user, q.params.code, q.body)));
p.get('/receipts/:id', id, h((q) => pay.getReceipt(q.user, q.params.id)));
p.get('/receipts/:id/pdf', id, sendPdf('receipt', (q) => pay.getReceipt(q.user, q.params.id), pdf.receiptPdf));
p.post('/receipts/:id/reversal', need('fees.record_payment'), id, r.reason, waits((q) => pay.requestReversal(q.user, q.params.id, q.body.reason)));

// Plays the payer or the provider while developing. Answers 404 unless the simulator is on.
p.post('/simulator/:reference', r.simulate, h(async (q) => {
  if (!simulatorOn()) throw new HttpError(404, 'Not found');
  const event = await simulate(q.params.reference, q.body);
  if (!event) throw new HttpError(404, 'No such simulated payment');
  if (q.body.sendCallback === false) return { event, callback: 'not sent' };
  const body = JSON.stringify(event);
  return { event, callback: await pay.receiveCallback('simulator', { rawBody: Buffer.from(body), headers: signBody(body) }) };
}));

p.get('/:id', id, h((q) => pay.getPayment(q.user, q.params.id)));
p.get('/:id/proof', id, file((q) => pay.proofFile(q.user, q.params.id)));
p.post('/:id/check', id, h(async (q) => { const x = await pay.checkOwnPayment(q.user, q.params.id); return { ...(await pay.getPayment(q.user, q.params.id)), ...(x.provider_unavailable ? { provider_unavailable: true } : {}) }; }));
p.post('/:id/cancel', id, h(async (q) => { await pay.cancelPayment(q.user, q.params.id); return pay.getPayment(q.user, q.params.id); }));
p.post('/:id/verification', need('payments.verify'), id, r.decision, h((q) => pay.verifyPayment(q.user, q.params.id, q.body)));
p.post('/:id/accept-amount', need('payments.verify'), id, r.note, h((q) => pay.acceptAmount(q.user, q.params.id, q.body.note)));

// ---- Provider callbacks (public, signed) ----

// Mounted before the JSON parser, because a signature covers the exact bytes that were sent.
export const callbackRouter = Router();
callbackRouter.post('/:provider', express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
  try {
    res.json({ received: true, result: await pay.receiveCallback(req.params.provider, { rawBody: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), headers: req.headers }) });
  } catch (e) {
    if (e instanceof CallbackRejected) {
      logger.error(`Callback for ${req.params.provider} refused from ${req.ip}: ${e.message}`);
      return void res.status(401).json({ message: 'Signature not accepted' });
    }
    throw e;
  }
});
