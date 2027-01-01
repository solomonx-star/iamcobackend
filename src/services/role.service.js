import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { audit } from './audit.service.js';
import { assertCan } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { endSessions } from './user.service.js';

const scopeIn = (b) => ({ campusId: b.campusId, departmentId: b.departmentId, programmeId: b.programmeId, cohortId: b.cohortId });

export const requestRole = (actor, userId, body) => db.transaction(async (trx) => {
  const scope = scopeIn(body);
  assertCan(actor, 'roles.request', scope);
  const user = await trx('users').where({ id: userId }).first();
  if (!user) throw new HttpError(404, 'User not found');
  if (['applicant', 'student', 'parent'].includes(user.portal_role)) throw new HttpError(409, 'Staff roles need a staff account');
  if (!(await trx('roles').where({ code: body.role }).first())) throw new HttpError(400, 'Unknown role');
  return requestApproval(trx, actor, {
    kind: 'role.grant', entityType: 'user', entityId: userId, reason: body.reason, scope,
    payload: { role: body.role, expiresAt: body.expiresAt ?? null },
  });
});

registerApproval('role.grant', {
  permission: 'approve.role_grant',
  apply: async (trx, r, actor) => {
    if (r.entity_id === actor.id) throw new HttpError(403, 'Someone else must approve a role for you');
    await trx('user_roles').insert({
      user_id: r.entity_id, role_code: r.payload.role, expires_at: r.payload.expiresAt, approval_id: r.id,
      campus_id: r.campus_id, department_id: r.department_id, programme_id: r.programme_id, cohort_id: r.cohort_id,
    });
    await audit(trx, actor, 'role.granted', 'user', r.entity_id, { after: r.payload });
  },
});

// Taking access away must be immediate, so it needs no second person.
export const revokeRole = (actor, userId, grantId) => db.transaction(async (trx) => {
  const g = await trx('user_roles').where({ id: grantId, user_id: userId }).whereNull('revoked_at').forUpdate().first();
  if (!g) throw new HttpError(404, 'Role grant not found');
  assertCan(actor, 'roles.request', { campusId: g.campus_id, departmentId: g.department_id, programmeId: g.programme_id, cohortId: g.cohort_id });
  if (g.role_code === 'super_admin') {
    const others = await trx('user_roles as ur').join('users as u', 'u.id', 'ur.user_id').where('ur.role_code', 'super_admin')
      .whereNull('ur.revoked_at').where('u.status', 'active').whereNot('ur.id', grantId)
      .where((q) => q.whereNull('ur.expires_at').orWhere('ur.expires_at', '>', trx.fn.now())).first();
    if (!others) throw new HttpError(409, 'The last System Owner cannot be removed');
  }
  await trx('user_roles').where({ id: grantId }).update({ revoked_at: trx.fn.now(), revoked_by: actor.id });
  await endSessions(trx, userId);
  await audit(trx, actor, 'role.revoked', 'user', userId, { before: { role: g.role_code } });
});
