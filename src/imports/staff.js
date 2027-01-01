// Staff from the old records. Accounts are made without roles, without a password and without sending any message.
// Pay and contracts are left out on purpose: they are entered in HR, where each needs its own approval.
import { today } from '../finance/common.js';
import HttpError from '../utils/httpError.js';
import { byKey, isDate, registerImport, USED } from './engine.js';

const TYPES = ['full_time', 'part_time', 'adjunct', 'volunteer', 'intern'];
const nameKey = (f, l, d) => `${f}|${l}|${d ?? ''}`.toLowerCase();

registerImport('staff', {
  manage: 'hr.manage', approve: 'approve.import', max: 1000,
  columns: {
    employeeId: { help: 'Employee number in the old records' },
    firstName: { required: true, help: '' },
    middleName: { help: '' },
    lastName: { required: true, help: '' },
    email: { required: true, help: 'Used to sign in, so each person needs their own' },
    phone: { help: '' },
    dateOfBirth: { help: 'YYYY-MM-DD' },
    gender: { help: '' },
    portalRole: { required: true, help: 'lecturer or admin. It chooses the dashboard and gives no rights' },
    position: { help: 'Job title' },
    campusCode: { help: 'Campus code in this system' },
    departmentCode: { help: 'Department code in this system' },
    employmentType: { help: TYPES.join(', ') },
    dateOfJoining: { help: 'YYYY-MM-DD' },
    leftOn: { help: 'Last day, YYYY-MM-DD, for someone who has left. Their account stays closed' },
    sourceReference: { help: 'Where the person is in the old records' },
  },
  context: async (conn) => {
    const people = await conn('persons').whereNull('merged_into').select('first_name', 'last_name', 'date_of_birth', 'email');
    return {
      campuses: byKey(await conn('campuses'), (c) => c.code), departments: byKey(await conn('departments'), (d) => d.code),
      emails: new Set([...people.map((p) => p.email), ...await conn('users').pluck('email')].filter(Boolean).map((e) => e.toLowerCase())),
      names: new Set(people.map((p) => nameKey(p.first_name, p.last_name, p.date_of_birth))),
      numbers: new Set((await conn('staff_profiles').whereNotNull('employee_id').pluck('employee_id')).map((n) => n.toLowerCase())),
    };
  },
  check: (ctx, r, { errors, warnings, once }) => {
    if (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) errors.push('email is not valid');
    if (r.email) once(['email', r.email]);
    if (r.employeeId) once(['employeeId', r.employeeId]);
    if (ctx.emails.has(r.email.toLowerCase())) errors.push('someone with this email is already in the system');
    if (ctx.numbers.has(r.employeeId.toLowerCase())) errors.push(`employee number ${r.employeeId} is already in use`);
    if (ctx.names.has(nameKey(r.firstName, r.lastName, r.dateOfBirth))) warnings.push('a person with this name and date of birth already exists');
    for (const c of ['dateOfBirth', 'dateOfJoining', 'leftOn']) if (r[c] && !isDate(r[c])) errors.push(`${c} must be a real date written YYYY-MM-DD`);
    if (r.leftOn > today()) errors.push('leftOn cannot be in the future');
    if (r.leftOn && r.dateOfJoining && r.leftOn < r.dateOfJoining) errors.push('leftOn is before dateOfJoining');
    const portal = r.portalRole.toLowerCase();
    if (r.portalRole && !['lecturer', 'admin'].includes(portal)) errors.push('portalRole must be lecturer or admin');
    const type = r.employmentType.toLowerCase().replace(/[\s-]/g, '_');
    if (r.employmentType && !TYPES.includes(type)) errors.push(`employmentType must be one of ${TYPES.join(', ')}`);
    const campus = ctx.campuses.get(r.campusCode.toLowerCase());
    if (r.campusCode && !campus) errors.push(`campus ${r.campusCode} does not exist`);
    const department = ctx.departments.get(r.departmentCode.toLowerCase());
    if (r.departmentCode && !department) errors.push(`department ${r.departmentCode} does not exist`);
    return {
      person: { first_name: r.firstName, middle_name: r.middleName || null, last_name: r.lastName, email: r.email, phone: r.phone || null, date_of_birth: r.dateOfBirth || null, gender: r.gender || null },
      // '!' is not a hash, so no password can match it. The person sets one with "forgot password".
      user: { email: r.email, password_hash: '!', must_change_password: true, portal_role: portal, status: r.leftOn ? 'suspended' : 'active' },
      profile: {
        employee_id: r.employeeId || null, position: r.position || null, campus_id: campus?.id ?? null, department_id: department?.id ?? null, employment_type: type || null, date_of_joining: r.dateOfJoining || null,
        employment_status: r.leftOn ? 'left' : 'active', left_on: r.leftOn || null,
      },
    };
  },
  totals: (items) => {
    const count = (fn) => items.filter((i) => fn(i.resolved)).length;
    return { rows: items.length, lecturers: count((x) => x.user.portal_role === 'lecturer'), otherStaff: count((x) => x.user.portal_role === 'admin'), left: count((x) => x.profile.left_on) };
  },
  load: async (trx, actor, batch, items) => {
    const ids = [];
    for (const { resolved: x } of items) {
      const [person] = await trx('persons').insert(x.person).returning('id');
      const [user] = await trx('users').insert({ ...x.user, person_id: person.id }).returning('id');
      await trx('staff_profiles').where({ user_id: user.id }).update(x.profile);
      ids.push(user.id);
    }
    return ids;
  },
  // Anything that points at one of these people makes the database refuse, and the import stays.
  undo: async (trx, actor, batch) => {
    const ids = await trx('import_rows').where({ batch_id: batch.id, outcome: 'imported' }).pluck('entity_id');
    const users = await trx('users').whereIn('id', ids);
    if (users.some((u) => u.last_login_at || u.password_hash !== '!')) throw new HttpError(409, USED);
    await trx('staff_profiles').whereIn('user_id', ids).del();
    await trx('users').whereIn('id', ids).del();
    await trx('persons').whereIn('id', users.map((u) => u.person_id)).del();
  },
});
