// The double-entry journal. Other finance files call post() inside their own transaction.
import db from '../config/db.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { cents, find, lock, money, thisYear, today } from './common.js';

const DIMS = ['campus_id', 'department_id', 'programme_id', 'cost_centre_id'];

const accountId = async (trx, account) => {
  if (!account.startsWith('#')) return account;
  const a = await trx('ledger_accounts').where({ system_key: account.slice(1) }).first('id');
  if (!a) throw new Error(`Ledger account ${account} is missing`);
  return a.id;
};

// lines: [{ account: '#system_key' or id, debit?, credit?, memo? }]. dims apply to every line that does not set its own.
export const post = async (trx, actor, { date = today(), description, sourceType, sourceId = null, event = 'posted', status = 'posted', reversesId = null, approvalId = null, dims = {}, lines }) => {
  const rows = [];
  for (const l of lines) {
    const [debit, credit] = [cents(l.debit ?? 0), cents(l.credit ?? 0)];
    if (!debit && !credit) continue;
    rows.push({
      account_id: await accountId(trx, l.account), debit: money(debit), credit: money(credit), memo: l.memo ?? null,
      ...Object.fromEntries(DIMS.map((d) => [d, l[d] ?? dims[d] ?? null])),
    });
  }
  const sum = (k) => rows.reduce((t, r) => t + cents(r[k]), 0);
  if (!rows.length || sum('debit') !== sum('credit')) throw new HttpError(400, 'Debits and credits must be equal');
  const [entry] = await trx('journal_entries').insert({
    entry_number: await nextNumber(trx, 'journal', thisYear()), entry_date: date, description, source_type: sourceType, source_id: sourceId, event, status,
    total: money(sum('debit')), reverses_id: reversesId, approval_id: approvalId, created_by: actor?.id ?? null, posted_at: status === 'posted' ? trx.fn.now() : null,
  }).returning('*');
  await trx('journal_lines').insert(rows.map((r) => ({ ...r, entry_id: entry.id })));
  return entry;
};

// Mirrors the entry an event made, for reversals.
export const postReverse = async (trx, actor, { sourceType, sourceId, event = 'posted', newEvent = 'reversed', description, approvalId }) => {
  const entry = await trx('journal_entries').where({ source_type: sourceType, source_id: sourceId, event, status: 'posted' }).first();
  if (!entry) return null; // recorded before the ledger existed
  const lines = await trx('journal_lines').where({ entry_id: entry.id });
  return post(trx, actor, {
    description, sourceType, sourceId, event: newEvent, reversesId: entry.id, approvalId,
    lines: lines.map((l) => ({ ...l, account: l.account_id, debit: l.credit, credit: l.debit })),
  });
};

export const bankLedger = async (trx, method, bankAccountId) => {
  if (method === 'cash') return '#cash';
  if (!bankAccountId) return '#undeposited';
  return (await find(trx, 'bank_accounts', bankAccountId, 'Bank account')).ledger_account_id;
};

// ---- Set-up ----

export const listAccounts = () => db('ledger_accounts').orderBy('code');
export const saveAccount = (actor, id, b) => db.transaction(async (trx) => {
  if (!id) {
    const [a] = await trx('ledger_accounts').insert(pick(b, ['code', 'name', 'type', 'isCash'])).returning('*');
    await audit(trx, actor, 'ledger_account.created', 'ledger_account', a.id, { after: a });
    return a;
  }
  const before = await lock(trx, 'ledger_accounts', id, 'Account');
  const patch = pick(b, ['name', 'isActive']); // code and type are fixed: past entries depend on them
  if (!Object.keys(patch).length) throw new HttpError(400, 'Only the name and active state can change');
  if (patch.is_active === false && before.system_key) throw new HttpError(409, 'The system posts to this account, so it must stay active');
  const [a] = await trx('ledger_accounts').where({ id }).update(patch).returning('*');
  await audit(trx, actor, 'ledger_account.updated', 'ledger_account', id, { before, after: a });
  return a;
});

export const listCostCentres = () => db('cost_centres').orderBy('code');
export const saveCostCentre = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'cost_centres', id, 'Cost centre');
  const patch = pick(b, ['code', 'name', 'kind', 'isActive']);
  const [c] = id ? await trx('cost_centres').where({ id }).update(patch).returning('*') : await trx('cost_centres').insert(patch).returning('*');
  await audit(trx, actor, `cost_centre.${id ? 'updated' : 'created'}`, 'cost_centre', c.id, { before, after: c });
  return c;
});

export const listPeriods = () => db('financial_periods').orderBy('starts_on', 'desc');
export const createPeriod = (actor, b) => db.transaction(async (trx) => {
  const [p] = await trx('financial_periods').insert(pick(b, ['name', 'startsOn', 'endsOn'])).returning('*').catch((e) => {
    if (e.code === '23P01') throw new HttpError(409, 'This period overlaps another');
    throw e;
  });
  await audit(trx, actor, 'financial_period.created', 'financial_period', p.id, { after: p });
  return p;
});
// A period can close only once it is over, so closing never stops today's receipts.
export const closePeriod = (actor, id) => db.transaction(async (trx) => {
  const p = await lock(trx, 'financial_periods', id, 'Period');
  if (p.status === 'closed') throw new HttpError(409, 'This period is already closed');
  if (p.ends_on >= today()) throw new HttpError(409, 'A period can close after its last day');
  const waiting = await trx('journal_entries').where({ status: 'pending' }).whereBetween('entry_date', [p.starts_on, p.ends_on]).first('entry_number');
  if (waiting) throw new HttpError(409, `Journal ${waiting.entry_number} in this period still waits for approval`);
  const [after] = await trx('financial_periods').where({ id }).update({ status: 'closed', closed_by: actor.id, closed_at: trx.fn.now() }).returning('*');
  await audit(trx, actor, 'financial_period.closed', 'financial_period', id, { before: p, after });
  return after;
});
export const requestReopen = (actor, id, reason) => db.transaction(async (trx) => {
  const p = await find(trx, 'financial_periods', id, 'Period');
  if (p.status !== 'closed') throw new HttpError(409, 'This period is open');
  return requestApproval(trx, actor, { kind: 'period.reopen', entityType: 'financial_period', entityId: id, reason });
});
registerApproval('period.reopen', {
  permission: 'approve.journal',
  apply: async (trx, r, actor) => {
    await trx('financial_periods').where({ id: r.entity_id }).update({ status: 'open', closed_by: null, closed_at: null });
    await audit(trx, actor, 'financial_period.reopened', 'financial_period', r.entity_id);
  },
});

// ---- Manual journals ----

const assertPortalLedger = async (trx) => {
  if ((await getSetting('accounting.source_of_truth', trx)) === 'external') {
    throw new HttpError(409, 'The College keeps its books in an external system. Enter this journal there');
  }
};

export const createJournal = (actor, b) => db.transaction(async (trx) => {
  await assertPortalLedger(trx);
  const ids = b.lines.map((l) => l.accountId);
  const active = await trx('ledger_accounts').whereIn('id', ids).where({ is_active: true }).pluck('id');
  if (ids.some((i) => !active.includes(i))) throw new HttpError(400, 'Every line needs an active account');
  const entry = await post(trx, actor, {
    date: b.date, description: b.description, sourceType: 'manual', status: 'pending',
    lines: b.lines.map((l) => ({ account: l.accountId, debit: l.debit, credit: l.credit, memo: l.memo, ...pick(l, ['campusId', 'departmentId', 'programmeId', 'costCentreId']) })),
  });
  await requestApproval(trx, actor, { kind: 'journal.post', entityType: 'journal_entry', entityId: entry.id, reason: b.description });
  return entry;
});
registerApproval('journal.post', {
  permission: 'approve.journal',
  apply: async (trx, r, actor) => {
    await assertPortalLedger(trx);
    await trx('journal_entries').where({ id: r.entity_id }).update({ status: 'posted', approval_id: r.id, posted_at: trx.fn.now() });
    await audit(trx, actor, 'journal.posted', 'journal_entry', r.entity_id);
  },
  reject: (trx, r) => trx('journal_entries').where({ id: r.entity_id }).update({ status: 'rejected' }),
});

const reversible = async (trx, id) => {
  const e = await find(trx, 'journal_entries', id, 'Journal');
  if (e.source_type !== 'manual') throw new HttpError(409, 'This entry came from another record. Reverse that record instead');
  if (e.status !== 'posted' || e.reverses_id || await trx('journal_entries').where({ reverses_id: id }).first('id')) throw new HttpError(409, 'This journal cannot be reversed');
  return e;
};
export const requestJournalReversal = (actor, id, reason) => db.transaction(async (trx) => {
  await reversible(trx, id);
  return requestApproval(trx, actor, { kind: 'journal.reversal', entityType: 'journal_entry', entityId: id, reason });
});
registerApproval('journal.reversal', {
  permission: 'approve.journal',
  apply: async (trx, r, actor) => {
    const e = await reversible(trx, r.entity_id);
    const lines = await trx('journal_lines').where({ entry_id: e.id });
    const entry = await post(trx, actor, {
      description: `Reverses ${e.entry_number}: ${r.reason}`, sourceType: 'manual', approvalId: r.id, reversesId: e.id,
      lines: lines.map((l) => ({ ...l, account: l.account_id, debit: l.credit, credit: l.debit })),
    });
    await audit(trx, actor, 'journal.reversed', 'journal_entry', e.id, { after: { entry: entry.entry_number } });
  },
});

export const listJournals = async (f) => {
  const q = db('journal_entries as j');
  if (f.status) q.where('j.status', f.status);
  if (f.sourceType) q.where('j.source_type', f.sourceType);
  if (f.from) q.where('j.entry_date', '>=', f.from);
  if (f.to) q.where('j.entry_date', '<=', f.to);
  if (f.accountId) q.whereExists(db('journal_lines as l').whereRaw('l.entry_id = j.id').where('l.account_id', f.accountId).select(db.raw('1')));
  return paginate(q.select('j.*'), f, [{ column: 'j.entry_date', order: 'desc' }, { column: 'j.entry_number', order: 'desc' }]);
};
export const getJournal = async (id) => ({
  ...(await find(db, 'journal_entries', id, 'Journal')),
  lines: await db('journal_lines as l').join('ledger_accounts as a', 'a.id', 'l.account_id').where('l.entry_id', id).select('l.*', 'a.code as account_code', 'a.name as account_name').orderBy('l.debit', 'desc'),
});
