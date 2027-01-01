// Staff files: who works here, in what post, with which qualifications and documents.
// The audit trail records which fields of a staff file changed, never the values, because auditors and system staff can read it.
import db from '../config/db.js';
import { find, fullNameSql, lock, today } from '../finance/common.js';
import { assertCan, can, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { publicUrl, saveFile } from '../services/file.service.js';
import { registerPersonalData } from '../services/privacy.service.js';
import { registerExpiry } from '../services/reminder.service.js';
import { createUser, endSessions, issueCode } from '../services/user.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';

export const STAFF_SCOPE = { campusId: 'sp.campus_id', departmentId: 'sp.department_id' };
export const scopeOfStaff = (s) => ({ campusId: s.campus_id, departmentId: s.department_id });

export const staffQuery = (conn = db) => conn('staff_profiles as sp').join('users as u', 'u.id', 'sp.user_id').join('persons as p', 'p.id', 'u.person_id')
  .leftJoin('campuses as c', 'c.id', 'sp.campus_id').leftJoin('departments as d', 'd.id', 'sp.department_id');
const BRIEF = ['u.id', 'u.email', 'u.portal_role', 'u.status as account_status', 'sp.employee_id', 'sp.position', 'sp.campus_id', 'sp.department_id', 'c.name as campus_name',
  'sp.employment_type', 'sp.employment_status', 'sp.date_of_joining', 'sp.left_on', 'sp.line_manager_id'];
const brief = (conn = db) => [...BRIEF, conn.raw(`${fullNameSql()} as full_name, coalesce(d.name, sp.department) as department_name`)];

export const loadStaff = async (conn, userId) => {
  const s = await staffQuery(conn).where('u.id', userId).first(...brief(conn), 'u.person_id', 'sp.biography');
  if (!s) throw new HttpError(404, 'Staff member not found');
  return s;
};
// Loads someone's file for a permission. Another campus looks the same as not existing.
export const enter = async (conn, actor, permission, userId) => {
  const s = await loadStaff(conn, userId);
  if (!can(actor, permission, scopeOfStaff(s))) throw new HttpError(404, 'Staff member not found');
  return s;
};
// Nobody in HR keeps their own file.
export const enterToChange = async (conn, actor, userId, permission = 'hr.manage') => {
  if (userId === actor.id) throw new HttpError(403, 'Someone else must change your own staff record');
  return enter(conn, actor, permission, userId);
};

export const listStaff = (actor, f) => {
  const q = scopeQuery(staffQuery(), actor, 'hr.read', STAFF_SCOPE).select(brief());
  for (const [k, col] of Object.entries({ campusId: 'sp.campus_id', departmentId: 'sp.department_id', employmentType: 'sp.employment_type' })) if (f[k]) q.where(col, f[k]);
  q.whereIn('sp.employment_status', f.status ? [f.status] : ['active', 'leaving']);
  if (f.search) q.where((w) => w.whereRaw(`${fullNameSql()} ILIKE ?`, [like(f.search)]).orWhereILike('u.email', like(f.search)).orWhereILike('sp.employee_id', like(f.search)));
  return paginate(q, f, ['p.last_name', 'p.first_name', 'u.id']);
};

const fileOf = async (conn, s, { contacts = true } = {}) => ({
  ...s,
  person: await conn('persons').where({ id: s.person_id }).first('first_name', 'middle_name', 'last_name', 'date_of_birth', 'gender', 'nationality', 'national_id', 'phone', 'address'),
  emergency_contacts: contacts ? await conn('emergency_contacts').where({ person_id: s.person_id }).select('id', 'name', 'relationship', 'phone', 'address') : undefined,
  line_manager: s.line_manager_id ? await staffQuery(conn).where('u.id', s.line_manager_id).first('u.id', conn.raw(`${fullNameSql()} as full_name`)) : null,
  background: await conn('staff_background').where({ user_id: s.id }).orderBy(['kind', { column: 'ended_on', order: 'desc' }]),
  documents: await documentsOf(conn, s.id),
  moves: await conn('staff_moves').where({ user_id: s.id }).orderBy('created_at', 'desc').select('id', 'before', 'after', 'reason', 'roles_revoked', 'created_at'),
});
const documentsOf = (conn, userId) => conn('staff_documents').where({ user_id: userId }).whereNull('withdrawn_at').orderBy('created_at').select('id', 'kind', 'title', 'issued_on', 'expires_on', 'created_at');

export const getStaff = async (actor, userId) => {
  const s = await enter(db, actor, 'hr.read', userId);
  await audit(db, actor, 'staff_file.opened', 'user', userId);
  return {
    ...await fileOf(db, s),
    roles: await db('user_roles').where({ user_id: userId }).whereNull('revoked_at').select('id', 'role_code', 'campus_id', 'department_id', 'programme_id', 'cohort_id', 'expires_at'),
  };
};
export const myFile = async (actor) => {
  if (!['super_admin', 'admin', 'lecturer'].includes(actor.role)) throw new HttpError(403, 'Only staff have a staff file');
  return fileOf(db, await loadStaff(db, actor.id));
};

const assertPlace = (actor, permission, b, now = {}) => assertCan(actor, permission, { campusId: b.campusId ?? now.campus_id, departmentId: b.departmentId ?? now.department_id });
const assertManager = async (trx, id, userId) => {
  if (!id) return;
  if (id === userId) throw new HttpError(400, 'Nobody can be their own line manager');
  if (!(await trx('staff_profiles').where({ user_id: id }).whereNot('employment_status', 'left').first('user_id'))) throw new HttpError(404, 'Line manager not found');
};
const PROFILE = ['employeeId', 'position', 'campusId', 'departmentId', 'employmentType', 'dateOfJoining', 'lineManagerId'];

// The account starts with no rights. Roles are asked for and approved separately.
export const addStaff = (actor, b) => db.transaction(async (trx) => {
  assertPlace(actor, 'hr.manage', b);
  await assertManager(trx, b.lineManagerId);
  const user = await createUser(trx, pick2(b, ['firstName', 'middleName', 'lastName', 'email', 'phone', 'portalRole']));
  await trx('staff_profiles').where({ user_id: user.id }).update({ date_of_joining: today(), ...pick(b, PROFILE) });
  await issueCode(trx, user.id, 'reset_password');
  await audit(trx, actor, 'staff.added', 'user', user.id, { after: { email: b.email, portalRole: b.portalRole } });
  return loadStaff(trx, user.id);
});
const pick2 = (b, keys) => Object.fromEntries(keys.map((k) => [k, b[k]]));

// Post, campus and department change through moveStaff once set, because access must be looked at then.
export const updateStaff = (actor, userId, b) => db.transaction(async (trx) => {
  const s = await enterToChange(trx, actor, userId);
  const row = pick(b, PROFILE);
  for (const k of ['position', 'campus_id', 'department_id']) {
    if (row[k] !== undefined && s[k] && row[k] !== s[k]) throw new HttpError(409, 'Use the move endpoint to change a post, campus or department, so that access is reviewed');
  }
  assertPlace(actor, 'hr.manage', b, s);
  await assertManager(trx, row.line_manager_id, userId);
  const person = pick(b.person ?? {}, ['dateOfBirth', 'gender', 'nationality', 'nationalId', 'phone', 'address']);
  if (!Object.keys(row).length && !Object.keys(person).length) throw new HttpError(400, 'Nothing to update');
  if (Object.keys(row).length) await trx('staff_profiles').where({ user_id: userId }).update(row);
  if (Object.keys(person).length) await trx('persons').where({ id: s.person_id }).update(person);
  await audit(trx, actor, 'staff_file.updated', 'user', userId, { after: { fields: [...Object.keys(row), ...Object.keys(person)] } });
  return loadStaff(trx, userId);
});

// Every role not listed in keepRoleGrantIds ends at once, and the person must sign in again.
export const moveStaff = (actor, userId, b) => db.transaction(async (trx) => {
  const s = await enterToChange(trx, actor, userId);
  assertCan(actor, 'hr.revoke_access', scopeOfStaff(s));
  assertPlace(actor, 'hr.manage', b, s);
  const after = pick(b, ['position', 'campusId', 'departmentId', 'lineManagerId']);
  await assertManager(trx, after.line_manager_id, userId);
  const grants = await trx('user_roles').where({ user_id: userId }).whereNull('revoked_at').forUpdate();
  const unknown = b.keepRoleGrantIds.filter((id) => !grants.some((g) => g.id === id));
  if (unknown.length) throw new HttpError(400, 'keepRoleGrantIds holds a role this person does not have');
  const ending = grants.filter((g) => !b.keepRoleGrantIds.includes(g.id));
  await revokeGrants(trx, actor, userId, ending);
  await trx('staff_profiles').where({ user_id: userId }).update(after);
  const before = Object.fromEntries(Object.keys(after).map((k) => [k, s[k]]));
  const [move] = await trx('staff_moves').insert({ user_id: userId, before: JSON.stringify(before), after: JSON.stringify(after), reason: b.reason, roles_revoked: ending.map((g) => g.role_code), moved_by: actor.id }).returning('*');
  await audit(trx, actor, 'staff.moved', 'user', userId, { after: { fields: Object.keys(after), rolesRevoked: move.roles_revoked } });
  return move;
});
export const revokeGrants = async (trx, actor, userId, grants) => {
  if (grants.some((g) => g.role_code === 'super_admin')) await assertAnotherOwner(trx, userId);
  if (grants.length) await trx('user_roles').whereIn('id', grants.map((g) => g.id)).update({ revoked_at: trx.fn.now(), revoked_by: actor.id });
  await endSessions(trx, userId);
};
const assertAnotherOwner = async (trx, userId) => {
  await trx.raw("SELECT pg_advisory_xact_lock(hashtext('system_owners'))");
  const other = await trx('user_roles as r').join('users as u', 'u.id', 'r.user_id').where({ 'r.role_code': 'super_admin', 'u.status': 'active' }).whereNot('u.id', userId).whereNull('r.revoked_at')
    .where((q) => q.whereNull('r.expires_at').orWhere('r.expires_at', '>', trx.fn.now())).first('r.id');
  if (!other) throw new HttpError(409, 'This is the last System Owner. Appoint another first');
};

// ---- What people keep up to date themselves ----

export const saveEmergencyContacts = (actor, userId, contacts) => db.transaction(async (trx) => {
  const s = userId === actor.id ? await loadStaff(trx, userId) : await enter(trx, actor, 'hr.manage', userId);
  await trx('emergency_contacts').where({ person_id: s.person_id }).del();
  if (contacts.length) await trx('emergency_contacts').insert(contacts.map((c) => ({ ...pick(c, ['name', 'relationship', 'phone', 'address']), person_id: s.person_id })));
  await audit(trx, actor, 'staff_file.updated', 'user', userId, { after: { fields: ['emergency_contacts'] } });
});

const ownOrManaged = (trx, actor, userId) => (userId === actor.id ? loadStaff(trx, userId) : enter(trx, actor, 'hr.manage', userId));
export const addBackground = (actor, userId, b) => db.transaction(async (trx) => {
  await ownOrManaged(trx, actor, userId);
  if (b.documentId && !(await trx('staff_documents').where({ id: b.documentId, user_id: userId }).whereNull('withdrawn_at').first('id'))) throw new HttpError(404, 'Document not found');
  const [row] = await trx('staff_background').insert({ ...pick(b, ['kind', 'title', 'organisation', 'detail', 'startedOn', 'endedOn', 'hours', 'documentId']), user_id: userId, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'staff_background.added', 'user', userId, { after: { kind: row.kind, title: row.title } });
  return row;
});
export const verifyBackground = (actor, id) => db.transaction(async (trx) => {
  const r = await lock(trx, 'staff_background', id, 'Entry');
  await enterToChange(trx, actor, r.user_id);
  if (r.verified_at) throw new HttpError(409, 'This entry is already verified');
  const [row] = await trx('staff_background').where({ id }).update({ verified_by: actor.id, verified_at: trx.fn.now() }).returning('*');
  await audit(trx, actor, 'staff_background.verified', 'user', r.user_id, { after: { title: r.title } });
  return row;
});
export const removeBackground = (actor, id) => db.transaction(async (trx) => {
  const r = await lock(trx, 'staff_background', id, 'Entry');
  const own = r.user_id === actor.id;
  await ownOrManaged(trx, actor, r.user_id);
  if (own && r.verified_at) throw new HttpError(409, 'HR has verified this entry. Ask HR to remove it');
  await trx('staff_background').where({ id }).del();
  await audit(trx, actor, 'staff_background.removed', 'user', r.user_id, { before: { kind: r.kind, title: r.title } });
});

// ---- Documents ----

const OWN_KINDS = ['identity', 'credential', 'licence', 'work_permit', 'medical'];
export const addDocument = (actor, userId, b, file) => db.transaction(async (trx) => {
  await ownOrManaged(trx, actor, userId);
  if (userId === actor.id && !OWN_KINDS.includes(b.kind)) throw new HttpError(403, `You can add: ${OWN_KINDS.join(', ').replaceAll('_', ' ')}. HR adds the rest`);
  const { id: fileId } = await saveFile(trx, file, actor.id);
  const [row] = await trx('staff_documents').insert({ ...pick(b, ['kind', 'title', 'issuedOn', 'expiresOn']), user_id: userId, file_id: fileId, uploaded_by: actor.id }).returning('*');
  await audit(trx, actor, 'staff_document.added', 'user', userId, { after: { documentId: row.id } });
  const { file_id, ...seen } = row;
  return seen;
});
export const documentFile = async (actor, id) => {
  const d = await find(db, 'staff_documents', id, 'Document');
  if (d.user_id !== actor.id) await enter(db, actor, 'hr.documents', d.user_id);
  await audit(db, actor, 'staff_document.opened', 'user', d.user_id, { after: { documentId: id } });
  return d.file_id;
};
export const withdrawDocument = (actor, id) => db.transaction(async (trx) => {
  const d = await lock(trx, 'staff_documents', id, 'Document');
  await enterToChange(trx, actor, d.user_id);
  if (d.withdrawn_at) throw new HttpError(409, 'This document is already withdrawn');
  await trx('staff_documents').where({ id }).update({ withdrawn_at: trx.fn.now(), withdrawn_by: actor.id });
  await audit(trx, actor, 'staff_document.withdrawn', 'user', d.user_id, { after: { documentId: id } });
});
registerExpiry('staff_document', {
  permission: 'hr.manage', personMessage: 'document on file with HR',
  rows: (conn, until) => staffQuery(conn).join('staff_documents as x', 'x.user_id', 'u.id').whereNull('x.withdrawn_at').whereNot('sp.employment_status', 'left').where('x.expires_on', '<=', until)
    .select('x.id', 'x.expires_on', 'sp.campus_id', 'sp.department_id', 'u.person_id', 'u.id as user_id', conn.raw(`'A staff document of ' || ${fullNameSql()} as title`)),
});

// ---- Biographies ----

export const proposeBiography = (actor, userId, biography) => db.transaction(async (trx) => {
  const s = await ownOrManaged(trx, actor, userId);
  return requestApproval(trx, actor, { kind: 'staff.biography', entityType: 'user', entityId: userId, payload: { biography }, reason: `Biography of ${s.full_name}`, scope: scopeOfStaff(s) });
});
registerApproval('staff.biography', {
  permission: 'approve.biography',
  apply: async (trx, r, actor) => {
    if (r.entity_id === actor.id) throw new HttpError(403, 'Someone else must approve your biography');
    await trx('staff_profiles').where({ user_id: r.entity_id }).update({ biography: r.payload.biography, biography_approval_id: r.id });
    await audit(trx, actor, 'staff.biography_approved', 'user', r.entity_id);
  },
});
export const removeBiography = (actor, userId) => db.transaction(async (trx) => {
  await ownOrManaged(trx, actor, userId);
  await trx('staff_profiles').where({ user_id: userId }).update({ biography: null, biography_approval_id: null });
  await audit(trx, actor, 'staff.biography_removed', 'user', userId);
});
// Public. Only approved text about people who still work here.
export const publicStaff = async () => (await staffQuery().whereNotNull('sp.biography').where({ 'sp.employment_status': 'active', 'u.status': 'active' }).orderBy(['p.last_name', 'p.first_name'])
  .select('sp.position', 'sp.biography', 'p.photo_file_id', db.raw(`${fullNameSql()} as full_name, coalesce(d.name, sp.department) as department_name`)))
  .map(({ photo_file_id: photo, ...r }) => ({ ...r, photo: publicUrl(photo) ?? null }));

registerPersonalData('employment', (c, s) => s.userId && c('staff_profiles').where({ user_id: s.userId }).select('employee_id', 'position', 'employment_type', 'employment_status', 'date_of_joining', 'left_on', 'biography'));
registerPersonalData('employmentBackground', (c, s) => s.userId && c('staff_background').where({ user_id: s.userId }).select('kind', 'title', 'organisation', 'detail', 'started_on', 'ended_on', 'verified_at'));
registerPersonalData('employmentDocuments', (c, s) => s.userId && documentsOf(c, s.userId));
registerPersonalData('employmentContracts', (c, s) => s.userId && c('staff_contracts').where({ user_id: s.userId }).select('contract_number', 'kind', 'position', 'starts_on', 'ends_on', 'pay_basis', 'pay_amount', 'status'));
registerPersonalData('leave', (c, s) => s.userId && c('leave_requests as l').join('leave_types as t', 't.id', 'l.leave_type_id').where('l.user_id', s.userId).select('t.name as type', 'l.starts_on', 'l.ends_on', 'l.days', 'l.reason', 'l.status'));
registerPersonalData('performanceReviews', (c, s) => s.userId && c('performance_reviews').where({ user_id: s.userId }).whereIn('status', ['shared', 'acknowledged']).select('title', 'period_from', 'period_to', 'ratings', 'strengths', 'improvements', 'goals', 'self_assessment', 'staff_response'));
