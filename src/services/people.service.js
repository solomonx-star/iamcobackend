// Students and staff in the shape the front end calls AuthUser.
// A student's _id is the student record. A staff member's _id is the user account.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { audit } from './audit.service.js';
import { publicUrl } from './file.service.js';
import { newStudentNumber } from './student.service.js';
import { createUser, issueCode } from './user.service.js';
import { postSalary } from '../finance/payroll.js';

const fullName = (r) => [r.first_name, r.middle_name, r.last_name].filter(Boolean).join(' ');

export const studentQuery = (conn = db) => conn('students as s').join('persons as p', 'p.id', 's.person_id').leftJoin('users as u', 'u.person_id', 'p.id')
  .leftJoin('student_profiles as sp', 'sp.student_id', 's.id')
  .joinRaw(`LEFT JOIN LATERAL (SELECT c.id AS class_id, c.name AS class_name FROM class_members m JOIN class_groups c ON c.id = m.class_id
    WHERE m.student_id = s.id AND m.left_at IS NULL ORDER BY m.joined_at DESC LIMIT 1) cl ON true`)
  .select('sp.*', 's.id', 's.student_number', 's.created_at', 'p.first_name', 'p.middle_name', 'p.last_name', 'p.date_of_birth', 'p.gender', 'p.phone', 'p.address',
    'p.photo_file_id', 'cl.class_id', 'cl.class_name', 'u.status as user_status')
  .select(conn.raw('coalesce(u.email, p.email) as email'));

// Medical notes are left out of lists.
export const studentView = (r, { full = false } = {}) => ({
  _id: r.id,
  id: r.id,
  fullName: fullName(r),
  email: r.email,
  role: 'student',
  approved: true,
  isActive: r.user_status !== 'suspended',
  class: r.class_id ? { _id: r.class_id, name: r.class_name } : null,
  profilePhoto: publicUrl(r.photo_file_id) ?? '',
  studentProfile: {
    registrationNumber: r.student_number, dateOfAdmission: r.date_of_admission, admissionDate: r.date_of_admission, dateOfBirth: r.date_of_birth, gender: r.gender,
    mobileNumber: r.phone, phone: r.phone, address: r.address, bloodGroup: r.blood_group, religion: r.religion, orphanStatus: r.orphan_status,
    previousSchool: r.previous_school, familyType: r.family_type, guardian: r.guardian, ...(full ? { medicalInfo: r.medical_info } : {}),
  },
  createdAt: r.created_at,
});

export const studentBrief = (r) => ({ _id: r.id, fullName: fullName(r), email: r.email, studentProfile: { registrationNumber: r.student_number, gender: r.gender } });

export const ownStudent = async (actor, conn = db) => {
  const s = await studentQuery(conn).where('s.person_id', actor.personId).first();
  if (!s) throw new HttpError(403, 'Only students can do this');
  return s;
};

export const listStudents = async (filters) => {
  const q = studentQuery();
  if (filters.search) {
    const s = like(filters.search);
    q.where((w) => w.whereILike('s.student_number', s).orWhereRaw("p.first_name || ' ' || p.last_name ILIKE ?", [s]));
  }
  const page = await paginate(q, filters, ['p.last_name', 'p.first_name', 's.id']);
  return { ...page, data: page.data.map((r) => studentView(r)) };
};

export const getStudent = async (actor, id) => {
  const r = await studentQuery().where('s.id', id).first();
  if (!r) throw new HttpError(404, 'Student not found');
  return studentView(r, { full: can(actor, 'students.update') });
};

const splitName = (name) => {
  const [firstName, ...rest] = name.trim().split(/\s+/);
  return { firstName, lastName: rest.join(' ') };
};

// Adds a student without an application, as the template's form does. The admissions route remains the normal one.
export const createStudent = (actor, body) => db.transaction(async (trx) => {
  const profile = body.studentProfile ?? {};
  const user = await createUser(trx, { ...splitName(body.fullName), email: body.email, phone: profile.mobileNumber ?? profile.phone, portalRole: 'student' });
  const person = pick(profile, ['dateOfBirth', 'gender', 'address']);
  if (Object.keys(person).length) await trx('persons').where({ id: user.person_id }).update(person);
  const [student] = await trx('students').insert({
    person_id: user.person_id, student_number: profile.registrationNumber || await newStudentNumber(trx, new Date().getFullYear()),
  }).returning('id');
  await trx('student_profiles').insert({
    ...pick({ ...profile, dateOfAdmission: profile.dateOfAdmission ?? profile.admissionDate },
      ['dateOfAdmission', 'bloodGroup', 'religion', 'orphanStatus', 'previousSchool', 'familyType', 'medicalInfo']),
    guardian: profile.guardian ? JSON.stringify(profile.guardian) : null, student_id: student.id,
  });
  if (body.classId) {
    if (!(await trx('class_groups').where({ id: body.classId }).first('id'))) throw new HttpError(404, 'Class not found');
    await trx('class_members').insert({ class_id: body.classId, student_id: student.id });
  }
  await issueCode(trx, user.id, 'reset_password');
  await audit(trx, actor, 'student.added', 'student', student.id, { after: { email: body.email, classId: body.classId } });
  return student.id;
});

// ---- Lecturers ----

const lecturerQuery = (conn = db) => conn('users as u').join('persons as p', 'p.id', 'u.person_id').leftJoin('staff_profiles as sp', 'sp.user_id', 'u.id')
  .where('u.portal_role', 'lecturer')
  .select('sp.*', 'u.id', 'u.email', 'u.status', 'u.created_at', 'p.first_name', 'p.middle_name', 'p.last_name', 'p.date_of_birth', 'p.gender', 'p.phone', 'p.address', 'p.photo_file_id');

const lecturerView = (r) => ({
  _id: r.id,
  id: r.id,
  fullName: fullName(r),
  email: r.email,
  role: 'lecturer',
  approved: r.status !== 'pending',
  isActive: r.status === 'active',
  profilePhoto: publicUrl(r.photo_file_id) ?? '',
  lecturerProfile: {
    employeeId: r.employee_id, department: r.department, position: r.position, dateOfJoining: r.date_of_joining, dateOfBirth: r.date_of_birth,
    gender: r.gender, maritalStatus: r.marital_status, bloodGroup: r.blood_group, phoneNumber: r.phone, address: r.address,
  },
  createdAt: r.created_at,
});

export const listLecturers = async () => (await lecturerQuery().orderBy(['p.last_name', 'p.first_name'])).map(lecturerView);
export const getLecturer = async (id) => {
  const r = await lecturerQuery().where('u.id', id).first();
  if (!r) throw new HttpError(404, 'Lecturer not found');
  return lecturerView(r);
};
export const assertLecturer = async (trx, id) => {
  if (!(await trx('users').where({ id, portal_role: 'lecturer', status: 'active' }).first('id'))) throw new HttpError(404, 'Lecturer not found');
};

const saveLecturer = async (trx, userId, profile) => {
  const person = pick({ ...profile, phone: profile.phoneNumber }, ['dateOfBirth', 'gender', 'phone', 'address']);
  const { person_id } = await trx('users').where({ id: userId }).first('person_id');
  if (Object.keys(person).length) await trx('persons').where({ id: person_id }).update(person);
  const staff = pick(profile, ['employeeId', 'department', 'position', 'dateOfJoining', 'maritalStatus', 'bloodGroup']);
  const insert = trx('staff_profiles').insert({ ...staff, user_id: userId }).onConflict('user_id');
  await (Object.keys(staff).length ? insert.merge(staff) : insert.ignore());
};

export const createLecturer = (actor, body) => db.transaction(async (trx) => {
  const user = await createUser(trx, { ...splitName(body.fullName), email: body.email, portalRole: 'lecturer' });
  await saveLecturer(trx, user.id, body.lecturerProfile ?? {});
  await issueCode(trx, user.id, 'reset_password');
  await audit(trx, actor, 'lecturer.added', 'user', user.id, { after: { email: body.email } });
  return user.id;
});
export const updateLecturer = (actor, id, body) => db.transaction(async (trx) => {
  const before = lecturerView(await lecturerQuery(trx).where('u.id', id).first() ?? (() => { throw new HttpError(404, 'Lecturer not found'); })());
  await saveLecturer(trx, id, body.lecturerProfile ?? body);
  await audit(trx, actor, 'lecturer.updated', 'user', id, { before: before.lecturerProfile, after: body.lecturerProfile ?? body });
});

// ---- Staff attendance ----

export const markStaffAttendance = (actor, { date, records }) => db.transaction(async (trx) => {
  const ids = records.map((r) => r.lecturerId);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'Duplicate employee IDs in records');
  if (ids.includes(actor.id)) throw new HttpError(403, 'Someone else must mark your own attendance');
  const staff = await trx('users').whereIn('id', ids).whereIn('portal_role', ['lecturer', 'admin']).pluck('id');
  if (staff.length !== ids.length) throw new HttpError(404, 'One or more employees not found');
  const marked = await trx('staff_attendance').where({ date }).whereIn('user_id', ids).first('id');
  if (marked) throw new HttpError(409, 'Attendance already marked for one or more employees on this date');
  const rows = await trx('staff_attendance').insert(records.map((r) => ({ user_id: r.lecturerId, date, status: r.status, marked_by: actor.id }))).returning('*');
  await audit(trx, actor, 'staff_attendance.marked', 'staff_attendance', date, { after: { records } });
  return rows;
});

// Staff may see their own record. Anyone else's needs permission.
const assertOwnOr = (actor, userId, permission) => { if (userId !== actor.id) assertCan(actor, permission); };

export const staffAttendance = async (actor, userId, { from, to } = {}) => {
  assertOwnOr(actor, userId, 'staff.manage');
  const q = db('staff_attendance').where({ user_id: userId }).orderBy('date', 'desc');
  if (from) q.where('date', '>=', from);
  if (to) q.where('date', '<=', to);
  return q;
};

// ---- Salaries ----

const salaryQuery = (conn = db) => conn('salaries as x').join('users as u', 'u.id', 'x.user_id').join('persons as p', 'p.id', 'u.person_id')
  .leftJoin('staff_profiles as sp', 'sp.user_id', 'u.id')
  .select('x.*', 'u.email', 'p.first_name', 'p.middle_name', 'p.last_name', 'sp.employee_id', 'sp.department', 'sp.position');
export const salaryView = (r) => ({
  _id: r.id, lecturer: { _id: r.user_id, fullName: fullName(r), email: r.email, lecturerProfile: { employeeId: r.employee_id, department: r.department, position: r.position } },
  role: r.role, salaryMonth: r.salary_month, date: r.date, salary: r.salary, bonus: r.bonus, deduction: r.deduction, totalAmount: r.total_amount,
  remarks: r.remarks, status: r.status, paidDate: r.paid_date, createdAt: r.created_at, updatedAt: r.updated_at,
});

export const addSalary = (actor, b) => db.transaction(async (trx) => {
  const staff = await trx('users').where({ id: b.lecturerId }).whereIn('portal_role', ['lecturer', 'admin']).first('id');
  if (!staff) throw new HttpError(404, 'Employee not found');
  if (await trx('salaries').where({ user_id: b.lecturerId, salary_month: b.salaryMonth }).whereNot('status', 'cancelled').first('id')) {
    throw new HttpError(409, 'Salary already recorded for this month');
  }
  const [row] = await trx('salaries').insert({
    user_id: b.lecturerId, role: b.role, salary_month: b.salaryMonth, date: b.date, salary: b.salary, bonus: b.bonus ?? 0, deduction: b.deduction ?? 0,
    remarks: b.remarks ?? '', prepared_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'salary.prepared', 'salary', row.id, { after: row });
  return row.id;
});

export const getSalary = async (id) => {
  const r = await salaryQuery().where('x.id', id).first();
  if (!r) throw new HttpError(404, 'Salary record not found');
  return salaryView(r);
};
export const listSalaries = async (f) => {
  const q = salaryQuery();
  if (f.salaryMonth) q.where('x.salary_month', f.salaryMonth);
  if (f.status) q.where('x.status', f.status);
  const page = await paginate(q, f, [{ column: 'x.date', order: 'desc' }, 'x.id']);
  return { ...page, data: page.data.map(salaryView) };
};
export const salariesOf = async (actor, userId, f) => {
  if (!can(actor, 'payroll.pay')) assertOwnOr(actor, userId, 'payroll.manage');
  const q = salaryQuery().where('x.user_id', userId).orderBy('x.date', 'desc');
  if (f.salaryMonth) q.where('x.salary_month', f.salaryMonth);
  if (f.status) q.where('x.status', f.status);
  return (await q).map(salaryView);
};
export const salarySummary = async (salaryMonth) => {
  const r = await db('salaries').where({ salary_month: salaryMonth }).whereNot('status', 'cancelled')
    .select(db.raw(`coalesce(sum(salary),0) "totalSalary", coalesce(sum(bonus),0) "totalBonus", coalesce(sum(deduction),0) "totalDeduction",
      coalesce(sum(total_amount),0) "totalAmount", count(*) "totalRecords", count(*) FILTER (WHERE status = 'paid') "paidCount",
      count(*) FILTER (WHERE status = 'pending') "pendingCount"`)).first();
  return { salaryMonth, ...r };
};

const lockSalary = async (trx, id) => {
  const s = await trx('salaries').where({ id }).forUpdate().first();
  if (!s) throw new HttpError(404, 'Salary record not found');
  if (s.status !== 'pending') throw new HttpError(409, `This salary is already ${s.status}`);
  return s;
};
export const updateSalary = (actor, id, body) => db.transaction(async (trx) => {
  const before = await lockSalary(trx, id);
  const patch = pick(body, ['salary', 'bonus', 'deduction', 'remarks']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  // Whoever last changed the figures counts as the preparer, so they cannot also pay it.
  const [after] = await trx('salaries').where({ id }).update({ ...patch, prepared_by: actor.id }).returning('*');
  await audit(trx, actor, 'salary.updated', 'salary', id, { before, after });
});
export const paySalary = (actor, id) => db.transaction(async (trx) => {
  const s = await lockSalary(trx, id);
  if (s.prepared_by === actor.id) throw new HttpError(403, 'Someone else must pay a salary you prepared');
  if (s.user_id === actor.id) throw new HttpError(403, 'You cannot pay your own salary');
  await trx('salaries').where({ id }).update({ status: 'paid', paid_by: actor.id, paid_date: trx.fn.now() });
  await postSalary(trx, actor, s);
  await audit(trx, actor, 'salary.paid', 'salary', id, { after: { amount: s.total_amount } });
});
// The record stays, marked cancelled.
export const cancelSalary = (actor, id) => db.transaction(async (trx) => {
  await lockSalary(trx, id);
  await trx('salaries').where({ id }).update({ status: 'cancelled' });
  await audit(trx, actor, 'salary.cancelled', 'salary', id);
});
