import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { PDF, api, at, db, expectOk, makeUser, on, resetDb } from './helpers.js';

const PNG = Buffer.from('89504e470d0a1a0a0000', 'hex');
let registrar; let hod; let exams; let lecturer; let other; let student; let studentId; let classId; let subjectId;

// Adds a student through the API, then gives the account a known password.
const addStudent = async (fullName, body = {}) => {
  const email = `${fullName.replace(/\W/g, '').toLowerCase()}@example.test`;
  const s = expectOk(await api(registrar).post('/admin/create-student', { fullName, email, ...body }));
  const template = await db('users').where({ id: lecturer.id }).first('password_hash');
  await db('users').where({ email }).update({ password_hash: template.password_hash, must_change_password: false });
  const { login } = await import('./helpers.js');
  return { id: s._id, view: s, ...(({ token, personId }) => ({ token, personId }))(await login(email)) };
};

beforeAll(async () => {
  await resetDb();
  [registrar, hod, exams] = [await makeUser({ role: 'registrar' }), await makeUser({ role: 'hod' }), await makeUser({ role: 'examinations_officer' })];
  [lecturer, other] = [await makeUser({ portalRole: 'lecturer' }), await makeUser({ portalRole: 'lecturer' })];
  classId = expectOk(await api(registrar).post('/class/create-class', { name: 'Diploma 1A', lecturerId: lecturer.id }))._id;
  subjectId = expectOk(await api(registrar).post('/subject/create-subject', { name: 'Accounting', classId, lecturerId: lecturer.id, totalMarks: 50 }))._id;
  student = await addStudent('Aminata Test', { classId, studentProfile: { gender: 'female', medicalInfo: 'private note' } });
  studentId = student.id;
});
afterAll(() => db.destroy());

describe('people and classes', () => {
  test('a new student gets a number, a class and an emailed code, never a password', async () => {
    const res = await api(registrar).get(`/admin/students/${studentId}`);
    expect(res.body.data).toMatchObject({ fullName: 'Aminata Test', class: { _id: classId }, studentProfile: { medicalInfo: 'private note' } });
    expect(res.body.data.studentProfile.registrationNumber).toBeTruthy();
    expect(JSON.stringify(student.view)).not.toMatch(/password_?hash|tempPassword/i);
    const list = await api(registrar).get('/admin/students?search=aminata');
    expect(list.body.pagination).toMatchObject({ total: 1, pages: 1 });
    expect(JSON.stringify(list.body)).not.toContain('private note');
    expect((await api(registrar).get(`/students/${studentId}`)).status).toBe(200); // the registry sees the same record
  });

  test('lecturers see only classes they teach, and students only their own', async () => {
    expect((await api(lecturer).get(`/class/${classId}/students`)).body.students).toHaveLength(1);
    expect((await api(other).get(`/class/${classId}`)).status).toBe(403);
    expect((await api(other).get('/class/admin')).body).toEqual([]);
    expect((await api(student).get('/class/student')).body).toMatchObject([{ _id: classId }]);
    expect((await api(student).get('/admin/students')).status).toBe(403);
    expect((await api(lecturer).post('/class/create-class', { name: 'X', lecturerId: lecturer.id })).status).toBe(403);
    expect((await api(registrar).get('/class/admin')).body[0]).toMatchObject({ totalStudents: 1, totalFemale: 1, totalSubjects: 1 });
    expect((await api(registrar).post('/class/add-student', { classId, studentId })).status).toBe(409);
  });
});

describe('attendance', () => {
  const mark = (user, body) => api(user).post('/attendance/mark-attendance', { classId, date: on(0), records: [{ studentId, status: 'present' }], ...body });

  test('only the class lecturer marks, once a day, and corrections are audited', async () => {
    expect((await mark(other)).status).toBe(403);
    expect((await mark(student)).status).toBe(403);
    expect((await mark(lecturer, { date: on(2) })).status).toBe(400);
    const register = expectOk(await mark(lecturer));
    expect((await mark(lecturer)).status).toBe(409);
    expectOk(await mark(lecturer, { date: on(-1), records: [{ studentId, status: 'absent' }] }));
    expect((await api(student).get('/attendance/summary/me')).body).toMatchObject([{ totalClasses: 2, present: 1, percentage: 50 }]);
    expect((await api(student).get(`/attendance/eligibility/${classId}`)).body).toEqual({ percentage: 50, threshold: 75, eligible: false });
    expect((await api(lecturer).get(`/attendance/report/class?classId=${classId}`)).body.report).toMatchObject([{ present: 1, absent: 1 }]);
    expect((await api(other).get(`/attendance/get-student-attendance/${studentId}`)).status).toBe(403);

    const change = { studentId, status: 'excused', reason: 'Medical note seen' };
    expect((await api(lecturer).patch(`/attendance/registers/${register._id}`, change)).status).toBe(403);
    expectOk(await api(registrar).patch(`/attendance/registers/${register._id}`, change));
    expect(await db('audit_events').where({ action: 'attendance.corrected' }).first()).toMatchObject({ after: { reason: 'Medical note seen' } });
    await expect(db('attendance_records').del()).rejects.toThrow();
  });
});

describe('assignments', () => {
  test('from setting work to a grade', async () => {
    const set = { title: 'Ledger', subjectId, dueDate: at(3), totalMarks: 20 };
    expect((await api(other).post('/assignment/create-assignment', set)).status).toBe(403);
    const a = expectOk(await api(lecturer).post('/assignment/create-assignment', set));
    expect((await api(student).get(`/assignment/subject/${subjectId}`)).body).toHaveLength(1);
    expect((await api(other).get(`/assignment/${a._id}`)).status).toBe(403);
    expect((await api(student).post('/submission/submit-assignment', { assignmentId: a._id, fileUrl: 'javascript:alert(1)' })).status).toBe(400);

    const up = await api(student).post('/upload/assignment-file').attach('file', PDF, 'work.pdf');
    const s = expectOk(await api(student).post('/submission/submit-assignment', { assignmentId: a._id, fileUrl: up.body.fileUrl }));
    expect((await api(student).post('/submission/submit-assignment', { assignmentId: a._id, content: 'again' })).status).toBe(409);
    expect((await api(other).get(`/submission/assignment/${a._id}`)).status).toBe(403);
    expect((await api(other).patch(`/submission/${s._id}/grade`, { score: 5 })).status).toBe(403);
    expect((await api(lecturer).patch(`/submission/${s._id}/grade`, { score: 21 })).status).toBe(400);
    expectOk(await api(lecturer).patch(`/submission/${s._id}/grade`, { score: 15, feedback: 'Good' }));
    expect((await api(student).get('/submission/me')).body).toMatchObject([{ score: 15, status: 'graded' }]);
    expect((await api(student).patch(`/submission/${s._id}/resubmit`, { content: 'late' })).status).toBe(409);
  });
});

describe('results', () => {
  const marks = (user, n) => api(user).post('/admin/result/assign-marks', { studentId, subjectId, classId, marksObtained: n });

  test('marks stay hidden until checked, approved and published by others, then change only by approval', async () => {
    const principal = await makeUser({ role: 'principal' });
    expect((await marks(other, 30)).status).toBe(403);
    expect((await marks(lecturer, 51)).status).toBe(400);
    expect(expectOk(await marks(lecturer, 35))).toMatchObject({ grade: 'A', isPublished: false });
    const entered = expectOk(await marks(lecturer, 30));
    expect(entered).toMatchObject({ grade: 'B', marksObtained: 30, percent: 60 });
    expect((await api(student).get('/student/my-results')).body).toEqual([]);

    expect((await api(exams).patch('/admin/results/publish', { classId })).status).toBe(409); // nobody has checked them yet
    const book = `/academics/gradebooks/${entered.gradebookId}`;
    expect((await api(lecturer).post(`${book}/submit`)).status).toBe(200);
    expect((await marks(lecturer, 50)).status).toBe(409);
    expect((await api(hod).post(`${book}/moderation`, { accept: true, note: 'Sampled five scripts' })).status).toBe(200);
    expect((await api(principal).post(`${book}/approval`, { approve: true })).status).toBe(200);
    expect((await api(lecturer).patch('/admin/results/publish', { classId })).status).toBe(403);
    expect((await api(exams).patch('/admin/results/publish', { classId })).body).toMatchObject({ count: 1, waiting: [] });
    const [r] = (await api(student).get('/student/my-results')).body;
    expect(r).toMatchObject({ marksObtained: 30, grade: 'B', isPublished: true });
    expect((await api(hod).get(`/admin/results/publish-status?classId=${classId}`)).body).toMatchObject({ total: 1, published: 1, unpublished: 0 });

    await expect(db('results').update({ marks_obtained: 50 })).rejects.toThrow(/approval/);
    expect((await api(lecturer).post(`/admin/results/${r._id}/change-requests`, { marksObtained: 45, reason: 'Page missed' })).status).toBe(400); // no evidence
    const approval = expectOk(await api(lecturer).post(`/admin/results/${r._id}/change-requests`, { marksObtained: 45, reason: 'Page missed', evidence: 'Script page 4' }));
    expect((await api(lecturer).post(`/approvals/${approval.id}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(exams).post(`/approvals/${approval.id}/decision`, { approve: true }));
    expect((await api(student).get('/student/my-results')).body[0]).toMatchObject({ marksObtained: 45, grade: 'A' });
  });
});

describe('uploads and themes', () => {
  test('a photo opens from its link, and only with the right signature', async () => {
    const { body } = await api(student).post('/upload/profile-photo').attach('file', PNG, 'me.png');
    const path = new URL(body.profilePhoto, 'http://x').pathname;
    const res = await request(app).get(path);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect((await request(app).get(`${path}x`)).status).toBe(404);
    expect((await api(student).post('/upload/profile-photo').attach('file', PDF, 'me.png')).status).toBe(400);
    expect((await api(student).post('/upload/institute-logo').attach('file', PNG, 'l.png')).status).toBe(403);
  });

  test('one theme is active at a time', async () => {
    const admin = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    expect((await api(student).post('/theme', { name: 'Blue' })).status).toBe(403);
    expect((await api(admin).post('/theme', { name: 'Blue', primary: 'red' })).status).toBe(400);
    const a = expectOk(await api(admin).post('/theme', { name: 'Blue', isActive: true }));
    const b = expectOk(await api(admin).post('/theme', { name: 'Green', primary: '#00aa00' }));
    expectOk(await api(admin).put(`/theme/${b._id}`, { isActive: true }));
    expect((await api().get('/theme/active')).body.data).toMatchObject({ name: 'Green', primary: '#00aa00' });
    expect((await api(admin).get(`/theme/${a._id}`)).body.data.isActive).toBe(false);
  });
});
