import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import * as users from '../services/user.service.js';
import { sendQueued } from '../services/notification.service.js';
import { releaseBroadcasts } from '../services/messaging.service.js';
import logger from '../utils/logger.js';

const visitor = (req) => ({ id: null, ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) });
// Delivery must never hold up or fail the request that queued the message.
export const deliver = () => releaseBroadcasts().then(() => sendQueued()).catch((err) => logger.error(`Mail delivery failed: ${err.message}`));

export const login = async (req, res) => res.json({ statusCode: 200, ...(await users.login(req.body, visitor(req))) });
export const superAdminLogin = async (req, res) =>
  res.json({ message: 'Super admin login successful', ...(await users.login(req.body, visitor(req), { superAdminOnly: true })) });

export const logout = async (req, res) => {
  await db.transaction(async (trx) => {
    await users.endSessions(trx, req.user.id);
    await audit(trx, req.user, 'auth.logout', 'user', req.user.id);
  });
  res.json({ statusCode: 200, message: 'Logged out successfully' });
};
export const getMe = async (req, res) => res.json(await users.userView(req.user.id, db, { mfa: req.user.mfa }));

export const register = async (req, res) => {
  await users.registerApplicant(req.body, visitor(req));
  res.status(201).json({ message: 'Account created. Sign in and enter the code sent to your email.' });
  deliver();
};
export const verifyEmail = async (req, res) => {
  await users.verifyEmail(req.user, req.body.code);
  res.json({ message: 'Email verified' });
};
export const resendCode = async (req, res) => {
  if (!req.user.emailVerified) await db.transaction((trx) => users.issueCode(trx, req.user.id, 'verify_email'));
  res.json({ message: 'If your email still needs verifying, a new code is on its way' });
  deliver();
};
export const sendPhoneCode = async (req, res) => {
  await users.sendPhoneCode(req.user);
  res.json({ message: 'A code is on its way to your phone' });
  deliver();
};
export const verifyPhone = async (req, res) => {
  await users.verifyPhone(req.user, req.body.code);
  res.json({ message: 'Mobile number verified' });
};
export const forgotPassword = async (req, res) => {
  await users.requestReset(req.body.email);
  res.json({ message: 'If that email has an account, a code is on its way' });
  deliver();
};
export const resetPassword = async (req, res) => {
  await users.resetPassword(req.body, visitor(req));
  res.json({ message: 'Password changed. Sign in with the new one.' });
};
