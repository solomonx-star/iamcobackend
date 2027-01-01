import { publicUrl } from './file.service.js';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { audit } from './audit.service.js';
import { loadGrants } from './access.service.js';
import { channelReady, notify, notifyPhone } from './notification.service.js';

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;
const DUMMY_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), 12);

const hashCode = (userId, code) => createHash('sha256').update(`${userId}:${code}`).digest('hex');

// Shape the front end calls AuthUser.
// `mfa` is whether this session passed two-step sign-in. Leave it out when looking at someone else's account.
export const userView = async (userId, conn = db, { mfa } = {}) => {
  const u = await conn('users as u').join('persons as p', 'p.id', 'u.person_id').where('u.id', userId)
    .first('u.*', 'p.first_name', 'p.middle_name', 'p.last_name', 'p.phone', 'p.photo_file_id');
  if (!u) return null;
  const grants = await loadGrants(userId, conn, { mfa: mfa ?? true });
  const enrolled = Boolean(await conn('user_mfa').where({ user_id: userId }).whereNotNull('enabled_at').first('user_id'));
  const withheld = mfa === false && (await loadGrants(userId, conn)).length > grants.length;
  const institution = await conn('institution').first('id', 'name', 'logo');
  return {
    _id: u.id,
    id: u.id,
    personId: u.person_id,
    fullName: [u.first_name, u.middle_name, u.last_name].filter(Boolean).join(' '),
    email: u.email,
    phone: u.phone,
    profilePhoto: publicUrl(u.photo_file_id) ?? '',
    role: u.portal_role,
    approved: u.status !== 'pending',
    isActive: u.status === 'active',
    emailVerified: Boolean(u.email_verified_at),
    phoneVerified: Boolean(u.phone && u.phone === u.verified_phone),
    mustChangePassword: u.must_change_password,
    institute: institution && { _id: institution.id, name: institution.name, logo: institution.logo, onboardingCompleted: true },
    roles: [...new Set(grants.map((g) => g.role_code))],
    permissions: [...new Set(grants.flatMap((g) => g.permissions))].sort(),
    mfa: { enabled: enrolled, setupRequired: withheld },
    createdAt: u.created_at,
    updatedAt: u.updated_at,
  };
};

export const issueCode = async (trx, userId, purpose) => {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await trx('user_tokens').where({ user_id: userId, purpose }).whereNull('used_at').update({ used_at: trx.fn.now() });
  await trx('user_tokens').insert({
    user_id: userId, purpose, token_hash: hashCode(userId, code), expires_at: new Date(Date.now() + 30 * 60_000),
  });
  const [subject, line] = purpose === 'verify_email'
    ? ['Verify your email address', 'Use this code to verify your email address']
    : ['Set your password', 'Use this code to set a new password'];
  await notify(trx, userId, purpose, subject, `${line}: ${code}\n\nThe code works for 30 minutes. If you did not ask for it, ignore this message.`);
};

// Returns false instead of throwing so that the failed attempt is saved.
const useCode = async (trx, userId, purpose, code) => {
  const t = await trx('user_tokens').where({ user_id: userId, purpose }).whereNull('used_at')
    .where('expires_at', '>', trx.fn.now()).where('attempts', '<', 5).orderBy('created_at', 'desc').forUpdate().first();
  if (!t) return false;
  const ok = timingSafeEqual(Buffer.from(hashCode(userId, String(code))), Buffer.from(t.token_hash));
  await trx('user_tokens').where({ id: t.id }).update(ok ? { used_at: trx.fn.now() } : { attempts: t.attempts + 1 });
  return ok;
};

export const createUser = async (trx, { firstName, middleName, lastName, email, phone, password, portalRole, status = 'active' }) => {
  if (await trx('users').where({ email }).first('id')) throw new HttpError(409, 'Email already in use');
  const [person] = await trx('persons')
    .insert({ first_name: firstName, middle_name: middleName || null, last_name: lastName, email, phone: phone || null }).returning('id');
  const [user] = await trx('users').insert({
    person_id: person.id,
    email,
    password_hash: await bcrypt.hash(password ?? randomBytes(32).toString('hex'), 12),
    must_change_password: !password,
    portal_role: portalRole,
    status,
  }).returning('*');
  return user;
};

export const registerApplicant = (body, actor) => db.transaction(async (trx) => {
  const user = await createUser(trx, { ...body, portalRole: 'applicant' });
  await issueCode(trx, user.id, 'verify_email');
  await audit(trx, { ...actor, id: user.id }, 'user.registered', 'user', user.id);
  return user.id;
});

const failIfWrong = (ok) => { if (!ok) throw new HttpError(400, 'The code is wrong or has expired'); };

export const verifyEmail = async (actor, code) => {
  failIfWrong(await db.transaction(async (trx) => {
    if (!(await useCode(trx, actor.id, 'verify_email', code))) return false;
    await trx('users').where({ id: actor.id }).update({ email_verified_at: trx.fn.now() });
    await audit(trx, actor, 'user.email_verified', 'user', actor.id);
    return true;
  }));
};

// ---- Mobile number. Works once an SMS provider is registered in notification.service.js ----

const phoneOf = async (conn, actor) => (await conn('persons').where({ id: actor.personId }).first('phone'))?.phone;
export const sendPhoneCode = (actor) => db.transaction(async (trx) => {
  if (!channelReady('sms')) throw new HttpError(409, 'Text messages are not available yet. Verify your email address instead');
  await trx('users').where({ id: actor.id }).forUpdate().first('id');
  const phone = await phoneOf(trx, actor);
  if (!phone) throw new HttpError(409, 'Add a mobile number to your profile first');
  // Each text costs money, so there is a limit for each account as well as for each address.
  const { n } = await trx('user_tokens').where({ user_id: actor.id, purpose: 'verify_phone' }).where('created_at', '>', trx.raw("now() - interval '1 day'")).count({ n: '*' }).first();
  if (n >= 5) throw new HttpError(429, 'You have asked for several codes today. Try again tomorrow');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await trx('user_tokens').where({ user_id: actor.id, purpose: 'verify_phone' }).whereNull('used_at').update({ used_at: trx.fn.now() });
  await trx('user_tokens').insert({ user_id: actor.id, purpose: 'verify_phone', token_hash: hashCode(actor.id, `${phone}:${code}`), expires_at: new Date(Date.now() + 10 * 60_000) });
  await notifyPhone(trx, actor.id, phone, 'verify_phone', 'Your code', `${code} is your I AM Community College code. It works for 10 minutes. Do not share it.`);
});
export const verifyPhone = async (actor, code) => {
  failIfWrong(await db.transaction(async (trx) => {
    const phone = await phoneOf(trx, actor);
    if (!phone || !(await useCode(trx, actor.id, 'verify_phone', `${phone}:${code}`))) return false; // the code belongs to the number it was sent to
    await trx('users').where({ id: actor.id }).update({ verified_phone: phone });
    await audit(trx, actor, 'user.phone_verified', 'user', actor.id);
    return true;
  }));
};

export const requestReset = (email) => db.transaction(async (trx) => {
  const user = await trx('users').where({ email }).whereNot('status', 'suspended').first('id');
  if (user) await issueCode(trx, user.id, 'reset_password');
});

export const resetPassword = async ({ email, code, password }, actor) => {
  failIfWrong(await db.transaction(async (trx) => {
    const user = await trx('users').where({ email }).first();
    if (!user || !(await useCode(trx, user.id, 'reset_password', code))) return false;
    await trx('users').where({ id: user.id }).update({
      password_hash: await bcrypt.hash(password, 12),
      must_change_password: false,
      email_verified_at: user.email_verified_at ?? trx.fn.now(), // the code reached that mailbox
      token_version: user.token_version + 1,
      failed_logins: 0,
      locked_until: null,
    });
    await audit(trx, { ...actor, id: user.id }, 'user.password_reset', 'user', user.id);
    return true;
  }));
};

// Counted in SQL so that parallel guesses cannot share one count.
export const recordWrongPassword = (userId) => db('users').where({ id: userId }).update({
  locked_until: db.raw(`CASE WHEN failed_logins + 1 >= ? THEN now() + interval '${LOCK_MINUTES} minutes' END`, [MAX_FAILED_LOGINS]),
  failed_logins: db.raw('CASE WHEN failed_logins + 1 >= ? THEN 0 ELSE failed_logins + 1 END', [MAX_FAILED_LOGINS]),
});

// `mfa` in the token records that this session passed the second step.
export const completeLogin = async (user, actor, { mfa }) => {
  await db('users').where({ id: user.id }).update({ last_login_at: db.fn.now() });
  await audit(db, { ...actor, id: user.id }, 'auth.login', 'user', user.id, { after: { mfa } });
  const token = jwt.sign({ id: user.id, role: user.portal_role, tv: user.token_version, mfa }, process.env.JWT_SECRET, {
    algorithm: 'HS256', expiresIn: process.env.JWT_EXPIRES_IN || '12h',
  });
  return { token, user: await userView(user.id, db, { mfa }) };
};

export const login = async ({ email, password }, actor, { superAdminOnly = false } = {}) => {
  const user = await db('users').where({ email }).first();
  const locked = user?.locked_until && user.locked_until > new Date();
  const matches = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
  const reject = async (reason) => {
    await audit(db, actor, 'auth.login_failed', 'user', user?.id ?? null, { after: { reason } });
    throw new HttpError(401, 'Invalid credentials');
  };
  if (!user) await reject('unknown email');
  if (locked) await reject('locked');
  if (!matches) {
    await recordWrongPassword(user.id);
    await reject('wrong password');
  }
  if (superAdminOnly && user.portal_role !== 'super_admin') await reject('not a super admin');
  if (user.status === 'pending') throw new HttpError(403, 'Account pending approval');
  if (user.status === 'suspended') throw new HttpError(403, 'Account has been suspended');

  await db('users').where({ id: user.id }).update({ failed_logins: 0, locked_until: null });
  if (await db('user_mfa').where({ user_id: user.id }).whereNotNull('enabled_at').first('user_id')) {
    // Not a session: it has no `id`, and its audience is refused everywhere except POST /auth/mfa/verify.
    const mfaToken = jwt.sign({ tv: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '5m', subject: user.id, audience: 'mfa' });
    return { mfaRequired: true, mfaToken };
  }
  return completeLogin(user, actor, { mfa: false });
};

export const endSessions = (trx, userId) => trx('users').where({ id: userId }).increment('token_version', 1);

export const setStatus = (actor, userId, status) => db.transaction(async (trx) => {
  if (userId === actor.id) throw new HttpError(409, 'You cannot change your own account status');
  const user = await trx('users').where({ id: userId }).forUpdate().first();
  if (!user) throw new HttpError(404, 'User not found');
  await trx('users').where({ id: userId }).update({ status, token_version: user.token_version + 1 });
  await audit(trx, actor, `user.${status}`, 'user', userId, { before: { status: user.status }, after: { status } });
});
