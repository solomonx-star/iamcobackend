import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { like, out, outAll, paginate } from '../utils/rows.js';
import { audit } from '../services/audit.service.js';
import * as roles from '../services/role.service.js';
import * as users from '../services/user.service.js';
import { deliver } from './auth.controller.js';

const baseList = () => db('users as u').join('persons as p', 'p.id', 'u.person_id')
  .select('u.id', 'u.email', 'u.portal_role as role', 'u.status', 'u.last_login_at', 'u.created_at', db.raw("p.first_name || ' ' || p.last_name as full_name"));

export const list = async (req, res) => {
  const q = baseList();
  if (req.query.status) q.where('u.status', req.query.status);
  if (req.query.role) q.where('u.portal_role', req.query.role);
  if (req.query.search) {
    const s = like(req.query.search);
    q.where((w) => w.whereILike('u.email', s).orWhereRaw("p.first_name || ' ' || p.last_name ILIKE ?", [s]));
  }
  const page = await paginate(q, req.query, ['p.last_name', 'u.id']);
  res.json({ ...page, data: outAll(page.data) });
};

export const get = async (req, res) => {
  const user = await users.userView(req.params.id);
  if (!user) throw new HttpError(404, 'User not found');
  const grants = await db('user_roles').where({ user_id: req.params.id }).orderBy('granted_at');
  res.json({ data: { ...user, grants: outAll(grants) } });
};

// The new person sets their own password with an emailed code, so no one else ever knows it.
export const createStaff = async (req, res) => {
  const id = await db.transaction(async (trx) => {
    const user = await users.createUser(trx, { ...req.body, password: undefined });
    await users.issueCode(trx, user.id, 'reset_password');
    await audit(trx, req.user, 'user.created', 'user', user.id, { after: { email: user.email, portalRole: user.portal_role } });
    return user.id;
  });
  res.status(201).json({ message: 'Account created. A code to set the password has been sent.', data: await users.userView(id) });
  deliver();
};

// Template route: someone asks for an account, and a System Owner approves it. It carries no permissions until a role is granted.
export const requestAccess = async (req, res) => {
  const [firstName, ...rest] = req.body.fullName.trim().split(/\s+/);
  await db.transaction(async (trx) => {
    const user = await users.createUser(trx, { ...req.body, firstName, lastName: rest.join(' '), portalRole: 'admin', status: 'pending' });
    await audit(trx, { ip: req.ip }, 'user.access_requested', 'user', user.id);
  });
  res.status(201).json({ message: 'Admin signup request submitted. Awaiting approval.' });
};

export const pending = async (req, res) => {
  const rows = await baseList().where('u.status', 'pending').orderBy('u.created_at', 'desc');
  res.json({ message: 'Pending admin requests', total: rows.length, data: outAll(rows) });
};

export const setStatus = (status) => async (req, res) => {
  await users.setStatus(req.user, req.params.id, status);
  res.json({ message: status === 'active' ? 'User approved successfully' : 'User suspended' });
};
export const sendReset = async (req, res) => {
  const user = await db('users').where({ id: req.params.id }).first('email');
  if (!user) throw new HttpError(404, 'User not found');
  await users.requestReset(user.email);
  await audit(db, req.user, 'user.reset_sent', 'user', req.params.id);
  res.json({ message: 'A code to set a new password has been sent to the user' });
  deliver();
};

export const requestRole = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await roles.requestRole(req.user, req.params.id, req.body)) });
export const revokeRole = async (req, res) => {
  await roles.revokeRole(req.user, req.params.id, req.params.grantId);
  res.json({ message: 'Role removed' });
};
export const listRoles = async (req, res) => {
  const rows = await db('roles as r').leftJoin('role_permissions as rp', 'rp.role_code', 'r.code').groupBy('r.code').orderBy('r.name')
    .select('r.*', db.raw("coalesce(array_agg(rp.permission_code) filter (where rp.permission_code is not null), '{}') as permissions"));
  res.json({ data: rows });
};
