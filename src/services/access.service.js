import db from '../config/db.js';
import HttpError from '../utils/httpError.js';

const SCOPES = [['campus_id', 'campusId'], ['department_id', 'departmentId'], ['programme_id', 'programmeId'], ['cohort_id', 'cohortId']];

// `mfa: false` leaves out roles that need two-step sign-in, for a session that has not passed it.
export const loadGrants = (userId, conn = db, { mfa = true } = {}) =>
  conn('user_roles as ur')
    .join('roles as r', 'r.code', 'ur.role_code')
    .where((q) => { if (!mfa) q.where('r.mfa_required', false); })
    .join('role_permissions as rp', 'rp.role_code', 'ur.role_code')
    .where('ur.user_id', userId)
    .whereNull('ur.revoked_at')
    .where((q) => q.whereNull('ur.expires_at').orWhere('ur.expires_at', '>', conn.fn.now()))
    .groupBy('ur.id')
    .select('ur.role_code', 'ur.campus_id', 'ur.department_id', 'ur.programme_id', 'ur.cohort_id')
    .select(conn.raw('array_agg(rp.permission_code) as permissions'));

const grantsFor = (actor, permission) => actor.grants.filter((g) => g.permissions.includes(permission));

export const has = (actor, permission) => grantsFor(actor, permission).length > 0;

// A scoped grant only matches a record whose scope is known and equal.
export const can = (actor, permission, scope = {}) =>
  grantsFor(actor, permission).some((g) => SCOPES.every(([col, key]) => !g[col] || g[col] === scope[key]));

export const assertCan = (actor, permission, scope) => {
  if (!can(actor, permission, scope)) throw new HttpError(403, 'Access denied');
};

// Limits a list to what the actor's grants cover. `columns` maps scope names to SQL columns.
export const scopeQuery = (query, actor, permission, columns) => {
  const usable = grantsFor(actor, permission).filter((g) => SCOPES.every(([col, key]) => !g[col] || columns[key]));
  return query.where((outer) => {
    if (!usable.length) return outer.whereRaw('false');
    for (const g of usable) {
      outer.orWhere((inner) => {
        inner.whereRaw('true');
        for (const [col, key] of SCOPES) if (g[col]) inner.where(columns[key], g[col]);
      });
    }
  });
};
