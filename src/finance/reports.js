// Figures for managers and the exports for QuickBooks and Xero. Formulas are described in docs/FINANCE.md.
import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { addDays, cents, find, fullNameSql, money, today, total } from './common.js';

const stamp = (data) => ({ ...data, currency: 'SLE', generatedAt: new Date() });
const range = (f) => ({ from: f.from ?? `${today().slice(0, 4)}-01-01`, to: f.to ?? today() });
const INVOICE_FILTERS = { campusId: 'i.campus_id', programmeId: 'i.programme_id', intakeId: 'i.intake_id', academicYearId: 'i.academic_year_id', termId: 'i.term_id' };
const byInvoice = (q, f) => { for (const [k, col] of Object.entries(INVOICE_FILTERS)) if (f[k]) q.where(col, f[k]); return q; };
const between = (q, col, { from, to }) => q.where(col, '>=', from).whereRaw('?? < ?::date + 1', [col, to]);
const percent = (n, d) => (cents(d) > 0 ? Math.round((cents(n) / cents(d)) * 1000) / 10 : null);

// ---- Students ----

const SUMS = 'count(*) AS invoices, coalesce(sum(b.total_amount),0) AS billed, coalesce(sum(b.credited),0) AS credited, coalesce(sum(b.paid),0) AS collected, coalesce(sum(b.balance),0) AS outstanding';
const withRate = (r) => ({ ...r, collectionRate: percent(r.collected, money(cents(r.billed) - cents(r.credited))) });

export const dashboard = async (f) => {
  const r = range(f);
  const invoices = between(byInvoice(db('student_invoices as i').join('invoice_balances as b', 'b.invoice_id', 'i.id'), f), 'i.created_at', r).whereNot('i.kind', 'opening');
  const [sums, old, overdue, statuses, exceptions, credits, refunds, cash, waiting] = await Promise.all([
    invoices.clone().select(db.raw(SUMS)).first(),
    // Debts from the old books are not fees billed here, so they stand apart.
    byInvoice(db('student_invoices as i').join('invoice_balances as b', 'b.invoice_id', 'i.id').where('i.kind', 'opening'), f).select(db.raw('coalesce(sum(b.total_amount - b.credited), 0) AS amount, coalesce(sum(b.balance), 0) AS outstanding')).first(),
    between(byInvoice(db('instalment_balances as n').join('student_invoices as i', 'i.id', 'n.invoice_id'), f), 'i.created_at', r).whereNot('i.kind', 'opening').where('n.due_on', '<', today()).sum({ n: 'n.outstanding' }).first(),
    between(db('payments'), 'initiated_at', r).groupBy('status').select('status').count({ count: '*' }).sum({ amount: 'amount' }),
    db('payments').whereNotNull('exception').whereIn('status', ['pending', 'failed', 'cancelled', 'disputed', 'successful']).groupBy('exception').select('exception').count({ count: '*' }),
    between(db('student_credits'), 'created_at', r).groupBy('kind').select('kind').sum({ amount: 'amount' }),
    between(db('refunds'), 'requested_at', r).groupBy('status').select('status').count({ count: '*' }).sum({ amount: 'amount' }),
    balances(today(), (q) => q.where((w) => w.where('a.is_cash', true).orWhere('a.system_key', 'provider_clearing'))),
    db.raw(`SELECT (SELECT count(*) FROM payments WHERE status = 'pending' AND provider_code IS NULL) AS to_verify, (SELECT count(*) FROM payment_callbacks WHERE outcome = 'unmatched') AS unmatched,
      (SELECT count(*) FROM cashier_sessions WHERE status = 'closed') AS sessions_to_review, (SELECT count(*) FROM refunds WHERE status = 'requested') AS refunds_to_review`),
  ]);
  return stamp({
    ...r, ...withRate(sums), overdue: overdue.n ?? 0, broughtForward: old, payments: statuses, exceptions, credits, refunds, cashPosition: cash.map((a) => ({ code: a.code, name: a.name, balance: a.balance })), waiting: waiting.rows[0],
  });
};

const GROUPS = {
  programme: ['programmes', 'i.programme_id', 'g.name'], campus: ['campuses', 'i.campus_id', 'g.name'], intake: ['intakes', 'i.intake_id', 'g.name'], course: ['courses', 'i.course_id', 'g.title'],
  term: ['academic_terms', 'i.term_id', 'g.name'], academicYear: ['academic_years', 'i.academic_year_id', 'g.name'],
};
export const collections = async (f) => {
  const r = range(f);
  const by = f.groupBy ?? 'programme';
  if (GROUPS[by]) {
    const [table, col, name] = GROUPS[by];
    const rows = await between(byInvoice(db('student_invoices as i').join('invoice_balances as b', 'b.invoice_id', 'i.id'), f), 'i.created_at', r).whereNot('i.kind', 'opening').leftJoin(`${table} as g`, 'g.id', col)
      .groupBy('g.id').select('g.id as group_id', db.raw(`coalesce(${name}::text, 'Not stated') as "group"`), db.raw(SUMS)).orderBy('group');
    return stamp({ ...r, groupBy: by, rows: rows.map(withRate) });
  }
  if (by === 'scholarship') {
    const rows = await between(byInvoice(db('student_credits as c').join('student_invoices as i', 'i.id', 'c.invoice_id'), f), 'c.created_at', r).join('scholarship_awards as w', 'w.id', 'c.award_id').join('scholarship_schemes as h', 'h.id', 'w.scheme_id')
      .leftJoin('sponsors as s', 's.id', 'h.sponsor_id').groupBy('h.id', 's.name').select('h.id as group_id', 'h.name as group', 's.name as sponsor').countDistinct({ students: 'c.student_id' }).sum({ amount: 'c.amount' }).orderBy('h.name');
    return stamp({ ...r, groupBy: by, rows });
  }
  const label = { channel: "coalesce(v.name, f.method)", month: "to_char(f.created_at, 'YYYY-MM')" }[by];
  if (!label) throw new HttpError(400, `groupBy must be one of: ${[...Object.keys(GROUPS), 'scholarship', 'channel', 'month'].join(', ')}`);
  const rows = await between(db('fee_payments as f').leftJoin('payments as p', 'p.id', 'f.payment_id').leftJoin('payment_providers as v', 'v.code', 'p.provider_code'), 'f.created_at', r)
    .groupByRaw(label).select(db.raw(`${label} as "group", count(*) FILTER (WHERE f.amount > 0) AS receipts, coalesce(sum(f.amount) FILTER (WHERE f.amount > 0), 0) AS received, coalesce(-sum(f.amount) FILTER (WHERE f.amount < 0), 0) AS reversed, sum(f.amount) AS net`)).orderBy('group');
  return stamp({ ...r, groupBy: by, rows });
};

const BUCKETS = [['notDue', null, 0], ['days1to30', 1, 30], ['days31to60', 31, 60], ['days61to90', 61, 90], ['over90', 91, null]];
const bucketSql = (due, amount, on) => BUCKETS.map(([name, lo, hi]) => `coalesce(sum(${amount}) FILTER (WHERE ${[lo !== null && `'${on}'::date - ${due} >= ${lo}`, hi !== null && `'${on}'::date - ${due} <= ${hi}`].filter(Boolean).join(' AND ')}), 0) AS "${name}"`).join(', ');
const bucketTotals = (rows) => Object.fromEntries([...BUCKETS.map(([n]) => n), 'total'].map((k) => [k, total(rows, (r) => r[k])]));

export const receivablesAgeing = async (f) => {
  const rows = await byInvoice(db('instalment_balances as n').join('student_invoices as i', 'i.id', 'n.invoice_id'), f).join('students as s', 's.id', 'i.student_id').join('persons as p', 'p.id', 's.person_id').where('n.outstanding', '>', 0)
    .groupBy('s.id', 'p.id').select('s.id as student_id', 's.student_number', db.raw(`${fullNameSql()} as name, ${bucketSql('n.due_on', 'n.outstanding', today())}, sum(n.outstanding) as total`)).orderBy('total', 'desc');
  return stamp({ asOf: today(), rows, totals: bucketTotals(rows) });
};
export const payablesAgeing = async () => {
  const { rows } = await db.raw(`SELECT x.payee, ${bucketSql('x.due_on', 'x.left_to_pay', today())}, sum(x.left_to_pay) AS total FROM (
      SELECT coalesce(s.name::text, ${fullNameSql()}) AS payee, b.due_on, b.total - coalesce((SELECT sum(l.amount) FROM voucher_lines l JOIN payment_vouchers v ON v.id = l.voucher_id WHERE l.payable_id = b.id AND v.status = 'paid'), 0) AS left_to_pay
      FROM payables b LEFT JOIN suppliers s ON s.id = b.supplier_id LEFT JOIN users u ON u.id = b.claimant_id LEFT JOIN persons p ON p.id = u.person_id WHERE b.status = 'approved') x
    WHERE x.left_to_pay > 0 GROUP BY x.payee ORDER BY total DESC`);
  return stamp({ asOf: today(), rows, totals: bucketTotals(rows) });
};
// What unpaid instalments would bring in if each were paid on its due date. It is not a prediction.
export const forecast = async (f) => {
  const rows = await byInvoice(db('instalment_balances as n').join('student_invoices as i', 'i.id', 'n.invoice_id'), f).where('n.outstanding', '>', 0)
    .groupByRaw('1').select(db.raw("CASE WHEN n.due_on < ? THEN 'Overdue' ELSE to_char(n.due_on, 'YYYY-MM') END AS month", [today()]), db.raw('count(*) AS instalments, sum(n.outstanding) AS expected'));
  return stamp({ rows: rows.sort((a, b) => (b.month === 'Overdue') - (a.month === 'Overdue') || a.month.localeCompare(b.month)), total: total(rows, (r) => r.expected) });
};

// ---- Ledger ----

const posted = (conn = db) => conn('journal_lines as l').join('journal_entries as j', 'j.id', 'l.entry_id').join('ledger_accounts as a', 'a.id', 'l.account_id').where('j.status', 'posted');
const dims = (q, f) => { for (const [k, col] of Object.entries({ campusId: 'l.campus_id', departmentId: 'l.department_id', programmeId: 'l.programme_id', costCentreId: 'l.cost_centre_id' })) if (f[k]) q.where(col, f[k]); return q; };
const balances = async (to, extra = (q) => q, from) => extra(posted().where('j.entry_date', '<=', to).modify((q) => { if (from) q.where('j.entry_date', '>=', from); }))
  .groupBy('a.id').select('a.id', 'a.code', 'a.name', 'a.type', db.raw('sum(l.debit) as debits, sum(l.credit) as credits, sum(l.debit - l.credit) as balance')).orderBy('a.code');
const source = async () => ({ sourceOfTruth: await getSetting('accounting.source_of_truth') });

export const trialBalance = async (f) => {
  const to = f.to ?? today();
  const rows = (await balances(to, (q) => dims(q, f))).filter((r) => r.balance !== 0).map((r) => ({ code: r.code, name: r.name, type: r.type, debit: Math.max(0, r.balance), credit: Math.max(0, -r.balance) }));
  return stamp({ asOf: to, rows, totals: { debit: total(rows, (r) => r.debit), credit: total(rows, (r) => r.credit) }, ...(await source()) });
};
export const incomeExpenditure = async (f) => {
  const r = range(f);
  const rows = (await balances(r.to, (q) => dims(q.whereIn('a.type', ['income', 'expense']), f), r.from)).map((a) => ({ code: a.code, name: a.name, type: a.type, amount: a.type === 'income' ? 0 - a.balance : a.balance }));
  const sum = (t) => total(rows.filter((a) => a.type === t));
  return stamp({ ...r, rows, totals: { income: sum('income'), expenditure: sum('expense'), surplus: money(cents(sum('income')) - cents(sum('expense'))) }, ...(await source()) });
};
// Money in and out of cash and bank accounts, by what it was for. Transfers between the College's own accounts are left out.
export const cashFlow = async (f) => {
  const r = range(f);
  const { rows } = await db.raw(`SELECT j.source_type AS activity, sum(greatest(m.net, 0)) AS inflow, sum(greatest(-m.net, 0)) AS outflow, sum(m.net) AS net FROM journal_entries j
    JOIN (SELECT l.entry_id, sum(l.debit - l.credit) AS net FROM journal_lines l JOIN ledger_accounts a ON a.id = l.account_id WHERE a.is_cash GROUP BY l.entry_id HAVING sum(l.debit - l.credit) <> 0) m ON m.entry_id = j.id
    WHERE j.status = 'posted' AND j.entry_date BETWEEN :from AND :to GROUP BY j.source_type ORDER BY 1`, r);
  const opening = total(await balances(addDays(r.from, -1), (q) => q.where('a.is_cash', true)), (a) => a.balance);
  const net = total(rows, (x) => x.net);
  return stamp({ ...r, rows, totals: { opening, net, closing: money(cents(opening) + cents(net)) }, ...(await source()) });
};
export const accountBook = async (accountId, f) => {
  const r = range(f);
  const account = await find(db, 'ledger_accounts', accountId, 'Account');
  const opening = (await balances(addDays(r.from, -1), (q) => q.where('a.id', accountId)))[0]?.balance ?? 0;
  let running = cents(opening);
  const rows = (await posted().where('a.id', accountId).whereBetween('j.entry_date', [r.from, r.to]).orderBy(['j.entry_date', 'j.entry_number']).select('j.id as entry_id', 'j.entry_number', 'j.entry_date as date', 'j.description', 'l.memo', 'l.debit', 'l.credit'))
    .map((x) => { running += cents(x.debit) - cents(x.credit); return { ...x, balance: money(running) }; });
  return stamp({ ...r, account, opening, rows, closing: money(running) });
};

// ---- Control checks ----

export const exceptions = async () => {
  const year = Number(today().slice(0, 4));
  const list = (sql, b = {}) => db.raw(sql, b).then((x) => x.rows);
  const [payments, callbacks, references, sessions, differences, sequence, cashOutside, ledgerGap] = await Promise.all([
    list('SELECT id, reference, status, exception, amount, reported_amount, settled_at FROM payments WHERE exception IS NOT NULL ORDER BY updated_at DESC LIMIT 200'),
    list("SELECT id, provider_code, event_type, reference, provider_reference, amount, currency, received_at FROM payment_callbacks WHERE outcome = 'unmatched' ORDER BY received_at LIMIT 200"),
    // The same payer, amount and day is not proof of a duplicate, but it is worth a look.
    list(`SELECT array_agg(reference) AS payments, coalesce(student_id, application_id) AS payer_id, amount, settled_at::date AS day FROM payments WHERE status = 'successful' GROUP BY 2, 3, 4 HAVING count(*) > 1 ORDER BY 4 DESC LIMIT 200`),
    list("SELECT id, cashier_id, opened_at FROM cashier_sessions WHERE status = 'open' AND opened_at < current_date"),
    list('SELECT id, cashier_id, closed_at, expected_cash, counted_cash, counted_cash - expected_cash AS difference, difference_reason, status FROM cashier_sessions WHERE counted_cash <> expected_cash ORDER BY closed_at DESC LIMIT 200'),
    list("SELECT coalesce((SELECT last_value FROM number_sequences WHERE key = 'receipt' AND year = :year), 0) AS issued, (SELECT count(*) FROM fee_payments WHERE created_at >= make_date(:year, 1, 1)) AS recorded", { year }),
    list("SELECT id, reference, amount, initiated_at FROM payments WHERE method = 'cash' AND cashier_session_id IS NULL"),
    list(`SELECT (SELECT coalesce(sum(l.debit - l.credit), 0) FROM journal_lines l JOIN journal_entries j ON j.id = l.entry_id JOIN ledger_accounts a ON a.id = l.account_id WHERE a.system_key = 'receivables' AND j.status = 'posted' AND j.source_type <> 'manual') AS ledger,
      (SELECT coalesce(sum(total_amount), 0) FROM student_invoices) - (SELECT coalesce(sum(amount), 0) FROM student_credits) - (SELECT coalesce(sum(amount), 0) FROM fee_payments WHERE student_id IS NOT NULL)
      + (SELECT coalesce(sum(amount), 0) FROM refunds WHERE student_id IS NOT NULL AND status = 'paid') AS accounts`),
  ]);
  return stamp({
    payments, unmatchedCallbacks: callbacks, possibleDuplicates: references, sessionsLeftOpen: sessions, cashDifferences: differences, cashOutsideSessions: cashOutside,
    receiptSequence: { ...sequence[0], missing: sequence[0].issued - sequence[0].recorded }, studentAccountsAgainstLedger: { ...ledgerGap[0], difference: money(cents(ledgerGap[0].ledger) - cents(ledgerGap[0].accounts)) },
  });
};

// ---- Exports ----

// Text that a spreadsheet would run as a formula is made plain. Numbers are left alone.
export const csv = (rows, columns) => {
  const cell = (v) => {
    if (typeof v === 'number') return String(v);
    let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(([h]) => cell(h)).join(','), ...rows.map((r) => columns.map(([, get]) => cell(typeof get === 'function' ? get(r) : r[get])).join(','))].join('\r\n');
};

const dmy = (d) => d.split('-').reverse().join('/');
const FORMATS = {
  quickbooks: () => [['Journal No.', 'entry_number'], ['Journal Date', (r) => dmy(r.entry_date)], ['Account Name', 'account_name'], ['Description', (r) => r.memo || r.description], ['Debits', (r) => r.debit || ''], ['Credits', (r) => r.credit || ''],
    ['Name', (r) => (r.system_key === 'receivables' ? 'Students' : r.party ?? '')]],
  xero: (tax) => [['*Narration', (r) => `${r.entry_number} ${r.description}`], ['*Date', (r) => dmy(r.entry_date)], ['Description', (r) => r.memo || r.description], ['*AccountCode', 'account_code'], ['*TaxRate', () => tax], ['*Amount', (r) => money(cents(r.debit) - cents(r.credit))],
    ['TrackingName1', (r) => (r.campus_name ? 'Campus' : '')], ['TrackingOption1', 'campus_name'], ['TrackingName2', (r) => (r.department_name ? 'Department' : '')], ['TrackingOption2', 'department_name']],
  generic: () => [['Entry', 'entry_number'], ['Date', 'entry_date'], ['Account code', 'account_code'], ['Account', 'account_name'], ['Debit', 'debit'], ['Credit', 'credit'], ['Description', 'description'], ['Memo', 'memo'], ['Source', 'source_type'],
    ['Campus', 'campus_name'], ['Department', 'department_name'], ['Programme', 'programme_name'], ['Cost centre', 'cost_centre_name']],
};
// Each entry is exported once, so loading two files in a row cannot double the books. includeExported gives a copy without marking anything.
export const exportJournals = (actor, { from, to, format, includeExported }) => db.transaction(async (trx) => {
  await trx.raw("SELECT pg_advisory_xact_lock(hashtext('ledger_export'))");
  const entries = await trx('journal_entries as j').where('j.status', 'posted').whereBetween('j.entry_date', [from, to])
    .modify((q) => { if (!includeExported) q.whereNotExists(trx('ledger_export_entries as x').whereRaw('x.entry_id = j.id').select(trx.raw('1'))); }).orderBy(['j.entry_date', 'j.entry_number']).select('j.id', 'j.total');
  if (!entries.length) throw new HttpError(409, 'There is nothing new to export for these dates');
  const rows = await trx('journal_lines as l').join('journal_entries as j', 'j.id', 'l.entry_id').join('ledger_accounts as a', 'a.id', 'l.account_id').leftJoin('campuses as c', 'c.id', 'l.campus_id').leftJoin('departments as d', 'd.id', 'l.department_id')
    .leftJoin('programmes as p', 'p.id', 'l.programme_id').leftJoin('cost_centres as k', 'k.id', 'l.cost_centre_id').leftJoin('payables as b', 'b.id', 'j.source_id').leftJoin('payment_vouchers as v', 'v.id', 'j.source_id')
    .joinRaw('LEFT JOIN suppliers AS s ON s.id = coalesce(b.supplier_id, v.supplier_id)').whereIn('j.id', entries.map((e) => e.id)).orderBy(['j.entry_date', 'j.entry_number', { column: 'l.debit', order: 'desc' }])
    .select('l.debit', 'l.credit', 'l.memo', 'j.entry_number', 'j.entry_date', 'j.description', 'j.source_type', 'a.code as account_code', 'a.name as account_name', 'a.system_key', 'c.name as campus_name', 'd.name as department_name', 'p.name as programme_name', 'k.name as cost_centre_name', 's.name as party');
  if (!includeExported) {
    const [x] = await trx('ledger_exports').insert({ format, from_date: from, to_date: to, entries: entries.length, total: total(entries, (e) => e.total), created_by: actor.id }).returning('id');
    await trx.batchInsert('ledger_export_entries', entries.map((e) => ({ entry_id: e.id, export_id: x.id })), 500);
  }
  await audit(trx, actor, 'ledger.exported', 'ledger_export', null, { after: { format, from, to, entries: entries.length, includeExported: Boolean(includeExported) } });
  return csv(rows, FORMATS[format](await getSetting('accounting.xero_tax_rate', trx)));
});
export const listExports = () => db('ledger_exports').orderBy('created_at', 'desc').limit(200);
