import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { api, at, db, expectOk, makeUser, resetDb } from './helpers.js';
import { makeClassroom } from './classroom.js';

const A = '/academics';
const mins = (n) => new Date(Date.now() + n * 60_000).toISOString();
let room; let officer; let setter; let hod; let c; let gradebook; let component; let period; let bank; let questions; let exam; let paper;
const status = async (r) => (await r).status;
const ok = async (r) => expectOk(await r);
// Moves the clock by moving the exam, since the API rightly refuses to.
const moveExam = (from, to) => db('exams').where({ id: exam.id }).update({ starts_at: mins(from), ends_at: mins(to) });
const MC = { type: 'multiple_choice', prompt: 'Which is an asset?', options: ['Cash', 'Loan'], correct: [0], marks: 2, topic: 'Basics', difficulty: 'easy', learningOutcome: 'LO1' };
const ESSAY = { type: 'essay', prompt: 'Explain accruals', marks: 8 };

beforeAll(async () => {
  await resetDb();
  [officer, hod] = [await makeUser({ role: 'examinations_officer' }), await makeUser({ role: 'hod' })];
  setter = await makeUser({ portalRole: 'lecturer' });
  c = await makeClassroom({ students: 3 });
  [room] = await db('rooms').insert({ campus_id: c.campus.id, code: 'H1', name: 'Hall', kind: 'hall', capacity: 10 }).returning('*');
  gradebook = await ok(api(c.lecturer).post(`${A}/gradebooks`, { subjectId: c.subjectId, components: [{ title: 'Exam', kind: 'final_exam', weight: 100, maxMarks: 50 }] }));
  component = gradebook.components[0].id;
  period = await ok(api(officer).post(`${A}/exam-periods`, { name: 'Finals' }));
  exam = await ok(api(officer).post(`${A}/exam-periods/${period.id}/exams`, { gradebookId: gradebook.id, title: 'Accounting final', startsAt: at(2), endsAt: at(2.1) }));
  await ok(api(officer).put(`${A}/exams/${exam.id}/sittings`, { sittings: [{ roomId: room.id, invigilators: [{ userId: c.other.id }] }] }));
  await ok(api(officer).post(`${A}/exams/${exam.id}/seating`));
  await ok(api(officer).post(`${A}/exam-periods/${period.id}/publish`));
});
afterAll(() => db.destroy());

describe('setting the paper', () => {
  test('only the appointed setters read the questions', async () => {
    expect(await status(api(c.lecturer).post(`${A}/exam-banks`, { subjectId: c.subjectId, title: 'Mine', setterIds: [] }))).toBe(403);
    expect(await status(api(officer).post(`${A}/exam-banks`, { subjectId: c.subjectId, title: 'X', setterIds: [c.learners[0].id] }))).toBe(400);
    bank = await ok(api(officer).post(`${A}/exam-banks`, { subjectId: c.subjectId, title: 'Final 2027', setterIds: [setter.id] }));
    questions = await ok(api(setter).post(`${A}/exam-banks/${bank.id}/questions`, { questions: [MC, ESSAY] }));
    for (const u of [officer, hod, c.lecturer, c.learners[0]]) {
      expect(await status(api(u).get(`${A}/exam-banks/${bank.id}/questions`))).toBe(404);
      expect(await status(api(u).patch(`${A}/exam-questions/${questions[0].id}`, { prompt: 'x' }))).toBe(404);
      expect(await status(api(u).get(`${A}/exam-questions/${questions[0].id}/history`))).toBe(404);
    }
    expect(await status(api(c.lecturer).get(`/learning/question-banks/${bank.id}/questions`))).toBe(404);
    expect(await ok(api(c.lecturer).get(`/learning/subjects/${c.subjectId}/question-banks`))).toEqual([]);
    expect(await ok(api(c.lecturer).get(`${A}/exam-banks`))).toEqual([]);
    expect((await ok(api(officer).get(`${A}/exam-banks`)))[0]).toMatchObject({ questions: 2, canReadQuestions: false });
    await ok(api(setter).patch(`${A}/exam-questions/${questions[0].id}`, { topic: 'Assets' }));
    expect(await ok(api(setter).get(`${A}/exam-questions/${questions[0].id}/history`))).toHaveLength(1);
    const trail = JSON.stringify(await db('audit_events').whereRaw("action LIKE 'exam_%'"));
    expect(trail).not.toMatch(/asset\?|accruals/);
  });
  test('a paper is checked by someone who did not set it, then fixed', async () => {
    expect(await status(api(c.lecturer).post(`${A}/exams/${exam.id}/paper`, {}))).toBe(404);
    paper = await ok(api(setter).post(`${A}/exams/${exam.id}/paper`, {}));
    const P = `${A}/exam-papers/${paper.id}`;
    await ok(api(setter).put(`${P}/questions`, { questions: questions.map((q) => ({ questionId: q.id })) }));
    expect((await api(setter).post(`${P}/submit`)).body.message).toMatch(/assessment plan/);
    await ok(api(officer).patch(`${A}/exams/${exam.id}`, { componentId: component }));
    expect(await status(api(hod).get(P))).toBe(404);
    expect((await ok(api(officer).get(P))).questions).toBeUndefined();
    await ok(api(setter).post(`${P}/submit`));
    expect(await status(api(setter).patch(`${A}/exam-questions/${questions[0].id}`, { prompt: 'Changed' }))).toBe(409);
    await expect(db('bank_questions').where({ id: questions[0].id }).update({ prompt: 'Changed' })).rejects.toThrow(/cannot change/);
    await expect(db('quiz_questions').where({ question_id: questions[0].id }).del()).rejects.toThrow(/keeps its questions/);
    expect((await ok(api(hod).get(P))).questions).toHaveLength(2);
    // Even a past setter who also moderates is refused.
    await ok(api(officer).put(`${A}/exam-banks/${bank.id}/setters`, { userIds: [setter.id, officer.id] }));
    await ok(api(officer).put(`${A}/exam-banks/${bank.id}/setters`, { userIds: [setter.id] }));
    expect(await status(api(officer).post(`${P}/moderation`, { accept: true, note: 'Fine' }))).toBe(403);
    await ok(api(hod).post(`${P}/moderation`, { accept: false, note: 'Reword 1' }));
    await ok(api(setter).patch(`${A}/exam-questions/${questions[0].id}`, { prompt: 'Which one is an asset?' }));
    await ok(api(setter).post(`${P}/submit`));
    await ok(api(hod).post(`${P}/moderation`, { accept: true, note: 'Good' }));
    expect(await status(api(officer).patch(`${A}/exams/${exam.id}`, { componentId: null }))).toBe(409);
    expect(await status(api(officer).post(`${A}/exam-banks/${bank.id}/open-to-class`))).toBe(409);
  });
});

describe('sitting and marking', () => {
  let quizId; let attempt; const L = '/learning';
  const answer = (q) => (q.type === 'essay' ? 'Matching costs to income' : [0]);
  const sit = async (u) => { const t = await ok(api(u).post(`${L}/quizzes/${quizId}/attempts`, {})); await ok(api(u).put(`${L}/attempts/${t._id}/answers`, { answers: t.questions.map((q) => ({ questionId: q.questionId, response: answer(q) })) })); return t; };
  test('starts only in exam time, for a cleared student who is present', async () => {
    const [a, b, late] = c.learners;
    ({ quizId } = (await ok(api(a).get(`${A}/exams/mine`)))[0].online);
    const start = (u) => api(u).post(`${L}/quizzes/${quizId}/attempts`, {});
    expect((await start(a)).body.message).toMatch(/invigilator/);
    await moveExam(30, 90);
    await ok(api(c.other).post(`${A}/exams/${exam.id}/attendance`, { records: [a, b].map((s) => ({ studentId: s.studentId, attendance: 'present' })) }));
    expect((await start(a)).body.message).toMatch(/not open/);
    await moveExam(-10, 50);
    expect(await status(start(late))).toBe(409);
    await ok(api(officer).patch(`${A}/exams/${exam.id}/candidates/${b.studentId}`, { eligible: false, eligibilityNote: 'Check' }));
    expect(await status(start(b))).toBe(403);
    await db('exam_candidates').where({ exam_id: exam.id, student_id: b.studentId }).update({ eligible: true });
    attempt = await sit(a);
    expect(JSON.stringify(attempt)).not.toMatch(/"answer"|"explanation"/);
    expect((await ok(start(a)))._id).toBe(attempt._id);
    expect(await status(api(officer).patch(`${A}/exams/${exam.id}`, { endsAt: mins(80) }))).toBe(409);
  });
  test('a power cut: time is added, and an attempt handed in by the clock opens again', async () => {
    const [a, b] = c.learners;
    const P = `${A}/exam-papers/${paper.id}`;
    const ends = async () => (await db('quiz_attempts').where({ id: attempt._id }).first()).ends_at.getTime();
    const before = await ends();
    expect(await status(api(c.other).post(`${P}/extra-time`, { minutes: 10, reason: 'Power cut' }))).toBe(403);
    await ok(api(officer).post(`${P}/extra-time`, { minutes: 10, reason: 'Power cut' }));
    expect(await ends() - before).toBe(600_000);
    await ok(api(a).post(`${A}/exam-scripts/${attempt._id}/events`, { events: [{ event: 'left_page', at: mins(0) }] }));
    expect(await status(api(b).post(`${A}/exam-scripts/${attempt._id}/events`, { events: [{ event: 'left_page' }] }))).toBe(404);
    await db('quiz_attempts').where({ id: attempt._id }).update({ ends_at: mins(-2) });
    expect((await ok(api(a).get(`${L}/attempts/${attempt._id}`))).autoSubmitted).toBe(true);
    await ok(api(officer).post(`${P}/extra-time`, { minutes: 5, reason: 'Connection lost', studentIds: [a.studentId], reopen: true }));
    const watching = await ok(api(c.other).get(`${P}/scripts`));
    expect(watching.find((r) => r.student._id === a.studentId)).toMatchObject({ attempt: { status: 'in_progress', addresses: 1, timesLeftPage: 1, score: null } });
    const done = await ok(api(a).post(`${L}/attempts/${attempt._id}/submit`));
    expect(done).toMatchObject({ status: 'submitted', score: null });
    const events = (await ok(api(officer).get(`${A}/exam-scripts/${attempt._id}/log`))).map((e) => e.event);
    expect(events).toEqual(['started', 'saved', 'resumed', 'time_added', 'left_page', 'auto_submitted', 'reopened', 'submitted']);
    await expect(db('exam_attempt_events').del()).rejects.toThrow();
    await ok(api(b).post(`${L}/attempts/${(await sit(b))._id}/submit`));
  });
  test('marked without names after the exam, and released only through the gradebook', async () => {
    const P = `${A}/exam-papers/${paper.id}`;
    const S = `${A}/exam-scripts/${attempt._id}`;
    expect(await status(api(c.lecturer).get(`${P}/scripts`))).toBe(409);
    expect(await status(api(c.lecturer).get(S))).toBe(409);
    await moveExam(-200, -60);
    const scripts = await ok(api(c.lecturer).get(`${P}/scripts`));
    expect(scripts).toHaveLength(2);
    expect(JSON.stringify(scripts)).not.toMatch(/Learner/);
    for (const u of [setter, c.learners[0], c.other]) expect(await status(api(u).get(S))).toBe(404);
    const essay = questions[1].id;
    expect((await ok(api(c.lecturer).get(S))).questions.find((q) => q.questionId === essay).score).toBeNull();
    expect(await status(api(c.lecturer).put(S + '/marks', { marks: [{ questionId: essay, score: 9 }] }))).toBe(400);
    expect(await ok(api(c.lecturer).put(S + '/marks', { marks: [{ questionId: essay, score: 6 }] }))).toMatchObject({ score: 8, status: 'graded' });
    expect(await status(api(officer).post(`${P}/extra-time`, { minutes: 5, reason: 'x', studentIds: [c.learners[0].studentId], reopen: true }))).toBe(409);
    expect((await ok(api(c.learners[0]).get(`${L}/attempts/${attempt._id}`))).score).toBeNull();

    await ok(api(officer).post(`${A}/exams/${exam.id}/attendance`, { records: [{ studentId: c.learners[2].studentId, attendance: 'absent' }] }));
    const other = scripts.find((s) => s.attempt._id !== attempt._id).attempt._id;
    await ok(api(c.lecturer).put(`${A}/exam-scripts/${other}/marks`, { marks: [{ questionId: essay, score: 3 }] }));
    const { gradebook: g } = await ok(api(c.lecturer).post(`${A}/gradebooks/${gradebook.id}/sync`));
    const mark = (u) => g.students.find((s) => s.studentId === u.studentId).marks[0];
    expect([mark(c.learners[0]).score, mark(c.learners[1]).score, mark(c.learners[2]).state]).toEqual([40, 25, 'absent']);
    await ok(api(c.lecturer).post(`${A}/gradebooks/${gradebook.id}/submit`));
    expect(await status(api(c.lecturer).put(S + '/marks', { marks: [{ questionId: essay, score: 8 }] }))).toBe(409);
  });
  test('used questions can then go to the class lecturer', async () => {
    await ok(api(officer).post(`${A}/exam-banks/${bank.id}/open-to-class`));
    expect(await ok(api(c.lecturer).get(`/learning/question-banks/${bank.id}/questions`))).toHaveLength(2);
    expect(await status(api(setter).get(`${A}/exam-banks/${bank.id}/questions`))).toBe(404);
  });
  test('a draft cannot be withdrawn, and staff at another campus see no paper', async () => {
    const [campus] = await db('campuses').insert({ code: 'FAR', name: 'Far', status: 'active' }).returning('id');
    const away = await makeUser({ role: 'examinations_officer', scope: { campus_id: campus.id } });
    expect(await status(api(away).get(`${A}/exam-papers/${paper.id}`))).toBe(404);
    expect(await status(api(away).get(`${A}/exam-papers/${paper.id}/scripts`))).toBe(404);
    expect(await status(api(officer).post(`${A}/exam-papers/${paper.id}/withdraw`, { reason: 'x' }))).toBe(409);
  });
});
