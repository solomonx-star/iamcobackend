import { out } from '../utils/rows.js';
import * as mfa from '../services/mfa.service.js';
import { deliver } from './auth.controller.js';

const visitor = (req) => ({ id: null, ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) });

export const verify = async (req, res) => {
  res.json({ statusCode: 200, ...(await mfa.verifyLogin(req.body, visitor(req))) });
  deliver();
};
export const setup = async (req, res) => res.json({ data: await mfa.startSetup(req.user, req.body.password) });
export const enable = async (req, res) => {
  res.json({ message: 'Two-step sign-in is on. Keep the recovery codes somewhere safe: they are shown once.', ...(await mfa.enable(req.user, req.body.code)) });
  deliver();
};
export const recoveryCodes = async (req, res) => res.json({ recoveryCodes: await mfa.regenerateCodes(req.user, req.body.code) });
export const disable = async (req, res) => {
  await mfa.disable(req.user, req.body);
  res.json({ message: 'Two-step sign-in is off. Sign in again.' });
  deliver();
};
export const requestReset = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await mfa.requestReset(req.user, req.params.id, req.body.reason)) });
export const requireForRole = async (req, res) => {
  await mfa.requireForRole(req.user, req.params.code);
  res.json({ message: 'This role now needs two-step sign-in' });
};
