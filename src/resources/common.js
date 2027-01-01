// Helpers for library, assets, maintenance, stock and purchasing. All of them belong to a campus.
import { can } from '../services/access.service.js';
import HttpError from '../utils/httpError.js';

const STAFF = ['super_admin', 'admin', 'lecturer'];
export const isStaff = (actor) => STAFF.includes(actor.role);
export const assertStaff = (actor) => { if (!isStaff(actor)) throw new HttpError(403, 'Only staff can do this'); };
export const scopeOf = (row) => ({ campusId: row.campus_id, departmentId: row.department_id });
// Another campus's record looks the same as one that does not exist.
export const assertAt = (actor, permission, row, name) => { if (!can(actor, permission, scopeOf(row))) throw new HttpError(404, `${name} not found`); };
export const assertPlace = async (trx, { campusId, roomId }) => {
  if (campusId && !(await trx('campuses').where({ id: campusId }).first('id'))) throw new HttpError(404, 'Campus not found');
  if (roomId && !(await trx('rooms').where({ id: roomId, campus_id: campusId }).first('id'))) throw new HttpError(404, 'Room not found at this campus');
};
export const assertActiveStaff = async (trx, userId) => {
  const u = await trx('users as u').join('staff_profiles as sp', 'sp.user_id', 'u.id').where({ 'u.id': userId, 'u.status': 'active' }).whereNot('sp.employment_status', 'left').first('u.id');
  if (!u) throw new HttpError(404, 'Member of staff not found');
};
export const words = (s) => s.replaceAll('_', ' ');
