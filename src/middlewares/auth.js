import jwt from 'jsonwebtoken';
import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import logger from '../utils/logger.js';
import { has, can, loadGrants } from '../services/access.service.js';

// Refusals to signed-in people are kept in the audit trail, as the brief asks.
const recordRefusals = (req, res) => res.on('finish', () => {
  if (res.statusCode !== 403) return;
  audit(db, req.user, 'access.denied', 'route', `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`)
    .catch((err) => logger.error(`Could not record a refused request: ${err.message}`));
});

const auth = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ message: 'Not authenticated' });

  let payload;
  try {
    payload = jwt.verify(header.slice(7), process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ message: 'Token is not valid' });
  }

  if (!payload.id || payload.aud) return res.status(401).json({ message: 'Token is not valid' }); // not a session token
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
    verifiedPhone: user.verified_phone,
    mfa: payload.mfa === true,
    grants: await loadGrants(user.id, db, { mfa: payload.mfa === true }),
    ip: req.ip,
    userAgent: req.get('user-agent')?.slice(0, 300),
  };
  recordRefusals(req, res);
  next();
};

const deny = async (req, res) => {
  // A right withheld only because two-step sign-in is missing gets its own code, so the front end can open the setup page.
  const withheld = !req.user.mfa && (await loadGrants(req.user.id)).length > req.user.grants.length;
  return withheld ? res.status(403).json({ message: 'Set up two-step sign-in to use your staff access', code: 'mfa_setup_required' })
    : res.status(403).json({ message: 'Access denied' });
};

// Checks the permission is held at all. Services check the record's campus, programme and so on.
export const requirePermission = (permission) => (req, res, next) =>
  has(req.user, permission) ? next() : deny(req, res);

// For College-wide settings: a grant limited to one campus or programme is not enough.
export const requireGlobalPermission = (permission) => (req, res, next) =>
  can(req.user, permission) ? next() : deny(req, res);

export default auth;
