// What a parent, guardian or sponsor may see of one student. Only the student opens it, chooses the parts and closes it again.
import { createHash } from 'crypto';
import db from '../config/db.js';
import { accountSummaryOf, statementOf } from '../finance/invoices.js';
import { studentAttendanceOf } from '../services/attendance.service.js';
import { audit } from '../services/audit.service.js';
import { notify, notifyAddress } from '../services/notification.service.js';
import { registerPersonalData } from '../services/privacy.service.js';
import { myResults } from '../services/result.service.js';
import { ownStudentId, studentRecord } from '../services/student.service.js';
import { createUser } from '../services/user.service.js';
import { randomBase32 } from '../utils/crypto.js';
import HttpError from '../utils/httpError.js';
import { pick } from '../utils/rows.js';

export const SHARES = ['account', 'results', 'attendance'];
const INVITE_DAYS = 14;
const MAX_OPEN = 5; // keeps the invitation mail from being used to write to many addresses
const WORDS = { account: 'fees and payments', results: 'published results', attendance: 'attendance totals' };
const list = (shares) => shares.map((s) => WORDS[s]).join(', ');

const hash = (code) => createHash('sha256').update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);
const isExpired = (a) => Boolean(a.expires_on && a.expires_on < today());
const view = ({ code_hash, code_expires_at, invited_by, ended_by, user_id, ...a }) => ({ ...a, status: a.status === 'active' && isExpired(a) ? 'expired' : a.status, invitation_expires_at: a.status === 'invited' ? code_expires_at : null });
const nameOf = async (conn, studentId) => (await conn('students as s').join('persons as p', 'p.id', 's.person_id').where('s.id', studentId).first(conn.raw("p.first_name || ' ' || p.last_name AS name"))).name;
const futureOnly = (d) => { if (d && d < today()) throw new HttpError(400, 'Choose an end date that is not in the past'); };

const consent = (trx, actor, granted, details) => trx('consent_records')
  .insert({ purpose: 'sponsor_access', person_id: actor.personId, granted, source: 'sponsor access', details: JSON.stringify(details), recorded_by: actor.id });

// ---- The student ----

export const given = async (actor) => (await db('sponsor_access').where({ student_id: await ownStudentId(actor) }).orderBy('created_at', 'desc')).map(view);

export const invite = (actor, b) => db.transaction(async (trx) => {
  const studentId = await ownStudentId(actor);
  const email = b.email.toLowerCase();
  if (email === actor.email.toLowerCase()) throw new HttpError(400, 'Give the other person\'s email address');
  futureOnly(b.expiresOn);
  await trx('students').where({ id: studentId }).forUpdate().first('id');
  const open = await trx('sponsor_access').where({ student_id: studentId }).whereNot({ status: 'ended' });
  if (open.some((a) => a.email.toLowerCase() === email)) throw new HttpError(409, 'You have already invited this person. Change or end that access instead');
  if (open.length >= MAX_OPEN) throw new HttpError(409, `At most ${MAX_OPEN} people can have access at once. End one first`);
  const { n } = await trx('sponsor_access').where({ student_id: studentId }).where('created_at', '>', trx.raw("now() - interval '1 day'")).count({ n: '*' }).first();
  if (n >= MAX_OPEN) throw new HttpError(429, 'You have sent several invitations today. Try again tomorrow');
  const code = randomBase32(20).match(/.{4}/g).join('-');
  const shares = [...new Set(b.shares)];
  const [a] = await trx('sponsor_access').insert({
    student_id: studentId, name: b.name, email, relationship: b.relationship, shares, expires_on: b.expiresOn ?? null,
    code_hash: hash(code), code_expires_at: new Date(Date.now() + INVITE_DAYS * 86_400_000), invited_by: actor.id,
  }).returning('*');
  await consent(trx, actor, true, { accessId: a.id, shares });
  await audit(trx, actor, 'sponsor_access.invited', 'sponsor_access', a.id, { after: { email, relationship: b.relationship, shares, expiresOn: a.expires_on } });
  // In the security category, so the code is wiped from the message log once it is sent.
  await notifyAddress(trx, email, 'sponsor_invitation', 'A student wants to share their record with you',
    `${await nameOf(trx, studentId)} invites you to see: ${list(shares)}.\n\nYour code: ${code}\n\nIt works for ${INVITE_DAYS} days, with this email address only. If you do not know this person, ignore this message.`, { category: 'security' });
  return view(a);
});

const lockOwn = async (trx, actor, id) => {
  const a = await trx('sponsor_access').where({ id, student_id: await ownStudentId(actor) }).forUpdate().first();
  if (!a) throw new HttpError(404, 'Access not found');
  if (a.status === 'ended') throw new HttpError(409, 'This access has already ended');
  return a;
};
export const change = (actor, id, b) => db.transaction(async (trx) => {
  const a = await lockOwn(trx, actor, id);
  const patch = pick(b, ['shares', 'expiresOn']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  futureOnly(patch.expires_on);
  if (patch.shares) patch.shares = [...new Set(patch.shares)];
  const [after] = await trx('sponsor_access').where({ id }).update(patch).returning('*');
  await consent(trx, actor, true, { accessId: id, shares: after.shares });
  await audit(trx, actor, 'sponsor_access.changed', 'sponsor_access', id, { before: { shares: a.shares, expiresOn: a.expires_on }, after: { shares: after.shares, expiresOn: after.expires_on } });
  return view(after);
});

const close = async (trx, actor, a) => {
  const [after] = await trx('sponsor_access').where({ id: a.id }).update({ status: 'ended', code_hash: null, ended_at: trx.fn.now(), ended_by: actor.id }).returning('*');
  await audit(trx, actor, 'sponsor_access.ended', 'sponsor_access', a.id, { before: { status: a.status } });
  return after;
};
export const end = (actor, id) => db.transaction(async (trx) => {
  const after = await close(trx, actor, await lockOwn(trx, actor, id));
  if (!(await trx('sponsor_access').where({ student_id: after.student_id }).whereNot({ status: 'ended' }).first('id'))) await consent(trx, actor, false, { accessId: id });
  return view(after);
});
// Withdrawing the consent as a whole, in account settings, closes everything at once.
export const endAll = async (trx, actor) => {
  const rows = await trx('sponsor_access as a').join('students as s', 's.id', 'a.student_id').where('s.person_id', actor.personId).whereNot('a.status', 'ended').forUpdate('a').select('a.*');
  for (const a of rows) await close(trx, actor, a);
};

// ---- The parent or sponsor ----

const openInvitation = async (trx, code) => {
  const a = await trx('sponsor_access').where({ code_hash: hash(code), status: 'invited' }).where('code_expires_at', '>', trx.fn.now()).forUpdate().first();
  if (!a) throw new HttpError(400, 'The code is wrong or has expired');
  return a;
};
const activate = async (trx, actor, a) => {
  const [after] = await trx('sponsor_access').where({ id: a.id }).update({ status: 'active', code_hash: null, user_id: actor.id, accepted_at: trx.fn.now() }).returning('*');
  await audit(trx, actor, 'sponsor_access.accepted', 'sponsor_access', a.id);
  const owner = await trx('students as s').join('users as u', 'u.person_id', 's.person_id').where('s.id', a.student_id).first('u.id');
  if (owner) await notify(trx, owner.id, 'sponsor_accepted', `${a.name} can now see your record`, `${a.name} accepted your invitation and can see: ${list(a.shares)}. You can change or end this at any time.`, { category: 'security' });
  return after;
};

// For someone without an account. The code reached their mailbox, so the address counts as verified.
export const accept = (visitor, b) => db.transaction(async (trx) => {
  const a = await openInvitation(trx, b.code);
  if (await trx('users').where({ email: a.email }).first('id')) throw new HttpError(409, 'This email address already has an account. Sign in and enter the code there');
  const user = await createUser(trx, { firstName: b.firstName, lastName: b.lastName, email: a.email, phone: b.phone, password: b.password, portalRole: 'parent' });
  await trx('users').where({ id: user.id }).update({ email_verified_at: trx.fn.now() });
  const actor = { ...visitor, id: user.id };
  await audit(trx, actor, 'user.registered', 'user', user.id, { after: { portalRole: 'parent' } });
  await activate(trx, actor, a);
});
export const claim = (actor, code) => db.transaction(async (trx) => {
  const a = await openInvitation(trx, code);
  if (a.email.toLowerCase() !== actor.email.toLowerCase()) throw new HttpError(403, 'This code was sent to another email address');
  await activate(trx, actor, a);
});

const openTo = (actor) => db('sponsor_access').where({ user_id: actor.id, status: 'active' }).where((q) => q.whereNull('expires_on').orWhere('expires_on', '>=', today()));
export const myStudents = async (actor) => Promise.all((await openTo(actor).orderBy('accepted_at')).map(async (a) => ({
  student_id: a.student_id, name: await nameOf(db, a.student_id), student_number: (await db('students').where({ id: a.student_id }).first('student_number')).student_number,
  relationship: a.relationship, shares: a.shares, expires_on: a.expires_on,
})));

// The same answer whether the student does not exist, never shared, or stopped sharing.
const assertShared = async (actor, studentId, share) => {
  const a = await openTo(actor).where({ student_id: studentId }).first();
  if (!a) throw new HttpError(404, 'Student not found');
  if (!a.shares.includes(share)) throw new HttpError(403, `The student does not share ${WORDS[share]} with you`);
  await audit(db, actor, 'sponsor_access.viewed', 'sponsor_access', a.id, { after: { share } });
};
export const account = async (actor, studentId) => {
  await assertShared(actor, studentId, 'account');
  const { holds, student, ...rest } = await accountSummaryOf(studentId); // reasons for a hold are between the College and the student
  return { ...rest, student: { id: student.id, name: student.name, student_number: student.student_number } };
};
export const statement = async (actor, studentId, filters) => {
  await assertShared(actor, studentId, 'account');
  const { student, ...rest } = await statementOf(studentId, filters);
  return { ...rest, student: { id: student.id, name: student.name, student_number: student.student_number } };
};
export const results = async (actor, studentId) => { await assertShared(actor, studentId, 'results'); return myResults(studentId, {}); };
export const attendance = async (actor, studentId) => { await assertShared(actor, studentId, 'attendance'); return studentAttendanceOf(studentId); };

// ---- Registry ----

export const ofStudent = async (actor, studentId) => {
  await studentRecord(actor, studentId); // refuses staff who may not read this student
  return (await db('sponsor_access').where({ student_id: studentId }).orderBy('created_at', 'desc')).map(view);
};

registerPersonalData('sponsorAccess', (c, s) => c('sponsor_access').where((q) => {
  q.whereRaw('false');
  if (s.studentId) q.orWhere({ student_id: s.studentId });
  if (s.userId) q.orWhere({ user_id: s.userId });
}).select('name', 'email', 'relationship', 'shares', 'status', 'expires_on', 'accepted_at', 'ended_at'));
