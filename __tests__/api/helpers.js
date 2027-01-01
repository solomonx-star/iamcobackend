import bcrypt from 'bcryptjs';
import request from 'supertest';
import app from '../../src/app.js';
import db from '../../src/config/db.js';
import { encrypt, totp } from '../../src/utils/crypto.js';

export { db };
export const PASSWORD = 'correct horse battery';
export const MFA_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const hash = bcrypt.hashSync(PASSWORD, 4);

export const resetDb = async () => {
  if (!/test/.test(new URL(process.env.TEST_DATABASE_URL).pathname)) throw new Error('Refusing to reset a database not named as a test');
  // In small steps: dropping every table at once needs more locks than a default PostgreSQL allows.
  const tables = await db('pg_tables').where({ schemaname: 'public' }).pluck('tablename');
  for (let i = 0; i < tables.length; i += 40) await db.raw(`DROP TABLE IF EXISTS ${tables.slice(i, i + 40).map((t) => `"${t}"`).join(', ')} CASCADE`);
  await db.raw('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate.latest();
};

// api(user).post('/x', body) sends JSON as that user.
export const api = (user) => Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map((m) => [m, (path, body) => {
  const r = request(app)[m](`/api/v1${path}`);
  if (user) r.set('Authorization', `Bearer ${user.token}`);
  return body === undefined ? r : r.send(body);
}]));

export const login = async (email, password = PASSWORD) => {
  const res = await api().post('/auth/login', { email, password });
  if (res.status !== 200) throw new Error(`login ${email}: ${res.status} ${res.body.message}`);
  let { body } = res;
  if (body.mfaRequired) {
    await db('user_mfa').update({ last_step: 0 }).whereIn('user_id', db('users').where({ email }).select('id')); // the same code again is fine in a test
    ({ body } = await api().post('/auth/mfa/verify', { mfaToken: body.mfaToken, code: totp(MFA_SECRET) }));
  }
  return { token: body.token, id: body.user.id, email, personId: body.user.personId };
};

let n = 0;
export const makeUser = async ({ role, scope = {}, portalRole = 'admin', firstName = 'Test', lastName } = {}) => {
  n += 1;
  const email = `user${n}@example.test`;
  const [p] = await db('persons').insert({ first_name: firstName, last_name: lastName ?? `Person${n}`, email }).returning('id');
  const [u] = await db('users').insert({ person_id: p.id, email, password_hash: hash, portal_role: portalRole, email_verified_at: new Date() }).returning('id');
  if (role) await db('user_roles').insert({ user_id: u.id, role_code: role, ...scope });
  if (!['applicant', 'student', 'parent'].includes(portalRole)) await db('user_mfa').insert({ user_id: u.id, secret_encrypted: encrypt(MFA_SECRET), enabled_at: new Date() });
  return login(email);
};

const day = 86_400_000;
export const at = (days) => new Date(Date.now() + days * day).toISOString();
export const on = (days) => at(days).slice(0, 10);

export const PDF = Buffer.from('%PDF-1.4 test');
export const upload = (user, id, type, content = PDF) => api(user).post(`/applications/${id}/documents`).field('type', type).attach('file', content, 'doc.pdf');

// An open intake with an approved two-course curriculum, written directly for speed.
export const makeIntake = async ({ capacity = null, fee = 0, code, campus = 'MAIN', programmeId } = {}) => {
  n += 1;
  const campusRow = (await db('campuses').where({ code: campus }).update({ status: 'active' }).returning('*'))[0];
  const [department] = await db('departments').insert({ code: `D${n}`, name: `Department ${n}` }).returning('*');
  const [programme] = programmeId ? await db('programmes').where({ id: programmeId })
    : await db('programmes').insert({ code: `P${n}`, name: `Programme ${n}`, award_level: 'diploma', status: 'active', department_id: department.id }).returning('*');
  const { max } = await db('curriculum_versions').where({ programme_id: programme.id }).max('version').first();
  const [curriculum] = await db('curriculum_versions').insert({ programme_id: programme.id, version: (max ?? 0) + 1 }).returning('*');
  const courses = await db('courses').insert([{ code: `C${n}-1`, title: 'First', credits: 3 }, { code: `C${n}-2`, title: 'Second', credits: 3 }]).returning('*');
  await db('curriculum_courses').insert([
    { curriculum_version_id: curriculum.id, course_id: courses[0].id, credits: 3 },
    { curriculum_version_id: curriculum.id, course_id: courses[1].id, credits: 3, prerequisite_course_ids: [courses[0].id] },
  ]);
  await db('curriculum_versions').where({ id: curriculum.id }).update({ status: 'approved' });
  const [intake] = await db('intakes').insert({
    code: code ?? `IN${n}`, name: `Intake ${n}`, programme_id: programme.id, campus_id: campusRow.id, curriculum_version_id: curriculum.id,
    applications_open_at: at(-5), applications_close_at: at(30), starts_on: on(60), capacity, application_fee: fee, status: 'open',
  }).returning('*');
  if (!(await db('application_forms').whereNull('intake_id').whereNull('programme_id').first())) {
    await db('application_forms').insert({
      name: 'Default', fields: JSON.stringify([{ key: 'motivation', label: 'Motivation', type: 'text', required: true }]),
      documents: JSON.stringify([{ key: 'id', label: 'Identity document', required: true }]), requirements: JSON.stringify([{ key: 'wassce', label: 'WASSCE passes' }]),
    });
  }
  return { campus: campusRow, department, programme, curriculum, courses, intake };
};

export const expectOk = (res) => {
  if (res.status >= 400) throw new Error(`${res.req.method} ${res.req.path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};

export const submitted = async (applicant, intake) => {
  const a = expectOk(await api(applicant).post('/applications', { intakeId: intake.id, deliveryMode: 'in_person' }));
  expectOk(await api(applicant).patch(`/applications/${a.id}`, { answers: { motivation: 'To learn' } }));
  expectOk(await upload(applicant, a.id, 'id'));
  return expectOk(await api(applicant).post(`/applications/${a.id}/submit`));
};
export const reviewed = async (applicant, intake, officer) => {
  const a = await submitted(applicant, intake);
  expectOk(await api(officer).post(`/applications/${a.id}/start-review`));
  expectOk(await api(officer).post(`/applications/${a.id}/documents/${a.documents[0].id}/check`, { status: 'accepted' }));
  expectOk(await api(officer).post(`/applications/${a.id}/reviews`, { recommendation: 'offer', requirementsMet: { wassce: true } }));
  return a;
};
export const registered = async ({ applicant, intake, officer, manager, registrar, cohortId }) => {
  const a = await reviewed(applicant, intake, officer);
  expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'offer' }));
  expectOk(await api(applicant).post(`/applications/${a.id}/offer/response`, { accept: true }));
  return { applicationId: a.id, ...expectOk(await api(registrar).post(`/applications/${a.id}/register`, { cohortId })) };
};
