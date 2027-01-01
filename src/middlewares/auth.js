import jwt from 'jsonwebtoken';
import db from '../config/db.js';
import { has, can, loadGrants } from '../services/access.service.js';

const auth = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ message: 'Not authenticated' });

  let payload;
  try {
    payload = jwt.verify(header.slice(7), process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ message: 'Token is not valid' });
  }

  const user = await db('users').where({ id: payload.id }).first();
  // token_version moves on suspension, password change and role revocation, ending old sessions at once.
  if (!user || payload.tv !== user.token_version) return res.status(401).json({ message: 'Token is not valid' });
  if (user.status === 'suspended') return res.status(403).json({ message: 'Account has been suspended' });
  if (user.status !== 'active') return res.status(403).json({ message: 'Account pending approval' });

  req.user = {
    id: user.id,
    personId: user.person_id,
    email: user.email,
    role: user.portal_role,
    emailVerified: Boolean(user.email_verified_at),
    grants: await loadGrants(user.id),
    ip: req.ip,
    userAgent: req.get('user-agent')?.slice(0, 300),
  };
  next();
};

// Checks the permission is held at all. Services check the record's campus, programme and so on.
export const requirePermission = (permission) => (req, res, next) =>
  has(req.user, permission) ? next() : res.status(403).json({ message: 'Access denied' });

// For College-wide settings: a grant limited to one campus or programme is not enough.
export const requireGlobalPermission = (permission) => (req, res, next) =>
  can(req.user, permission) ? next() : res.status(403).json({ message: 'Access denied' });

export default auth;
