// Helpers shared by the finance module. Amounts are added in cents, so that 0.1 + 0.2 is 0.3.
import db from '../config/db.js';
import { can, scopeQuery } from '../services/access.service.js';
import HttpError from '../utils/httpError.js';
import { out } from '../utils/rows.js';

export const cents = (n) => Math.round(Number(n) * 100);
export const money = (c) => c / 100;
export const total = (rows, pickAmount = (r) => r.amount) => money(rows.reduce((t, r) => t + cents(pickAmount(r)), 0));
export const sle = (n) => `SLE ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Freetown keeps UTC all year, so the UTC date is the local date.
export const today = () => new Date().toISOString().slice(0, 10);
export const addDays = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
export const thisYear = () => new Date().getUTCFullYear();

// Rows to camelCase, however deep.
export const view = (v) => {
  if (Array.isArray(v)) return v.map(view);
  if (v === null || typeof v !== 'object' || v instanceof Date) return v;
  return out(Object.fromEntries(Object.entries(v).map(([k, x]) => [k, view(x)])));
};

export const find = async (conn, table, id, name) => {
  const row = await conn(table).where({ id }).first();
  if (!row) throw new HttpError(404, `${name} not found`);
  return row;
};
export const lock = async (trx, table, id, name) => {
  const row = await trx(table).where({ id }).forUpdate().first();
  if (!row) throw new HttpError(404, `${name} not found`);
  return row;
};

export const fullNameSql = (alias = 'p') => `${alias}.first_name || ' ' || ${alias}.last_name`;

// ---- Which students a member of staff may work with ----

const SCOPE = { campusId: 'e.campus_id', departmentId: 'pr.department_id', programmeId: 'e.programme_id', cohortId: 'e.cohort_id' };
const enrolments = (conn) => conn('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id');

export const latestEnrolment = (conn, studentId) => enrolments(conn).where('e.student_id', studentId)
  .orderByRaw("(e.status IN ('admitted','active')) DESC, e.started_on DESC, e.created_at DESC").select('e.*', 'pr.department_id').first();
export const scopeOf = (e) => (e ? { campusId: e.campus_id, departmentId: e.department_id, programmeId: e.programme_id, cohortId: e.cohort_id } : {});

// Keeps a list to the students the actor's role covers. `column` is the student id in the query.
export const limitToStudents = (q, actor, permission, column, conn = db) => (can(actor, permission) ? q
  : q.whereExists(scopeQuery(enrolments(conn).whereRaw('e.student_id = ??', [column]).select(conn.raw('1')), actor, permission, SCOPE)));

export const assertStudent = async (conn, actor, permission, studentId) => {
  const ok = await limitToStudents(conn('students as s').where('s.id', studentId), actor, permission, 's.id', conn).first('s.id', 's.person_id', 's.student_number');
  if (!ok) throw new HttpError(404, 'Student not found');
  return ok;
};
export const isOwnStudent = (conn, actor, studentId) => conn('students').where({ id: studentId, person_id: actor.personId }).first('id');

// Every change to a student's account takes this lock first, so balances cannot be spent twice.
export const lockStudent = async (trx, studentId) => {
  const s = await trx('students').where({ id: studentId }).forUpdate().first();
  if (!s) throw new HttpError(404, 'Student not found');
  return s;
};
