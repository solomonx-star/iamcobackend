// Allowances and deductions on top of the template's salaries. None exist until the College enters and approves its own rules.
import db from '../config/db.js';
import { can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { pick } from '../utils/rows.js';
import { cents, fullNameSql, lock, money, total } from './common.js';
import { post } from './ledger.js';

// Posts what was paid. Deductions are not posted as money owed to anyone until the College says whom they are owed to.
export const postSalary = (trx, actor, s) => (s.total_amount > 0 ? post(trx, actor, {
  description: `Salary for ${s.salary_month}`, sourceType: 'salary', sourceId: s.id,
  lines: [{ account: '#salaries', debit: s.total_amount }, { account: '#undeposited', credit: s.total_amount }],
}) : null);

export const listComponents = () => db('payroll_components').orderBy([{ column: 'kind' }, { column: 'name' }]);
export const createComponent = (actor, b) => db.transaction(async (trx) => {
  const [c] = await trx('payroll_components').insert({ ...pick(b, ['name', 'kind', 'basis', 'value', 'isStatutory', 'effectiveFrom']), created_by: actor.id }).returning('*');
  await requestApproval(trx, actor, { kind: 'payroll.component', entityType: 'payroll_component', entityId: c.id, reason: b.reason, payload: pick(b, ['name', 'kind', 'basis', 'value', 'isStatutory']) });
  return c;
});
registerApproval('payroll.component', {
  permission: 'approve.payroll_component',
  apply: async (trx, r, actor) => {
    await trx('payroll_components').where({ id: r.entity_id }).update({ status: 'approved', approval_id: r.id });
    await audit(trx, actor, 'payroll_component.approved', 'payroll_component', r.entity_id);
  },
  reject: (trx, r) => trx('payroll_components').where({ id: r.entity_id }).update({ status: 'rejected' }),
});
export const retireComponent = (actor, id) => db.transaction(async (trx) => {
  const c = await lock(trx, 'payroll_components', id, 'Component');
  if (c.status !== 'approved') throw new HttpError(409, `This component is ${c.status.replace('_', ' ')}`);
  await trx('payroll_components').where({ id }).update({ status: 'retired' });
  await audit(trx, actor, 'payroll_component.retired', 'payroll_component', id);
});

// Replaces the bonus and deduction on a pending salary with the sum of the chosen approved components.
export const applyComponents = (actor, salaryId, componentIds) => db.transaction(async (trx) => {
  const s = await lock(trx, 'salaries', salaryId, 'Salary record');
  if (s.status !== 'pending') throw new HttpError(409, `This salary is already ${s.status}`);
  const list = await trx('payroll_components').whereIn('id', componentIds).where({ status: 'approved' }).where('effective_from', '<=', s.salary_month);
  if (list.length !== new Set(componentIds).size) throw new HttpError(409, 'Use only approved components that apply to this month');
  const rows = list.map((c) => ({ ...c, amount: c.basis === 'fixed' ? c.value : money(Math.round((cents(s.salary) * c.value) / 100)) }));
  await trx('salary_components').where({ salary_id: salaryId }).del();
  if (rows.length) await trx('salary_components').insert(rows.map((r) => ({ salary_id: salaryId, component_id: r.id, amount: r.amount })));
  const sum = (kind) => total(rows.filter((r) => r.kind === kind));
  const [after] = await trx('salaries').where({ id: salaryId }).update({ bonus: sum('allowance'), deduction: sum('deduction'), prepared_by: actor.id }).returning('*');
  await audit(trx, actor, 'salary.components_set', 'salary', salaryId, { before: s, after: { ...after, components: rows.map((r) => ({ name: r.name, amount: r.amount })) } });
  return after;
});

export const payslip = async (actor, salaryId) => {
  const s = await db('salaries as x').join('users as u', 'u.id', 'x.user_id').join('persons as p', 'p.id', 'u.person_id').leftJoin('staff_profiles as sp', 'sp.user_id', 'u.id').where('x.id', salaryId)
    .select('x.*', 'sp.employee_id', 'sp.position', 'sp.department', db.raw(`${fullNameSql()} as staff_name`)).first();
  if (!s || (s.user_id !== actor.id && !can(actor, 'payroll.manage') && !can(actor, 'payroll.pay'))) throw new HttpError(404, 'Payslip not found');
  if (s.status === 'cancelled' || (s.user_id === actor.id && s.status !== 'paid')) throw new HttpError(409, 'There is no payslip until the salary is paid');
  const components = await db('salary_components as c').join('payroll_components as k', 'k.id', 'c.component_id').where('c.salary_id', salaryId).select('k.name', 'k.kind', 'c.amount').orderBy('k.kind');
  // If someone edited the totals by hand afterwards, show the totals alone rather than lines that do not add up.
  const adds = (kind, n) => cents(total(components.filter((c) => c.kind === kind))) === cents(n);
  return { ...s, components: adds('allowance', s.bonus) && adds('deduction', s.deduction) ? components : [], institution: await db('institution').first() };
};
