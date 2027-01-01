// Bank statements, cash banking, provider settlements and reconciliation.
import { createHash } from 'crypto';
import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { addDays, cents, find, lock, money, sle, total } from './common.js';
import { post } from './ledger.js';

// ---- Banking cash ----

export const depositCash = (actor, b) => db.transaction(async (trx) => {
  const bank = await find(trx, 'bank_accounts', b.bankAccountId, 'Bank account');
  await trx('ledger_accounts').where({ system_key: 'cash' }).forUpdate().first('id');
  const { rows } = await trx.raw(`SELECT coalesce(sum(l.debit - l.credit), 0) AS n FROM journal_lines l JOIN journal_entries j ON j.id = l.entry_id JOIN ledger_accounts a ON a.id = l.account_id WHERE a.system_key = 'cash' AND j.status = 'posted'`);
  if (cents(b.amount) > cents(rows[0].n)) throw new HttpError(409, `The records show ${sle(rows[0].n)} of cash on hand`);
  const [d] = await trx('cash_deposits').insert({ ...pick(b, ['bankAccountId', 'amount', 'depositedOn', 'reference']), recorded_by: actor.id }).returning('*');
  await post(trx, actor, { date: b.depositedOn, description: `Cash banked, ${b.reference}`, sourceType: 'cash_deposit', sourceId: d.id, lines: [{ account: bank.ledger_account_id, debit: b.amount }, { account: '#cash', credit: b.amount }] });
  await audit(trx, actor, 'cash.deposited', 'cash_deposit', d.id, { after: d });
  return d;
});

// ---- Statements ----

// The same line loaded twice is skipped. Two identical lines within one file are both kept.
export const loadStatement = (actor, bankAccountId, lines) => db.transaction(async (trx) => {
  await find(trx, 'bank_accounts', bankAccountId, 'Bank account');
  const seen = {};
  const rows = lines.map((l) => {
    const key = JSON.stringify([l.date, l.description.trim(), l.reference ?? '', cents(l.amount)]);
    seen[key] = (seen[key] ?? 0) + 1;
    return { bank_account_id: bankAccountId, line_date: l.date, description: l.description.trim(), reference: l.reference || null, amount: l.amount, fingerprint: createHash('sha256').update(`${key}#${seen[key]}`).digest('hex'), loaded_by: actor.id };
  });
  const added = await trx('bank_statement_lines').insert(rows).onConflict(['bank_account_id', 'fingerprint']).ignore().returning('id');
  await audit(trx, actor, 'bank_statement.loaded', 'bank_account', bankAccountId, { after: { lines: rows.length, added: added.length } });
  return { added: added.length, skipped: rows.length - added.length, ...(await autoMatch(trx, actor, bankAccountId)) };
});

const ledgerLines = (conn, bankAccountId) => conn('journal_lines as l').join('journal_entries as j', 'j.id', 'l.entry_id').join('bank_accounts as b', 'b.ledger_account_id', 'l.account_id').where('b.id', bankAccountId).where('j.status', 'posted')
  .leftJoin('bank_matches as m', 'm.journal_line_id', 'l.id').select('l.id', 'j.entry_number', 'j.entry_date', 'j.description', 'j.source_type', 'j.source_id', conn.raw('l.debit - l.credit as amount'));
const openStatement = (conn, bankAccountId) => conn('bank_statement_lines as s').leftJoin('bank_matches as m', 'm.statement_line_id', 's.id').where('s.bank_account_id', bankAccountId).whereNull('m.statement_line_id').select('s.*');
const REFS = `coalesce((SELECT concat_ws(' ', f.receipt_number, f.reference) FROM fee_payments f WHERE f.id = j.source_id), (SELECT v.reference FROM payment_vouchers v WHERE v.id = j.source_id), (SELECT d.reference FROM cash_deposits d WHERE d.id = j.source_id),
  (SELECT t.settlement_reference FROM provider_settlements t WHERE t.id = j.source_id), (SELECT r.reference FROM refunds r WHERE r.id = j.source_id), (SELECT p.reference FROM sponsor_payments p WHERE p.id = j.source_id), '')`;

// Matches only when the amount agrees, the dates are close and the reference appears on the statement. Anything less certain is left for a person.
const autoMatch = async (trx, actor, bankAccountId) => {
  const ours = await ledgerLines(trx, bankAccountId).whereNull('m.journal_line_id').select(trx.raw(`${REFS} as refs`));
  const used = new Set();
  const rows = [];
  for (const s of await openStatement(trx, bankAccountId)) {
    const text = `${s.reference ?? ''} ${s.description}`.toLowerCase();
    const hits = ours.filter((o) => !used.has(o.id) && cents(o.amount) === cents(s.amount) && Math.abs(Date.parse(o.entry_date) - Date.parse(s.line_date)) <= 10 * 86_400_000
      && o.refs.toLowerCase().split(/\s+/).some((r) => r.length >= 4 && text.includes(r)));
    if (hits.length !== 1) continue;
    used.add(hits[0].id);
    rows.push({ statement_line_id: s.id, journal_line_id: hits[0].id, matched_by: actor.id });
  }
  if (rows.length) await trx('bank_matches').insert(rows);
  return { matched: rows.length, unmatched: (await openStatement(trx, bankAccountId)).length };
};

// One statement line can answer several ledger lines, for example a batch of transfers.
export const matchLine = (actor, statementLineId, journalLineIds) => db.transaction(async (trx) => {
  const s = await lock(trx, 'bank_statement_lines', statementLineId, 'Statement line');
  if (await trx('bank_matches').where({ statement_line_id: s.id }).first()) throw new HttpError(409, 'This line is already matched');
  const ours = await ledgerLines(trx, s.bank_account_id).whereIn('l.id', journalLineIds).whereNull('m.journal_line_id');
  if (ours.length !== new Set(journalLineIds).size) throw new HttpError(409, 'Some ledger lines are already matched or belong to another account');
  if (cents(total(ours)) !== cents(s.amount)) throw new HttpError(409, `The ledger lines add up to ${sle(total(ours))}, not ${sle(s.amount)}`);
  await trx('bank_matches').insert(ours.map((o) => ({ statement_line_id: s.id, journal_line_id: o.id, matched_by: actor.id })));
  await audit(trx, actor, 'bank_line.matched', 'bank_statement_line', s.id, { after: { journalLineIds } });
});
export const unmatchLine = (actor, statementLineId, reason) => db.transaction(async (trx) => {
  const s = await lock(trx, 'bank_statement_lines', statementLineId, 'Statement line');
  if (await trx('bank_reconciliations').where({ bank_account_id: s.bank_account_id }).where('statement_date', '>=', s.line_date).first('id')) throw new HttpError(409, 'This line is part of a completed reconciliation');
  const rows = await trx('bank_matches').where({ statement_line_id: s.id }).del().returning('*');
  if (!rows.length) throw new HttpError(409, 'This line is not matched');
  await audit(trx, actor, 'bank_line.unmatched', 'bank_statement_line', s.id, { before: rows, after: { reason } });
});

const position = async (conn, bankAccountId, date) => {
  const ours = await ledgerLines(conn, bankAccountId).where('j.entry_date', '<=', date).select('m.statement_line_id', conn.raw('(SELECT s.line_date FROM bank_statement_lines s WHERE s.id = m.statement_line_id) as matched_on'));
  const theirs = await conn('bank_statement_lines as s').where('s.bank_account_id', bankAccountId).where('s.line_date', '<=', date)
    .select('s.*', conn.raw(`(SELECT coalesce(sum(l.debit - l.credit), 0) FROM bank_matches m JOIN journal_lines l ON l.id = m.journal_line_id JOIN journal_entries j ON j.id = l.entry_id WHERE m.statement_line_id = s.id AND j.entry_date <= ?) as explained`, [date]));
  return {
    ledgerBalance: total(ours),
    unmatchedLedger: ours.filter((o) => !o.matched_on || o.matched_on > date),
    unmatchedStatement: theirs.map((t) => ({ ...t, unexplained: money(cents(t.amount) - cents(t.explained)) })).filter((t) => t.unexplained !== 0),
  };
};
export const bankPosition = async (bankAccountId, date) => {
  const p = await position(db, bankAccountId, date);
  return { ...p, expectedStatementBalance: money(cents(p.ledgerBalance) - cents(total(p.unmatchedLedger)) + cents(total(p.unmatchedStatement, (t) => t.unexplained))), generatedAt: new Date() };
};
export const completeReconciliation = (actor, bankAccountId, b) => db.transaction(async (trx) => {
  await lock(trx, 'bank_accounts', bankAccountId, 'Bank account');
  const p = await position(trx, bankAccountId, b.statementDate);
  const [unmatchedLedger, unmatchedStatement] = [total(p.unmatchedLedger), total(p.unmatchedStatement, (t) => t.unexplained)];
  const gap = cents(b.statementBalance) - (cents(p.ledgerBalance) - cents(unmatchedLedger) + cents(unmatchedStatement));
  if (gap) throw new HttpError(409, `The statement is ${sle(money(Math.abs(gap)))} ${gap > 0 ? 'more' : 'less'} than the records explain. Check that every statement line is loaded, and that the opening balance was entered as a journal`);
  if (p.unmatchedStatement.length && !b.note) throw new HttpError(409, 'Explain the statement lines that have no match');
  const [r] = await trx('bank_reconciliations').insert({
    bank_account_id: bankAccountId, statement_date: b.statementDate, statement_balance: b.statementBalance, ledger_balance: p.ledgerBalance, unmatched_ledger: unmatchedLedger, unmatched_statement: unmatchedStatement, note: b.note ?? null, completed_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'bank.reconciled', 'bank_account', bankAccountId, { after: r });
  return r;
});
export const listReconciliations = (bankAccountId) => db('bank_reconciliations').where({ bank_account_id: bankAccountId }).orderBy('statement_date', 'desc');
export const listStatement = (bankAccountId, f) => paginate(db('bank_statement_lines as s').where('s.bank_account_id', bankAccountId).select('s.*', db.raw('EXISTS (SELECT 1 FROM bank_matches m WHERE m.statement_line_id = s.id) as is_matched'))
  .modify((q) => { if (f.unmatched === 'true') q.whereRaw('NOT EXISTS (SELECT 1 FROM bank_matches m WHERE m.statement_line_id = s.id)'); }), f, [{ column: 's.line_date', order: 'desc' }, 's.id']);
// Ledger lines a person could match to a statement line: same account, not matched, within a month.
export const suggestMatches = async (statementLineId) => {
  const s = await find(db, 'bank_statement_lines', statementLineId, 'Statement line');
  const ours = await ledgerLines(db, s.bank_account_id).whereNull('m.journal_line_id').whereBetween('j.entry_date', [addDays(s.line_date, -31), addDays(s.line_date, 31)]).orderByRaw('abs((l.debit - l.credit) - ?), j.entry_date', [s.amount]).limit(50);
  return { line: s, candidates: ours };
};

// ---- Provider settlements ----

export const loadSettlement = (actor, code, b) => db.transaction(async (trx) => {
  if (!(await trx('payment_providers').where({ code }).first('code'))) throw new HttpError(404, 'Provider not found');
  const [gross, fees] = [total(b.lines), total(b.lines, (l) => l.fee ?? 0)];
  const [s] = await trx('provider_settlements').insert({
    provider_code: code, settlement_reference: b.reference, settled_on: b.settledOn, bank_account_id: b.bankAccountId, gross, fees, net: money(cents(gross) - cents(fees)), loaded_by: actor.id,
  }).returning('*');
  const payments = Object.fromEntries((await trx('payments').where({ provider_code: code }).whereIn('provider_reference', b.lines.map((l) => l.providerReference))).map((p) => [p.provider_reference, p]));
  const settled = new Set(await trx('provider_settlement_lines').whereIn('payment_id', Object.values(payments).map((p) => p.id)).where({ result: 'matched' }).where('amount', '>', 0).pluck('payment_id'));
  await trx('provider_settlement_lines').insert(b.lines.map((l) => {
    const p = payments[l.providerReference];
    let result = 'matched';
    if (!p) result = 'unknown_payment';
    else if (l.amount < 0) result = cents(p.refunded_amount) >= cents(-l.amount) || p.status === 'reversed' ? 'matched' : 'amount_differs';
    else if (!['successful', 'refunded', 'disputed', 'reversed'].includes(p.status)) result = 'not_successful';
    else if (settled.has(p.id)) result = 'already_settled';
    else if (cents(p.amount) !== cents(l.amount)) result = 'amount_differs';
    return { settlement_id: s.id, provider_reference: l.providerReference, amount: l.amount, fee: l.fee ?? 0, payment_id: p?.id ?? null, result };
  }));
  await audit(trx, actor, 'settlement.loaded', 'provider_settlement', s.id, { after: s });
  return s.id;
});
export const getSettlement = async (id) => {
  const s = await find(db, 'provider_settlements', id, 'Settlement');
  const lines = await db('provider_settlement_lines as l').leftJoin('payments as p', 'p.id', 'l.payment_id').where('l.settlement_id', id).select('l.*', 'p.reference as payment_reference', 'p.status as payment_status').orderBy('l.provider_reference');
  return { ...s, lines, differences: lines.filter((l) => l.result !== 'matched').length };
};
export const listSettlements = (f) => paginate(db('provider_settlements').modify((q) => { if (f.provider) q.where({ provider_code: f.provider }); }), f, [{ column: 'settled_on', order: 'desc' }, 'id']);
export const postSettlement = (actor, id) => db.transaction(async (trx) => {
  const s = await lock(trx, 'provider_settlements', id, 'Settlement');
  if (s.status === 'posted') throw new HttpError(409, 'This settlement is already posted');
  const bad = await trx('provider_settlement_lines').where({ settlement_id: id }).whereNot('result', 'matched').count({ n: '*' }).first();
  if (bad.n) throw new HttpError(409, `${bad.n} lines do not match our payments. Resolve them, then check the settlement again`);
  const bank = await find(trx, 'bank_accounts', s.bank_account_id, 'Bank account');
  await post(trx, actor, {
    date: s.settled_on, description: `${s.provider_code} settlement ${s.settlement_reference}`, sourceType: 'provider_settlement', sourceId: id,
    lines: [{ account: bank.ledger_account_id, debit: s.net }, { account: '#provider_fees', debit: s.fees }, { account: '#provider_clearing', credit: s.gross }],
  });
  await trx('provider_settlements').where({ id }).update({ status: 'posted', posted_by: actor.id });
  await audit(trx, actor, 'settlement.posted', 'provider_settlement', id);
});
// Judges the unmatched lines again, after a missing payment has been recovered or matched.
export const recheckSettlement = (actor, id) => db.transaction(async (trx) => {
  const s = await lock(trx, 'provider_settlements', id, 'Settlement');
  if (s.status === 'posted') throw new HttpError(409, 'This settlement is already posted');
  await trx.raw(`UPDATE provider_settlement_lines l SET payment_id = p.id, result = CASE
      WHEN l.amount < 0 THEN CASE WHEN p.refunded_amount >= -l.amount OR p.status = 'reversed' THEN 'matched' ELSE 'amount_differs' END
      WHEN p.status NOT IN ('successful','refunded','disputed','reversed') THEN 'not_successful'
      WHEN EXISTS (SELECT 1 FROM provider_settlement_lines o WHERE o.payment_id = p.id AND o.id <> l.id AND o.result = 'matched' AND o.amount > 0) THEN 'already_settled'
      WHEN p.amount <> l.amount THEN 'amount_differs' ELSE 'matched' END
    FROM payments p WHERE l.settlement_id = :id AND l.result <> 'matched' AND p.provider_code = :code AND p.provider_reference = l.provider_reference`, { id, code: s.provider_code });
  await audit(trx, actor, 'settlement.rechecked', 'provider_settlement', id);
});
