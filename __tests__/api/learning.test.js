import { createHash } from 'crypto';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { makeClassroom, makeStudent } from './classroom.js';
import { api, at, db, expectOk, resetDb } from './helpers.js';
import { closeOverdueAttempts } from '../../src/services/quiz.service.js';
import { sendWorkReminders } from '../../src/services/progress.service.js';
import { markSource } from '../../src/services/markSource.service.js';

let c; let lecturer; let other; let learners; let a; let b; let d; let stranger;
const subject = (path) => `/learning/subjects/${c.subjectId}${path}`;
const marks = async (kind, id) => (await db('coursework_marks').where({ kind, item_id: id })).map((m) => [learners.findIndex((l) => l.studentId === m.student_id), m.state, m.score]).sort();

// Sends a file in pieces, the way the app does.
const sendFile = async (user, content, fileName = 'notes.txt') => {
  const u = expectOk(await api(user).post('/learning/uploads', { fileName, sizeBytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }));
  for (let i = 0; i < u.totalChunks; i += 1) {
    expectOk(await api(user).put(`/learning/uploads/${u.uploadId}/chunks/${i}`).set('Content-Type', 'application/octet-stream').send(content.subarray(i * u.chunkSize, (i + 1) * u.chunkSize)));
  }
  return expectOk(await api(user).post(`/learning/uploads/${u.uploadId}/finish`)).fileId;
};

beforeAll(async () => {
  await resetDb();
  c = await makeClassroom({ students: 3 });
  ({ lecturer, other, learners } = c);
  [a, b, d] = learners;
  stranger = await makeStudent('Stranger');
});
afterAll(() => db.destroy());

describe('files', () => {
  test('an upload can stop, resume and be checked, and a download can continue', async () => {
    const content = Buffer.from('a,b\n'.repeat(100_000)); // 400 KB, two pieces
    const u = expectOk(await api(lecturer).post('/learning/uploads', { fileName: '../data.csv', sizeBytes: content.length }));
    expect(u).toMatchObject({ totalChunks: 2, received: [] });
    const put = (user, i, part) => api(user).put(`/learning/uploads/${u.uploadId}/chunks/${i}`).set('Content-Type', 'application/octet-stream').send(part);
    expectOk(await put(lecturer, 1, content.subarray(u.chunkSize)));
    expect((await api(lecturer).post(`/learning/uploads/${u.uploadId}/finish`)).status).toBe(409);
    expect((await put(lecturer, 0, content.subarray(0, 10))).status).toBe(400);
    expect((await put(a, 0, content.subarray(0, u.chunkSize))).status).toBe(404);
    expect(expectOk(await api(lecturer).get(`/learning/uploads/${u.uploadId}`)).received).toEqual([1]);
    expectOk(await put(lecturer, 0, content.subarray(0, u.chunkSize)));
    const { fileId } = expectOk(await api(lecturer).post(`/learning/uploads/${u.uploadId}/finish`));
    expect(expectOk(await api(lecturer).post(`/learning/uploads/${u.uploadId}/finish`)).fileId).toBe(fileId);

    const m = expectOk(await api(lecturer).post(subject('/modules'), { title: 'Data', published: true }));
    expect((await api(other).post(`/learning/modules/${m.id}/materials`, { kind: 'note', title: 'x', body: 'x' })).status).toBe(403);
    expect((await api(a).get(`/learning/files/${fileId}`)).status).toBe(404);
    const material = expectOk(await api(lecturer).post(`/learning/modules/${m.id}/materials`, { kind: 'dataset', title: 'Sales', fileId, isRequired: false }));
    const res = await api(a).get(`/learning/files/${fileId}`);
    expect(res.text).toBe(content.toString());
    const part = await api(a).get(`/learning/files/${fileId}`).set('Range', 'bytes=399990-');
    expect([part.status, part.headers['content-range'], part.text.length]).toEqual([206, 'bytes 399990-399999/400000', 10]);
    expect((await api(a).get(`/learning/files/${fileId}`).set('Range', 'bytes=400000-')).status).toBe(416);
    expect((await api(a).get(`/learning/files/${fileId}`).set('If-None-Match', res.headers.etag)).status).toBe(304);
    expect((await api(stranger).get(`/learning/files/${fileId}`)).status).toBe(404);
    expectOk(await api(lecturer).delete(`/learning/materials/${material.id}`));
    expect((await api(a).get(`/learning/files/${fileId}`)).status).toBe(404);
    expect((await api(a).post('/learning/uploads', { fileName: 'big', sizeBytes: 900_000_000 })).status).toBe(413);
  });
});

describe('course pages', () => {
  test('open by date and in order, and only to registered students', async () => {
    const add = async (title, module, body) => {
      const m = expectOk(await api(lecturer).post(subject('/modules'), { title, published: true, ...module }));
      return [m, expectOk(await api(lecturer).post(`/learning/modules/${m.id}/materials`, { kind: 'note', title, body: 'Text', ...body }))];
    };
    const [, one] = await add('Week 1');
    const [, two] = await add('Week 2', { needsPrevious: true });
    const [late] = await add('Later', { releasesAt: at(5) });
    await add('Draft', { published: false });
    expect((await api(lecturer).post(`/learning/modules/${late.id}/materials`, { kind: 'link', title: 'x', url: 'javascript:alert(1)' })).status).toBe(400);
    const page = async (u) => expectOk(await api(u).get(subject('/page'))).modules;
    const view = (m) => m.map((x) => [x.title, x.locked, x.materials.length]);
    expect(view(await page(a)).slice(1)).toEqual([['Week 1', false, 1], ['Week 2', true, 0], ['Later', true, 0]]);
    expect(view(await page(lecturer)).slice(1).map((x) => x[0])).toContain('Draft');
    expect((await api(stranger).get(subject('/page'))).status).toBe(403);
    expect((await api(other).get(subject('/page'))).status).toBe(403);
    expect((await api(a).get(`/learning/materials/${two.id}`)).status).toBe(403);
    expect(expectOk(await api(a).get(`/learning/materials/${one.id}`)).body).toBe('Text');
    expectOk(await api(a).put(`/learning/materials/${one.id}/completion`, {}));
    expect((await page(a))[2]).toMatchObject({ title: 'Week 2', locked: false });
    expect((await page(b))[2]).toMatchObject({ locked: true });
    expect(expectOk(await api(a).get(subject('/progress/me')))).toMatchObject({ materialsCompleted: 1, materialsRequired: 3 });
  });
});

describe('assignments', () => {
  const set = async (body) => expectOk(await api(lecturer).post('/assignment/create-assignment', { title: 'Essay', subjectId: c.subjectId, dueDate: at(3), totalMarks: 20, ...body }));
  const hand = (u, id, body) => api(u).post('/submission/submit-assignment', { assignmentId: id, content: 'My work', ...body });

  test('late work loses marks, extensions excuse it, and a retry is harmless', async () => {
    const x = await set({ latePenaltyPerDay: 10, latePenaltyMax: 50, acceptsUntil: at(6), needsOriginality: true });
    expect((await hand(a, x._id)).status).toBe(400);
    const ref = '11111111-1111-4111-8111-111111111111';
    const s = expectOk(await hand(a, x._id, { originalityAccepted: true, clientRef: ref }));
    expect(expectOk(await hand(a, x._id, { originalityAccepted: true, clientRef: ref }))).toMatchObject({ _id: s._id, version: 1, alreadySaved: true });
    expect((await hand(a, x._id, { originalityAccepted: true })).status).toBe(409);
    expectOk(await hand(b, x._id, { originalityAccepted: true }));
    expectOk(await api(lecturer).post(`/learning/assignments/${x._id}/extensions`, { studentId: b.studentId, dueAt: at(5), reason: 'Hospital' }));
    await db('submissions').where({ assignment_id: x._id }).update({ submitted_at: at(4.5) });
    const grade = async (u) => expectOk(await api(lecturer).patch(`/submission/${(await db('submissions').where({ assignment_id: x._id, student_id: u.studentId }).first()).id}/grade`, { score: 10 }));
    expect(await grade(a)).toMatchObject({ rawScore: 10, penaltyPercent: 20, score: 8, isLate: true });
    expect(await grade(b)).toMatchObject({ penaltyPercent: 0, score: 10, isLate: false });
    expect((await api(lecturer).patch(`/learning/assignments/${x._id}`, { totalMarks: 50 })).status).toBe(409);
    expect(await marks('assignment', x._id)).toEqual([[0, 'graded', 8], [1, 'graded', 10], [2, 'not_submitted', null]]);
    const source = markSource('assignment');
    expect(await source.describe(db, x._id)).toMatchObject({ title: 'Essay', subjectId: c.subjectId, outOf: 20 });
    expect((await source.marks(db, x._id)).find((m) => m.studentId === d.studentId).score).toBeNull();
    await db('assignments').where({ id: x._id }).update({ due_date: at(-3), accepts_until: at(-1) });
    expect((await hand(d, x._id, { originalityAccepted: true })).status).toBe(409);
  });

  test('rubrics, held marks, and work sent back for improvement', async () => {
    const rubric = [{ key: 'idea', title: 'Idea', marks: 12 }, { key: 'text', title: 'Writing', marks: 8 }];
    expect((await api(lecturer).post('/assignment/create-assignment', { title: 'X', subjectId: c.subjectId, dueDate: at(3), totalMarks: 10, rubric })).status).toBe(400);
    const x = await set({ title: 'Report', rubric, holdMarks: true });
    const s = expectOk(await hand(a, x._id));
    const grade = (body) => api(lecturer).patch(`/submission/${s._id}/grade`, body);
    expect((await grade({ rubricScores: [{ key: 'idea', marks: 13 }, { key: 'text', marks: 1 }] })).status).toBe(400);
    expect((await grade({ rubricScores: [{ key: 'idea', marks: 3 }] })).status).toBe(400);
    expect(expectOk(await grade({ rubricScores: [{ key: 'idea', marks: 6 }, { key: 'text', marks: 5 }], feedback: 'Secret' }))).toMatchObject({ score: 11 });
    const mine = async () => (await api(a).get('/submission/me')).body.find((r) => r._id === s._id);
    expect(await mine()).toMatchObject({ status: 'submitted', score: null, feedback: null });
    expect(JSON.stringify((await api(a).get(`/learning/submissions/${s._id}/history`)).body)).not.toContain('Secret');

    expectOk(await api(lecturer).post(`/learning/submissions/${s._id}/return`, { feedback: 'Add sources', resubmitBy: at(8) }));
    expect(await mine()).toMatchObject({ status: 'returned', feedback: 'Add sources' });
    expect(await marks('assignment', x._id)).toContainEqual([0, 'not_submitted', null]);
    expect(expectOk(await api(a).patch(`/submission/${s._id}/resubmit`, { content: 'Better' }))).toMatchObject({ version: 2 });
    expectOk(await grade({ score: 18 }));
    expectOk(await api(lecturer).post(`/learning/assignments/${x._id}/release-marks`));
    expect(await mine()).toMatchObject({ status: 'graded', score: 18 });
    expect(expectOk(await api(a).get(`/learning/submissions/${s._id}/history`))).toMatchObject([{ content: 'My work' }, { content: 'Better', score: 18 }]);
    expect((await api(b).get(`/learning/submissions/${s._id}/history`)).status).toBe(403);
  });

  test('one member hands in for the group, and the mark reaches everyone in it', async () => {
    const save = (groups) => api(lecturer).put(subject('/groups'), { groups });
    expect((await save([{ name: 'G1', studentIds: [a.studentId] }, { name: 'G2', studentIds: [a.studentId] }])).status).toBe(400);
    expectOk(await save([{ name: 'G1', studentIds: [a.studentId, b.studentId] }]));
    const x = await set({ title: 'Project', isGroupWork: true });
    expect((await hand(d, x._id)).status).toBe(409);
    const s = expectOk(await hand(a, x._id));
    expectOk(await api(lecturer).patch(`/submission/${s._id}/grade`, { score: 15 }));
    expect(await marks('assignment', x._id)).toEqual([[0, 'graded', 15], [1, 'graded', 15], [2, 'not_submitted', null]]);
  });

  test('a file is private to its author, the lecturer and chosen reviewers', async () => {
    const x = await set({ title: 'Peer' });
    const fileId = await sendFile(a, Buffer.from('my essay'));
    expect((await hand(b, x._id, { fileId })).status).toBe(400); // someone else's file
    const s = expectOk(await hand(a, x._id, { fileId }));
    expect((await api(b).get(`/learning/files/${fileId}`)).status).toBe(404);
    expect((await api(lecturer).get(`/learning/files/${fileId}`)).status).toBe(200);
    expect((await api(lecturer).post(`/learning/assignments/${x._id}/peer-reviews`, { perStudent: 1, dueAt: at(4) })).status).toBe(409);
    expectOk(await hand(b, x._id));
    expectOk(await api(lecturer).post(`/learning/assignments/${x._id}/peer-reviews`, { perStudent: 1, dueAt: at(4) }));
    expect((await api(b).get(`/learning/files/${fileId}`)).status).toBe(200);
    const [todo] = expectOk(await api(b).get('/learning/peer-reviews/me'));
    expect(JSON.stringify(todo)).not.toContain(a.studentId);
    expect((await api(a).put(`/learning/peer-reviews/${todo.id}`, { comments: 'x' })).status).toBe(404);
    expectOk(await api(b).put(`/learning/peer-reviews/${todo.id}`, { rating: 4, comments: 'Clear' }));
    expect(expectOk(await api(a).get(`/learning/submissions/${s._id}/peer-reviews`))).toEqual([{ _id: todo.id, rating: 4, comments: 'Clear' }]);

    const f = expectOk(await api(lecturer).post('/learning/integrity-flags', { submissionId: s._id, concern: 'Copied?', similarityPercentage: 60 }));
    expect((await api(a).get(subject('/integrity-flags'))).status).toBe(403);
    expectOk(await api(lecturer).post(`/learning/integrity-flags/${f.id}/close`, { status: 'cleared', note: 'Quoted properly' }));
  });
});

describe('quizzes', () => {
  let bankId; let q;
  const find = (attempt, type) => attempt.questions.find((x) => x.type === type);
  const make = async (body, pick) => {
    const quiz = expectOk(await api(lecturer).post(subject('/quizzes'), { title: 'Quiz', closesAt: at(2), ...body }));
    expectOk(await api(lecturer).put(`/learning/quizzes/${quiz.id}/questions`, { questions: pick.map((i) => ({ questionId: q[i].id })) }));
    expectOk(await api(lecturer).post(`/learning/quizzes/${quiz.id}/publish`));
    return quiz.id;
  };
  const begin = (u, id, body = {}) => api(u).post(`/learning/quizzes/${id}/attempts`, body);

  test('a full paper: saved, marked by machine and by hand, answers shown only when allowed', async () => {
    expect((await api(a).get(subject('/question-banks'))).status).toBe(403);
    bankId = expectOk(await api(lecturer).post(subject('/question-banks'), { title: 'Bank' })).id;
    const add = (questions) => api(lecturer).post(`/learning/question-banks/${bankId}/questions`, { questions });
    expect((await add([{ type: 'multiple_choice', prompt: '?', options: ['x', 'y'], correct: [2] }])).status).toBe(400);
    q = expectOk(await add([
      { type: 'multiple_choice', prompt: '2+2', options: ['3', '4', '5'], correct: [1], marks: 2, difficulty: 'easy' },
      { type: 'true_false', prompt: 'Sky is blue', correct: true },
      { type: 'short_answer', prompt: 'Capital', accepted: ['Freetown'] },
      { type: 'matching', prompt: 'Match', pairs: [{ left: 'a', right: '1' }, { left: 'b', right: '2' }], extraRight: ['3'], marks: 2 },
      { type: 'essay', prompt: 'Discuss', marks: 4 },
    ]));
    const id = await make({ timeLimitMinutes: 30 }, [0, 1, 2, 3, 4]);
    expect((await begin(stranger, id)).status).toBe(403);
    const [t, again] = (await Promise.all([begin(a, id), begin(a, id)])).map(expectOk);
    expect(again._id).toBe(t._id); // a double tap on Start
    expect(JSON.stringify(t)).not.toMatch(/"answer"|explanation|Freetown/);
    const save = (answers, u = a) => api(u).put(`/learning/attempts/${t._id}/answers`, { answers });
    const match = find(t, 'matching');
    const right = (text) => match.right.find((r) => r.text === text).id;
    const all = [
      { questionId: q[0].id, response: [find(t, 'multiple_choice').options.find((o) => o.text === '4').id] }, { questionId: q[1].id, response: true }, { questionId: q[2].id, response: '  freetown ' },
      { questionId: match.questionId, response: [right('1'), right('3')] }, { questionId: q[4].id, response: 'Long text' }];
    expect((await save([{ questionId: q[1].id, response: 'yes' }])).status).toBe(400);
    expect((await save(all, b)).status).toBe(404);
    expectOk(await save(all)); expectOk(await save(all));

    // Editing the bank does not change a paper already given out.
    expectOk(await api(lecturer).patch(`/learning/questions/${q[1].id}`, { correct: false }));
    expect(expectOk(await api(lecturer).get(`/learning/questions/${q[1].id}/history`))).toMatchObject([{ version: 1, question: { answer: true } }]);
    expect(expectOk(await api(a).post(`/learning/attempts/${t._id}/submit`))).toMatchObject({ status: 'waiting_for_marking', score: null });
    expect((await save(all)).status).toBe(409);
    expect(await marks('quiz', id)).toContainEqual([0, 'to_grade', null]);
    expect((await api(lecturer).put(`/learning/attempts/${t._id}/marks`, { marks: [{ questionId: q[4].id, score: 5 }] })).status).toBe(400);
    expect(expectOk(await api(lecturer).put(`/learning/attempts/${t._id}/marks`, { marks: [{ questionId: q[4].id, score: 3, feedback: 'Good' }] }))).toMatchObject({ score: 8, maxScore: 10 });
    const seen = expectOk(await api(a).get(`/learning/attempts/${t._id}`));
    expect(seen).toMatchObject({ score: 8 });
    expect(JSON.stringify(seen)).not.toContain('"answer"');
    expect((await begin(a, id)).status).toBe(409);
    await db('quizzes').where({ id }).update({ closes_at: new Date() });
    expect(find(expectOk(await api(a).get(`/learning/attempts/${t._id}`)), 'true_false').answer).toBe(true);
    expect(await markSource('quiz').describe(db, id)).toMatchObject({ outOf: 10 });
  });

  test('time running out hands in what was saved, extra time is honoured, and the best attempt counts', async () => {
    const id = await make({ timeLimitMinutes: 10, maxAttempts: 2 }, [1]);
    expectOk(await api(lecturer).post(`/learning/quizzes/${id}/extensions`, { studentId: b.studentId, dueAt: at(3), extraMinutes: 20, reason: 'Access need' }));
    const t = expectOk(await begin(b, id));
    expect(t.secondsLeft).toBeGreaterThan(29 * 60);
    const save = (x, response) => api(b).put(`/learning/attempts/${x._id}/answers`, { answers: [{ questionId: q[1].id, response }] });
    expectOk(await save(t, false)); // the edited key is false
    await db('quiz_attempts').where({ id: t._id }).update({ ends_at: new Date(Date.now() - 60_000) });
    expect((await save(t, true)).body.message).toMatch(/Time is up/);
    expect(expectOk(await api(b).get(`/learning/attempts/${t._id}`))).toMatchObject({ autoSubmitted: true, score: 1 });
    const t2 = expectOk(await begin(b, id));
    expectOk(await save(t2, true));
    await db('quiz_attempts').where({ id: t2._id }).update({ ends_at: new Date(Date.now() - 60_000) });
    expect(await closeOverdueAttempts()).toBe(1);
    expect(await marks('quiz', id)).toContainEqual([1, 'graded', 1]);
  });

  test('examination papers stay out of every class view', async () => {
    const [bank] = await db('question_banks').insert({ subject_id: c.subjectId, title: 'Finals', purpose: 'exam', created_by: lecturer.id }).returning('id');
    const [quiz] = await db('quizzes').insert({ subject_id: c.subjectId, title: 'Final exam', purpose: 'exam', closes_at: at(1), published_at: at(-1), created_by: lecturer.id }).returning('id');
    await db('quiz_questions').insert({ quiz_id: quiz.id, question_id: q[2].id, position: 1, marks: 1 });
    expect(JSON.stringify((await api(lecturer).get(subject('/question-banks'))).body)).not.toContain('Finals');
    expect((await api(lecturer).get(`/learning/question-banks/${bank.id}/questions`)).status).toBe(404);
    expect((await api(lecturer).get(`/learning/quizzes/${quiz.id}`)).status).toBe(404);
    expect(JSON.stringify((await api(a).get(subject('/quizzes'))).body)).not.toContain('Final exam');
    expect((await begin(a, quiz.id)).status).toBe(404); // an exam needs an approved paper; examPaper.test.js sits one
    const paper = [{ questionId: q[2].id, type: q[2].type, prompt: 'P', marks: 1, answer: null }];
    const [{ id: attemptId }] = await db('quiz_attempts').insert({ quiz_id: quiz.id, student_id: a.studentId, number: 1, paper: JSON.stringify(paper), max_score: 1, ends_at: at(1) }).returning('id');
    const t = { _id: attemptId };
    const done = expectOk(await api(a).post(`/learning/attempts/${t._id}/submit`));
    expect(done).toMatchObject({ status: 'submitted', score: null });
    expect(done.questions[0]).not.toHaveProperty('score');
    expect((await api(lecturer).get(`/learning/attempts/${t._id}`)).status).toBe(404);
    expect(await marks('quiz', quiz.id)).toEqual([]);
  });
});

describe('talking', () => {
  test('announcements, questions, moderation and polls', async () => {
    const topic = (u, body) => api(u).post(subject('/topics'), { title: 'T', body: 'Text', ...body });
    expect((await topic(a, { kind: 'announcement' })).status).toBe(403);
    await db('notifications').del();
    expectOk(await topic(lecturer, { kind: 'announcement' }));
    expect(await db('notifications').where({ template: 'class_announcement' })).toHaveLength(3);
    const ref = '22222222-2222-4222-8222-222222222222';
    const t = expectOk(await topic(a, { kind: 'question', clientRef: ref }));
    expect(expectOk(await topic(a, { kind: 'question', clientRef: ref })).id).toBe(t.id);
    expectOk(await api(lecturer).patch(`/learning/topics/${t.id}`, { reviewPosts: true }));
    const p = expectOk(await api(b).post(`/learning/topics/${t.id}/posts`, { body: 'Try page 4' }));
    expect(expectOk(await api(a).get(`/learning/topics/${t.id}`)).posts).toHaveLength(0);
    expect((await api(a).put(`/learning/posts/${p.id}/moderation`, { status: 'visible' })).status).toBe(404);
    expectOk(await api(lecturer).put(`/learning/posts/${p.id}/moderation`, { status: 'visible' }));
    expect((await api(d).post(`/learning/posts/${p.id}/mark-answer`)).status).toBe(403);
    expectOk(await api(a).post(`/learning/posts/${p.id}/mark-answer`));
    expectOk(await api(d).post(`/learning/posts/${p.id}/reports`, { reason: 'Rude' }));
    expect(expectOk(await api(a).get(`/learning/topics/${t.id}`)).posts).toMatchObject([{ isAnswer: true }]);
    expect((await api(stranger).get(`/learning/topics/${t.id}`)).status).toBe(403);

    const poll = expectOk(await api(lecturer).post(subject('/polls'), { question: 'Extra class?', options: ['Yes', 'No'] }));
    expect((await api(a).put(`/learning/polls/${poll.id}/vote`, { choices: [0, 1] })).status).toBe(400);
    expect(expectOk(await api(a).put(`/learning/polls/${poll.id}/vote`, { choices: [0] })).results).toEqual([{ option: 'Yes', votes: 1 }, { option: 'No', votes: 0 }]);
    expect(expectOk(await api(b).get(subject('/polls')))[0]).toMatchObject({ votes: 1, results: null });
  });
});

describe('progress', () => {
  test('lists learners at risk and reminds each of them once', async () => {
    const risky = expectOk(await api(lecturer).get(subject('/progress?atRisk=true'))).students;
    expect(risky.find((s) => s.student._id === d.studentId).riskReasons).toMatchObject([{ reason: 'overdue_work' }]);
    expect((await api(a).get(subject('/progress'))).status).toBe(403);
    expect(expectOk(await api(a).get('/learning/home'))).toMatchObject({ subjects: [{ name: 'Accounting' }, { name: 'Economics' }] });
    expect(await sendWorkReminders()).toBeGreaterThan(0);
    expect(await sendWorkReminders()).toBe(0);
  });
});
