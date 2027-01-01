// Budgets by account, and optionally campus, department and cost centre. Spending is checked when orders and bills are made and approved.
import db from '../config/db.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { pick } from '../utils/rows.js';
import { cents, find, lock, money, sle } from './common.js';

const LINE = ['accountId', 'campusId', 'departmentId', 'costCentreId', 'amount'];

export const saveBudget = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'budgets', id, 'Budget');
  if (before && before.status !== 'draft') throw new HttpError(409, 'Only a draft budget can be changed');
  const row = pick(b, ['name', 'startsOn', 'endsOn']);
  if (id && Object.keys(row).some((k) => row[k] !== before[k])) throw new HttpError(409, 'The name and dates are fixed. Create a new budget for another period');
  const budget = before || (await trx('budgets').insert({ ...row, created_by: actor.id }).returning('*'))[0];
  const ids = [...new Set(b.lines.map((l) => l.accountId))];
  if ((await trx('ledger_accounts').whereIn('id', ids).whereIn('type', ['income', 'expense']).pluck('id')).length !== ids.length) throw new HttpError(400, 'Budget lines need income or expense accounts');
  await trx('budget_lines').where({ budget_id: budget.id }).del();
  await trx('budget_lines').insert(b.lines.map((l) => ({ ...pick(l, LINE), budget_id: budget.id })));
  await audit(trx, actor, 'budget.saved', 'budget', budget.id, { after: { lines: b.lines } });
  return budget;
});
export const submitBudget = (actor, id, reason) => db.transaction(async (trx) => {
  const b = await lock(trx, 'budgets', id, 'Budget');
  if (b.status !== 'draft') throw new HttpError(409, `This budget is already ${b.status}`);
  await trx('budgets').where({ id }).update({ status: 'submitted' });
  return requestApproval(trx, actor, { kind: 'budget.approve', entityType: 'budget', entityId: id, reason, payload: { name: b.name } });
});
registerApproval('budget.approve', {
  permission: 'approve.budget',
  apply: async (trx, r, actor) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('budget_approval'))");
    const b = await find(trx, 'budgets', r.entity_id, 'Budget');
    const clash = await trx('budgets').where({ status: 'approved' }).where('starts_on', '<=', b.ends_on).where('ends_on', '>=', b.starts_on).first('name');
    if (clash) throw new HttpError(409, `${clash.name} already covers these dates. Retire it first`);
    await trx('budgets').where({ id: b.id }).update({ status: 'approved', approval_id: r.id });
    await audit(trx, actor, 'budget.approved', 'budget', b.id);
  },
  reject: (trx, r) => trx('budgets').where({ id: r.entity_id }).update({ status: 'draft' }),
});
export const retireBudget = (actor, id) => db.transaction(async (trx) => {
  const b = await lock(trx, 'budgets', id, 'Budget');
  if (b.status !== 'approved') throw new HttpError(409, `This budget is ${b.status}`);
  await trx('budgets').where({ id }).update({ status: 'retired' });
  await audit(trx, actor, 'budget.retired', 'budget', id);
});
export const listBudgets = () => db('budgets').orderBy('starts_on', 'desc');

// Actual is what the ledger holds. Committed is approved orders not yet billed, plus bills still waiting for approval.
export const budgetReport = async (id, conn = db) => {
  const budget = await find(conn, 'budgets', id, 'Budget');
  const same = (t) => ['campus_id', 'department_id', 'cost_centre_id'].map((d) => `(b.${d} IS NULL OR ${t}.${d} = b.${d})`).join(' AND ');
  const { rows } = await conn.raw(`SELECT b.*, a.code AS account_code, a.name AS account_name, a.type AS account_type, c.name AS campus_name, d.name AS department_name, k.name AS cost_centre_name,
      (SELECT coalesce(sum(CASE WHEN a.type = 'expense' THEN l.debit - l.credit ELSE l.credit - l.debit END), 0) FROM journal_lines l JOIN journal_entries j ON j.id = l.entry_id
        WHERE j.status = 'posted' AND j.entry_date BETWEEN :from AND :to AND l.account_id = b.account_id AND ${same('l')}) AS actual,
      (SELECT coalesce(sum(l.amount * greatest(0, 1 - (SELECT coalesce(sum(p.total), 0) FROM payables p WHERE p.purchase_order_id = o.id AND p.status IN ('approved','awaiting_approval')) / o.total)), 0)
        FROM purchase_order_lines l JOIN purchase_orders o ON o.id = l.parent_id WHERE o.status = 'approved' AND o.ordered_on BETWEEN :from AND :to AND l.account_id = b.account_id AND ${same('l')})
      + (SELECT coalesce(sum(l.amount), 0) FROM payable_lines l JOIN payables p ON p.id = l.parent_id WHERE p.status = 'awaiting_approval' AND p.billed_on BETWEEN :from AND :to AND l.account_id = b.account_id AND ${same('l')}) AS committed
    FROM budget_lines b JOIN ledger_accounts a ON a.id = b.account_id LEFT JOIN campuses c ON c.id = b.campus_id LEFT JOIN departments d ON d.id = b.department_id LEFT JOIN cost_centres k ON k.id = b.cost_centre_id
    WHERE b.budget_id = :id ORDER BY a.code, c.name, d.name`, { id, from: budget.starts_on, to: budget.ends_on });
  return {
    budget, generatedAt: new Date(),
    lines: rows.map((r) => {
      const committed = money(cents(r.committed));
      const left = cents(r.amount) - cents(r.actual) - (r.account_type === 'expense' ? cents(committed) : 0);
      return { ...r, committed, variance: money(left), usedPercent: Math.round(((cents(r.amount) - left) / cents(r.amount)) * 1000) / 10 };
    }),
  };
};
export const explainVariance = (actor, lineId, explanation) => db.transaction(async (trx) => {
  const before = await lock(trx, 'budget_lines', lineId, 'Budget line');
  await trx('budget_lines').where({ id: lineId }).update({ explanation });
  await audit(trx, actor, 'budget.variance_explained', 'budget', before.budget_id, { before: { explanation: before.explanation }, after: { explanation } });
});

// Returns a warning, null when all is well, or refuses, depending on budgets.control.
// A bill against an order replaces that order's commitment, so it is not counted twice.
export const checkBudget = async (trx, lines, date, purchaseOrderId = null) => {
  const mode = await getSetting('budgets.control', trx);
  if (mode === 'off' || purchaseOrderId) return null;
  const budget = await trx('budgets').where({ status: 'approved' }).where('starts_on', '<=', date).where('ends_on', '>=', date).first('id');
  if (!budget) return null;
  const report = await budgetReport(budget.id, trx);
  const problems = report.lines.filter((b) => b.account_type === 'expense').flatMap((b) => {
    const add = lines.filter((l) => l.accountId === b.account_id && (!b.campus_id || l.campusId === b.campus_id) && (!b.department_id || l.departmentId === b.department_id) && (!b.cost_centre_id || l.costCentreId === b.cost_centre_id))
      .reduce((t, l) => t + cents(l.amount), 0);
    return add && add > cents(b.variance) ? [`${b.account_name}: ${sle(money(add))} asked, ${sle(b.variance)} left`] : [];
  });
  if (!problems.length) return null;
  if (mode === 'block') throw new HttpError(409, `This goes over budget. ${problems.join('. ')}`);
  return `Over budget. ${problems.join('. ')}`;
};
