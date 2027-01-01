import { createHash } from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { decrypt, encrypt, matchTotp, randomBase32 } from '../utils/crypto.js';
import { audit } from './audit.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { notify } from './notification.service.js';
import { completeLogin, endSessions, recordWrongPassword } from './user.service.js';

const MAX_FAILED = 5;
const hash = (userId, code) => createHash('sha256').update(`${userId}:${code}`).digest('hex');
const tidy = (code) => String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');

const roleNeedsMfa = async (conn, userId) => Boolean(await conn('user_roles as ur').join('roles as r', 'r.code', 'ur.role_code')
  .where({ 'ur.user_id': userId, 'r.mfa_required': true }).whereNull('ur.revoked_at')
  .where((q) => q.whereNull('ur.expires_at').orWhere('ur.expires_at', '>', conn.fn.now())).first('ur.id'));

const newRecoveryCodes = async (trx, userId) => {
  await trx('mfa_recovery_codes').where({ user_id: userId }).del();
  const codes = Array.from({ length: 10 }, () => randomBase32(10));
  await trx('mfa_recovery_codes').insert(codes.map((c) => ({ user_id: userId, code_hash: hash(userId, c) })));
  return codes.map((c) => c.match(/.{4}/g).join('-'));
};

// Checks one code and counts failures. Returns false instead of throwing so that the failed attempt is saved.
const useSecondStep = async (trx, actor, { code, recoveryCode }) => {
  const m = await trx('user_mfa').where({ user_id: actor.id }).forUpdate().first();
  if (!m?.enabled_at || (m.locked_until && m.locked_until > new Date())) return false;
  let step = null;
  let recovered = 0;
  if (recoveryCode) {
    recovered = await trx('mfa_recovery_codes').where({ user_id: actor.id, code_hash: hash(actor.id, tidy(recoveryCode)) })
      .whereNull('used_at').update({ used_at: trx.fn.now() });
  } else step = matchTotp(decrypt(m.secret_encrypted), code, m.last_step);

  if (step || recovered) {
    await trx('user_mfa').where({ user_id: actor.id }).update({ failed_attempts: 0, locked_until: null, ...(step ? { last_step: step } : {}) });
    if (recovered) {
      await audit(trx, actor, 'mfa.recovery_code_used', 'user', actor.id);
      await notify(trx, actor.id, 'mfa_changed', 'A recovery code was used', 'Someone signed in to your account with a recovery code. If this was not you, contact the College at once.', { category: 'security' });
    }
    return true;
  }
  const lock = m.failed_attempts + 1 >= MAX_FAILED;
  await trx('user_mfa').where({ user_id: actor.id })
    .update({ failed_attempts: lock ? 0 : m.failed_attempts + 1, locked_until: lock ? new Date(Date.now() + 15 * 60_000) : null });
  await audit(trx, actor, 'mfa.failed', 'user', actor.id);
  return false;
};
const WRONG = 'The code is wrong or has already been used';

export const verifyLogin = async ({ mfaToken, ...codes }, visitor) => {
  let payload;
  try {
    payload = jwt.verify(mfaToken, process.env.JWT_SECRET, { algorithms: ['HS256'], audience: 'mfa' });
  } catch {
    throw new HttpError(401, 'Sign in again with your password');
  }
  const user = await db('users').where({ id: payload.sub, token_version: payload.tv, status: 'active' }).first();
  if (!user) throw new HttpError(401, 'Sign in again with your password');
  const actor = { ...visitor, id: user.id };
  if (!(await db.transaction((trx) => useSecondStep(trx, actor, codes)))) throw new HttpError(401, WRONG);
  return completeLogin(user, actor, { mfa: true });
};

const confirmPassword = async (actor, password) => {
  const user = await db('users').where({ id: actor.id }).first();
  const locked = user.locked_until && user.locked_until > new Date();
  if (locked || !(await bcrypt.compare(password, user.password_hash))) {
    if (!locked) await recordWrongPassword(user.id);
    throw new HttpError(403, 'That password is not right');
  }
  return user;
};

export const startSetup = async (actor, password) => {
  const user = await confirmPassword(actor, password);
  const secret = randomBase32(20);
  await db.transaction(async (trx) => {
    const saved = await trx('user_mfa').insert({ user_id: actor.id, secret_encrypted: encrypt(secret) })
      .onConflict('user_id').merge({ secret_encrypted: encrypt(secret), failed_attempts: 0, locked_until: null })
      .whereNull('user_mfa.enabled_at').returning('user_id');
    if (!saved.length) throw new HttpError(409, 'Two-step sign-in is already on');
    await audit(trx, actor, 'mfa.setup_started', 'user', actor.id);
  });
  const { name } = await db('institution').first('name');
  const label = encodeURIComponent(`${name}:${user.email}`);
  return { secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(name)}&algorithm=SHA1&digits=6&period=30` };
};

export const enable = async (actor, code) => {
  const recoveryCodes = await db.transaction(async (trx) => {
    const m = await trx('user_mfa').where({ user_id: actor.id }).forUpdate().first();
    if (!m || m.enabled_at) throw new HttpError(409, m ? 'Two-step sign-in is already on' : 'Start the setup first');
    const step = matchTotp(decrypt(m.secret_encrypted), code);
    if (!step) throw new HttpError(400, 'That code does not match. Check the time on your phone and try again');
    await trx('user_mfa').where({ user_id: actor.id }).update({ enabled_at: trx.fn.now(), last_step: step });
    await endSessions(trx, actor.id);
    await audit(trx, actor, 'mfa.enabled', 'user', actor.id);
    await notify(trx, actor.id, 'mfa_changed', 'Two-step sign-in is on', 'Two-step sign-in was turned on for your account. If this was not you, contact the College at once.', { category: 'security' });
    return newRecoveryCodes(trx, actor.id);
  });
  const user = await db('users').where({ id: actor.id }).first();
  return { recoveryCodes, ...(await completeLogin(user, actor, { mfa: true })) };
};

export const regenerateCodes = async (actor, code) => {
  const codes = await db.transaction(async (trx) => {
    if (!(await useSecondStep(trx, actor, { code }))) return null;
    await audit(trx, actor, 'mfa.recovery_codes_replaced', 'user', actor.id);
    return newRecoveryCodes(trx, actor.id);
  });
  if (!codes) throw new HttpError(400, WRONG);
  return codes;
};

const remove = async (trx, actor, userId, action) => {
  await trx('user_mfa').where({ user_id: userId }).del();
  await endSessions(trx, userId);
  await audit(trx, actor, action, 'user', userId);
  await notify(trx, userId, 'mfa_changed', 'Two-step sign-in is off', 'Two-step sign-in was removed from your account. If you did not expect this, contact the College at once.', { category: 'security' });
};

export const disable = async (actor, { password, code }) => {
  await confirmPassword(actor, password);
  if (await roleNeedsMfa(db, actor.id)) throw new HttpError(409, 'Your role needs two-step sign-in, so it cannot be turned off');
  const ok = await db.transaction(async (trx) => {
    if (!(await useSecondStep(trx, actor, { code }))) return false;
    await remove(trx, actor, actor.id, 'mfa.disabled');
    return true;
  });
  if (!ok) throw new HttpError(400, WRONG);
};

// For someone who has lost both their phone and their recovery codes.
export const requestReset = (actor, userId, reason) => db.transaction(async (trx) => {
  if (!(await trx('user_mfa').where({ user_id: userId }).whereNotNull('enabled_at').first())) throw new HttpError(409, 'This account does not use two-step sign-in');
  return requestApproval(trx, actor, { kind: 'mfa.reset', entityType: 'user', entityId: userId, reason });
});
registerApproval('mfa.reset', {
  permission: 'approve.mfa_reset',
  apply: async (trx, r, actor) => {
    if (r.entity_id === actor.id) throw new HttpError(403, 'Someone else must approve this for you');
    await remove(trx, actor, r.entity_id, 'mfa.reset');
  },
});

export const requireForRole = (actor, code) => db.transaction(async (trx) => {
  const changed = await trx('roles').where({ code, mfa_required: false }).update({ mfa_required: true });
  if (!changed && !(await trx('roles').where({ code }).first())) throw new HttpError(404, 'Role not found');
  if (changed) await audit(trx, actor, 'role.mfa_required', 'role', code);
});
