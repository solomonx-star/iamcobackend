import { body, query } from 'express-validator';
import { bool, check, date, dateTime, list, oneOf, optDate, optList, optText, optUuid, text, uuid } from '../validators/common.js';

const MAX = 999_999_999_999;
const twoDecimals = (v) => Math.abs(Number(v) * 100 - Math.round(Number(v) * 100)) < 1e-4;
// An amount in SLE: above zero, with cents at most.
const amount = (f, { min = 0.01, max = MAX } = {}) => body(f).isFloat({ min, max }).withMessage(`${f} must be a number from ${min} to ${max}`).bail().custom(twoDecimals).withMessage(`${f} can have at most two decimals`).toFloat();
const optAmount = (f, o) => amount(f, o).optional({ values: 'null' });
const int = (f, min, max) => body(f).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
const some = (f, max) => [list(f, max), body(f).notEmpty().withMessage(`${f} cannot be empty`)];
const optBool = (f) => bool(f).optional();
const notFuture = (f) => date(f).bail().custom((v) => v <= new Date().toISOString().slice(0, 10)).withMessage(`${f} cannot be in the future`);
const METHODS = ['cash', 'bank_transfer', 'card', 'mobile_money', 'cheque'];
const optEmail = body('email').optional({ values: 'falsy' }).isEmail().withMessage('Valid email required');
const optWords = (...fs) => fs.map((f) => optText(f));

export const reason = check(text('reason'));
export const note = check(text('note'));
export const decision = check(bool('approve'), optText('note'));
export const filters = check(...['studentId', 'campusId', 'programmeId', 'intakeId', 'termId', 'academicYearId', 'departmentId', 'costCentreId', 'supplierId', 'invoiceId', 'applicationId', 'accountId', 'schemeId', 'sponsorId', 'cashierId']
  .map((n) => query(n).optional().isUUID().withMessage(`Invalid ${n}`)), ...['from', 'to', 'date'].map((n) => query(n).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${n} must be a date (YYYY-MM-DD)`)),
...['status', 'kind', 'method', 'search', 'groupBy', 'format', 'provider'].map((n) => query(n).optional().isString().isLength({ max: 100 }).withMessage(`${n} must be text`)));

const feeLines = [...some('lines', 100), text('lines.*.label', 200), text('lines.*.feeType', 50), amount('lines.*.amount')];
const instalments = [optList('instalments', 24), optText('instalments.*.label', 100), amount('instalments.*.percent', { max: 100 }), optDate('instalments.*.dueOn'), int('instalments.*.dueInDays', 0, 1000).optional()];
const scheduleScope = [...['programmeId', 'intakeId', 'campusId', 'courseId', 'academicYearId'].map(optUuid), optText('studentCategory', 50)];
export const schedule = check(text('name', 200), ...scheduleScope, ...feeLines, ...instalments);
export const feeType = check(optText('name', 200), optUuid('incomeAccountId'), optBool('isActive'));
export const bill = check(uuid('termId'), optList('studentIds', 2000), uuid('studentIds.*'), optBool('preview'));
export const invoice = check(uuid('studentId'), ...feeLines, optUuid('termId'), optDate('dueOn'), optText('note', 500));
export const category = check(text('category', 50));
export const credit = check(uuid('invoiceId'), oneOf('kind', ['credit_note', 'discount', 'waiver', 'write_off']), amount('amount'), text('reason'));
export const plan = check(...some('instalments', 36), date('instalments.*.dueOn'), amount('instalments.*.amount'), optText('instalments.*.label', 100), text('reason'));
export const preview = check(optBool('preview'));
export const hold = check(...some('services', 20), text('services.*', 50), text('reason'));

export const payment = check(uuid('studentId'), optUuid('invoiceId'), amount('amount'), oneOf('method', METHODS), optText('reference', 200), optUuid('bankAccountId'), notFuture('paidOn').optional({ values: 'null' }), optText('note'), optBool('allowCredit'));
export const transfer = check(optUuid('invoiceId'), optUuid('applicationId'), amount('amount'), body('method').optional().isIn(['bank_transfer', 'mobile_money', 'cheque']).withMessage('method must be bank_transfer, mobile_money or cheque'),
  text('reference', 200), optUuid('bankAccountId'), notFuture('paidOn'), optText('note'));
export const checkout = check(optUuid('invoiceId'), optUuid('applicationId'), body().custom((b) => Boolean(b?.invoiceId) !== Boolean(b?.applicationId)).withMessage('Give either invoiceId or applicationId'), text('provider', 50), optAmount('amount'),
  body('method').optional().isIn(['card', 'mobile_money', 'bank_transfer']).withMessage('method must be card, mobile_money or bank_transfer'), body('returnUrl').optional().isURL({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] }).withMessage('returnUrl must be a web address'));
export const match = check(optUuid('studentId'), optUuid('applicationId'), optUuid('invoiceId'), body('method').optional().isIn(['card', 'mobile_money', 'bank_transfer']), text('note'));
export const provider = check(optBool('isEnabled'), body('mode').optional().isIn(['sandbox', 'production']).withMessage('mode must be sandbox or production'), optText('sandboxEvidence'), optText('productionEvidence'), optUuid('bankAccountId'));
export const simulate = check(oneOf('outcome', ['successful', 'failed', 'cancelled', 'reversed', 'disputed']), optText('refundNumber', 50), optAmount('amount'), optBool('sendCallback'));
export const sessionOpen = check(optUuid('campusId'), optAmount('openingFloat', { min: 0 }));
export const sessionClose = check(amount('countedCash', { min: 0 }), optList('countDetail', 30), amount('countDetail.*.value'), int('countDetail.*.count', 0, 1_000_000), optText('differenceReason'));
export const optNote = check(optText('note'));
export const refund = check(optUuid('studentId'), optUuid('paymentId'), amount('amount'), text('reason'), text('payeeDetails', 500));
export const refundReview = check(bool('eligible'), text('note'));
export const refundPay = check(oneOf('method', ['cash', 'bank_transfer', 'mobile_money', 'cheque', 'provider']), optText('reference', 200), optUuid('bankAccountId'));

export const sponsor = (isNew) => check(isNew ? text('name', 200) : optText('name', 200), ...optWords('contactName', 'phone', 'address', 'reportingObligations'), optEmail, optBool('isActive'));
export const sponsorPayment = check(optUuid('schemeId'), amount('amount'), oneOf('method', METHODS), text('reference', 200), optUuid('bankAccountId'), notFuture('receivedOn'));
export const scheme = check(text('name', 200), optUuid('sponsorId'), oneOf('awardType', ['percentage', 'fixed']), amount('awardValue'), optList('coveredFeeTypes', 30), text('coveredFeeTypes.*', 50), optBool('canCombine'), optUuid('academicYearId'), optList('programmeIds', 100), uuid('programmeIds.*'),
  text('eligibility', 5000), optList('documents', 20), text('documents.*.key', 50), text('documents.*.label', 200), optBool('documents.*.required'), ...some('rubric', 20), text('rubric.*.key', 50), text('rubric.*.label', 200), amount('rubric.*.max', { max: 1000 }),
  int('panelSize', 1, 20).optional(), optAmount('fundingLimit'), int('maxAwards', 1, 100_000).optional({ values: 'null' }), optText('renewalConditions', 5000), dateTime('opensAt'), dateTime('closesAt'));
export const schemeStatus = check(oneOf('status', ['open', 'closed']));
export const scholarshipApplication = check(text('statement', 20_000), optText('circumstances', 20_000));
export const documentType = check(text('type', 50));
export const scores = check(...some('scores', 20), text('scores.*.key', 50), amount('scores.*.score', { min: 0, max: 1000 }), optText('note'));
export const shortlist = check(bool('eligible'), optText('note'));
export const award = check(optAmount('value'), optUuid('academicYearId'), text('reason'));
export const renewal = check(uuid('academicYearId'), bool('conditionsMet'), text('reason'));

export const account = check(text('code', 20), text('name', 200), oneOf('type', ['asset', 'liability', 'equity', 'income', 'expense']), optBool('isCash'));
export const accountUpdate = check(body('name').optional().isString().trim().notEmpty().withMessage('name cannot be empty'), optBool('isActive'));
export const costCentre = check(text('code', 50), text('name', 200), body('kind').optional().isIn(['cost_centre', 'project']).withMessage('kind must be cost_centre or project'), optBool('isActive'));
export const period = check(text('name', 100), date('startsOn'), date('endsOn'));
const dims = (prefix) => ['campusId', 'departmentId', 'costCentreId'].map((d) => optUuid(prefix + d));
export const journal = check(date('date'), text('description', 500), list('lines', 200), body('lines').isArray({ min: 2 }).withMessage('A journal needs at least two lines'), uuid('lines.*.accountId'), optAmount('lines.*.debit', { min: 0 }), optAmount('lines.*.credit', { min: 0 }),
  optText('lines.*.memo', 500), optUuid('lines.*.programmeId'), ...dims('lines.*.'));
const costLines = [...some('lines', 200), uuid('lines.*.accountId'), text('lines.*.description', 500), amount('lines.*.amount'), ...dims('lines.*.')];
export const supplier = (isNew) => check(isNew ? text('name', 200) : body('name').optional().isString().trim().notEmpty().withMessage('name cannot be empty'), ...optWords('taxNumber', 'contactName', 'phone', 'address', 'paymentDetails'), optEmail, optBool('isActive'));
export const order = check(uuid('supplierId'), optDate('orderedOn'), ...costLines, optText('note'), text('reason'));
export const supplierBill = check(uuid('supplierId'), text('supplierReference', 100), optUuid('purchaseOrderId'), notFuture('billedOn'), optDate('dueOn'), ...costLines, optText('note'));
export const claim = check(notFuture('billedOn'), ...costLines, text('note'));
export const voucher = check(...some('payables', 100), uuid('payables.*.payableId'), amount('payables.*.amount'), oneOf('method', ['cash', 'bank_transfer', 'mobile_money', 'cheque']), optUuid('bankAccountId'),
  body('bankAccountId').if(body('method').not().equals('cash')).isUUID().withMessage('bankAccountId is required unless the voucher is paid in cash'), optText('note'));
export const reference = check(text('reference', 200));
export const budget = (isNew) => check(...(isNew ? [text('name', 200), date('startsOn'), date('endsOn')] : []), ...some('lines', 1000), uuid('lines.*.accountId'), amount('lines.*.amount'), ...dims('lines.*.'));
export const explanation = check(text('explanation'));
export const statement = check(...some('lines', 5000), date('lines.*.date'), text('lines.*.description', 500), optText('lines.*.reference', 200), body('lines.*.amount').isFloat({ min: -MAX, max: MAX }).custom((v) => Number(v) !== 0 && twoDecimals(v)).withMessage('Each amount must be a number other than zero, with cents at most').toFloat());
export const matchLines = check(...some('journalLineIds', 500), uuid('journalLineIds.*'));
export const reconciliation = check(notFuture('statementDate'), body('statementBalance').isFloat({ min: -MAX, max: MAX }).custom(twoDecimals).withMessage('statementBalance must be a number').toFloat(), optText('note'));
export const deposit = check(uuid('bankAccountId'), amount('amount'), notFuture('depositedOn'), text('reference', 200));
export const settlement = check(text('reference', 200), notFuture('settledOn'), uuid('bankAccountId'), ...some('lines', 5000), text('lines.*.providerReference', 200),
  body('lines.*.amount').isFloat({ min: -MAX, max: MAX }).custom((v) => Number(v) !== 0 && twoDecimals(v)).withMessage('Each amount must be a number other than zero, with cents at most').toFloat(), optAmount('lines.*.fee', { min: 0 }));
export const component = check(text('name', 200), oneOf('kind', ['allowance', 'deduction']), oneOf('basis', ['fixed', 'percent_of_salary']), amount('value'), optBool('isStatutory'), body('effectiveFrom').matches(/^\d{4}-(0[1-9]|1[0-2])$/).withMessage('effectiveFrom must be YYYY-MM'), text('reason'));
export const components = check(list('componentIds', 50), uuid('componentIds.*'));
export const ledgerExport = check(date('from'), date('to'), oneOf('format', ['quickbooks', 'xero', 'generic']), optBool('includeExported'));
