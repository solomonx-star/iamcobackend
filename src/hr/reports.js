// Attendance with leave, what is about to expire, and the figures payroll needs.
import db from '../config/db.js';
import { addDays, fullNameSql, today } from '../finance/common.js';
import { scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { expiring } from '../services/reminder.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { workingDays } from './leave.js';
import { STAFF_SCOPE, staffQuery } from './staff.js';

const later = (a, b) => (a > b ? a : b);
const earlier = (a, b) => (a < b ? a : b);

// Leave is stored per request. This counts the working days of each that fall inside the period.
const leaveDays = async (requests, from, to, campusOf) => {
  const weekdays = await getSetting('leave.working_days');
  const closed = await db('closure_days').where('starts_on', '<=', to).where('ends_on', '>=', from);
  return requests.map((l) => ({ ...l, inPeriod: l.half_day ? 0.5 : workingDays(later(l.starts_on, from), earlier(l.ends_on, to), weekdays, closed.filter((c) => !c.campus_id || c.campus_id === campusOf(l.user_id))) }));
};
const approvedLeave = (ids, from, to) => db('leave_requests as l').join('leave_types as t', 't.id', 'l.leave_type_id').where('l.status', 'approved').whereIn('l.user_id', ids).where('l.starts_on', '<=', to).where('l.ends_on', '>=', from).select('l.*', 't.is_paid');
const sum = (rows, id, keep = () => true) => rows.filter((l) => l.user_id === id && keep(l)).reduce((t, l) => t + l.inPeriod, 0);
const marks = (ids, from, to) => db('staff_attendance').whereIn('user_id', ids).whereBetween('date', [from, to]).groupBy('user_id')
  .select('user_id', db.raw("count(*) FILTER (WHERE status = 'present') AS present, count(*) FILTER (WHERE status = 'absent') AS absent, count(*) FILTER (WHERE status = 'leave') AS leave"));

export const attendanceReport = async (actor, { from = addDays(today(), -30), to = today(), campusId, departmentId }) => {
  const people = await scopeQuery(staffQuery(), actor, 'hr.read', STAFF_SCOPE).whereNot('sp.employment_status', 'left')
    .modify((q) => { if (campusId) q.where('sp.campus_id', campusId); if (departmentId) q.where('sp.department_id', departmentId); }).orderBy('p.last_name').select('u.id', 'sp.campus_id', db.raw(`${fullNameSql()} as full_name`));
  const ids = people.map((p) => p.id);
  const campus = Object.fromEntries(people.map((p) => [p.id, p.campus_id]));
  const taken = await leaveDays(await approvedLeave(ids, from, to), from, to, (id) => campus[id]);
  const marked = await marks(ids, from, to);
  return { from, to, staff: people.map((p) => { const m = marked.find((x) => x.user_id === p.id) ?? {}; return { id: p.id, full_name: p.full_name, present: m.present ?? 0, absent: m.absent ?? 0, marked_leave: m.leave ?? 0, approved_leave_days: sum(taken, p.id) }; }) };
};

export const expiringStaffItems = async (actor, { days = 60 }) => {
  const rows = await expiring(db, ['staff_document', 'staff_contract'], Number(days));
  const mine = new Set(await scopeQuery(staffQuery(), actor, 'hr.read', STAFF_SCOPE).pluck('u.id'));
  return rows.filter((r) => mine.has(r.user_id)).map(({ person_id, ...r }) => r);
};

// Inputs only. Salaries are still prepared and paid through /salary, and no deduction is worked out here.
export const payrollInputs = async (actor, { month }) => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) throw new HttpError(400, 'month must be YYYY-MM');
  const from = `${month}-01`;
  const to = addDays(addDays(from, 31).slice(0, 8).concat('01'), -1);
  const contracts = await scopeQuery(staffQuery(), actor, 'payroll.manage', STAFF_SCOPE).join('staff_contracts as k', 'k.user_id', 'u.id').whereIn('k.status', ['approved', 'ended'])
    .where('k.starts_on', '<=', to).whereRaw('coalesce(k.ended_on, k.ends_on, ?::date) >= ?::date', [to, from]).orderBy(['p.last_name', 'p.first_name', 'k.starts_on'])
    .select('u.id as user_id', 'u.email', 'sp.employee_id', 'sp.campus_id', 'c.name as campus', 'k.contract_number', 'k.kind', 'k.position', 'k.pay_basis', 'k.pay_amount', 'k.weekly_hours', 'k.starts_on', 'k.accepted_at',
      db.raw(`${fullNameSql()} as full_name, coalesce(d.name, sp.department) as department, coalesce(k.ended_on, k.ends_on) as ends_on`));
  const ids = [...new Set(contracts.map((c) => c.user_id))];
  const campus = Object.fromEntries(contracts.map((c) => [c.user_id, c.campus_id]));
  const taken = await leaveDays(await approvedLeave(ids, from, to), from, to, (id) => campus[id]);
  const marked = await marks(ids, from, to);
  const taught = await db('class_sessions').whereIn('lecturer_id', ids).where({ status: 'held' }).whereBetween('starts_at', [`${from}T00:00:00Z`, `${to}T23:59:59Z`]).groupBy('lecturer_id').select('lecturer_id', db.raw('sum(taught_minutes) / 60.0 AS hours'));
  const salaries = await db('salaries').whereIn('user_id', ids).where({ salary_month: month }).whereNot('status', 'cancelled');
  await audit(db, actor, 'payroll_inputs.read', 'payroll', month);
  return {
    month,
    staff: contracts.map(({ campus_id, accepted_at, ...c }) => {
      const hours = Math.round(Number(taught.find((t) => t.lecturer_id === c.user_id)?.hours ?? 0) * 100) / 100;
      return {
        ...c, contract_accepted: Boolean(accepted_at), part_month: c.starts_on > from || Boolean(c.ends_on && c.ends_on < to), taught_hours: hours, hourly_pay: c.pay_basis === 'hourly' ? Math.round(hours * c.pay_amount * 100) / 100 : null,
        unpaid_leave_days: sum(taken, c.user_id, (l) => !l.is_paid), paid_leave_days: sum(taken, c.user_id, (l) => l.is_paid), absent_days: marked.find((m) => m.user_id === c.user_id)?.absent ?? 0,
        salary_status: salaries.find((s) => s.user_id === c.user_id)?.status ?? 'not_prepared',
      };
    }),
  };
};
export const payrollCsv = async (actor, q) => {
  const { staff } = await payrollInputs(actor, q);
  await audit(db, actor, 'payroll_inputs.exported', 'payroll', q.month);
  return { columns: ['employee_id', 'full_name', 'email', 'campus', 'department', 'contract_number', 'kind', 'position', 'pay_basis', 'pay_amount', 'weekly_hours', 'starts_on', 'ends_on', 'part_month', 'taught_hours', 'hourly_pay', 'paid_leave_days', 'unpaid_leave_days', 'absent_days', 'salary_status'], rows: staff };
};
