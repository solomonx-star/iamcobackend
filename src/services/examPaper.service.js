// Online exams: secret question banks, papers checked by a second person, extra time, scripts and their marks.
// Only a bank's setters read its questions. A moderator reads a paper once it is submitted. Students sit it
// through quiz.service.js, and their marks reach them only through the gradebook.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { audit } from './audit.service.js';
import { logAttempt } from './examSitting.service.js';
import { canMark, loadGradebook, scopeOf } from './gradebook.service.js';
import { registerMarkSource } from './markSource.service.js';
import { applyMarks, assertReady, attemptSummary, attemptView, closeOverdueAttempts, lockAttempt, questionRow, quizQuestions, reviseQuestion, versionsOf } from './quiz.service.js';
import { getSetting } from './settings.service.js';
import { learnerId, loadSubject, personName, scopeOfSubject, tellUser } from './subjectAccess.service.js';

const MINUTE = 60_000;
const MAX_EXTRA = 240;

// ---- Banks and their setters ----

const loadBank = async (conn, id, { lock = false } = {}) => {
  const b = await conn('question_banks').where({ id, purpose: 'exam' }).modify((q) => { if (lock) q.forUpdate(); }).first();
  if (!b) throw new HttpError(404, 'Question bank not found');
  return { ...b, scope: scopeOfSubject(await loadSubject(conn, b.subject_id)) };
};
const isSetter = (conn, actor, bankId) => conn('exam_bank_setters').where({ bank_id: bankId, user_id: actor.id }).whereNull('removed_at').first('user_id');
// A bank someone may not read looks the same as one that does not exist.
const bankForSetter = async (conn, actor, id, options) => {
  const b = await loadBank(conn, id, options);
  if (!(await isSetter(conn, actor, id))) throw new HttpError(404, 'Question bank not found');
  return b;
};
const settersOf = (conn, bankIds) => conn('exam_bank_setters as x').join('users as u', 'u.id', 'x.user_id').join('persons as p', 'p.id', 'u.person_id')
  .whereIn('x.bank_id', bankIds).whereNull('x.removed_at').orderBy('p.last_name').select('x.bank_id', 'x.user_id', conn.raw(`${personName()} as name`));

export const listExamBanks = async (actor, { subjectId }) => {
  const banks = await db('question_banks as b').join('subjects as s', 's.id', 'b.subject_id').where('b.purpose', 'exam').modify((q) => { if (subjectId) q.where('b.subject_id', subjectId); }).orderBy('b.title')
    .select('b.*', 's.name as subject_name', db.raw('(SELECT count(*) FROM bank_questions q WHERE q.bank_id = b.id AND q.retired_at IS NULL) AS questions'));
  const setters = await settersOf(db, banks.map((b) => b.id));
  const list = [];
  for (const b of banks) {
    const own = setters.filter((s) => s.bank_id === b.id);
    const mine = own.some((s) => s.user_id === actor.id);
    if (mine || can(actor, 'exam_papers.manage', scopeOfSubject(await loadSubject(db, b.subject_id)))) list.push({ ...out(b), setters: outAll(own), canReadQuestions: mine });
  }
  return list;
};
const saveSetters = async (trx, actor, bank, userIds) => {
  const before = await trx('exam_bank_setters').where({ bank_id: bank.id }).whereNull('removed_at').pluck('user_id');
  for (const id of userIds.filter((u) => !before.includes(u))) {
    const u = await trx('users').where({ id, status: 'active' }).whereIn('portal_role', ['lecturer', 'admin', 'super_admin']).first('person_id');
    if (!u) throw new HttpError(400, 'Setters must be active staff');
    if (await learnerId(trx, { personId: u.person_id }, bank.subject_id)) throw new HttpError(400, 'Someone who studies this subject cannot set its exam');
    await trx('exam_bank_setters').insert({ bank_id: bank.id, user_id: id, added_by: actor.id }).onConflict(['bank_id', 'user_id']).merge({ added_by: actor.id, added_at: trx.fn.now(), removed_at: null });
    await tellUser(trx, id, 'exam_setter', 'You are setting an exam', `You can now add questions to "${bank.title}". Keep them confidential.`);
  }
  await trx('exam_bank_setters').where({ bank_id: bank.id }).whereNull('removed_at').whereNotIn('user_id', userIds).update({ removed_at: trx.fn.now() });
  await audit(trx, actor, 'exam_bank.setters_set', 'question_bank', bank.id, { before, after: userIds });
};
export const createExamBank = (actor, { subjectId, title, setterIds }) => db.transaction(async (trx) => {
  assertCan(actor, 'exam_papers.manage', scopeOfSubject(await loadSubject(trx, subjectId)));
  const [b] = await trx('question_banks').insert({ subject_id: subjectId, purpose: 'exam', title, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'exam_bank.created', 'question_bank', b.id, { after: b });
  await saveSetters(trx, actor, b, setterIds);
  return { ...out(b), setters: outAll(await settersOf(trx, [b.id])) };
});
export const setSetters = (actor, id, userIds) => db.transaction(async (trx) => {
  const b = await loadBank(trx, id, { lock: true });
  assertCan(actor, 'exam_papers.manage', b.scope);
  await saveSetters(trx, actor, b, userIds);
  return outAll(await settersOf(trx, [id]));
});

// ---- Questions. The audit trail names them but never carries their text ----

export const listExamQuestions = async (actor, bankId, f) => {
  await bankForSetter(db, actor, bankId);
  await audit(db, actor, 'exam_bank.opened', 'question_bank', bankId);
  const q = db('bank_questions').where({ bank_id: bankId }).whereNull('retired_at').orderBy('created_at');
  for (const [k, col] of Object.entries({ topic: 'topic', type: 'type', difficulty: 'difficulty', learningOutcome: 'learning_outcome' })) if (f[k]) q.where(col, String(f[k]));
  return outAll(await q);
};
export const addExamQuestions = (actor, bankId, questions) => db.transaction(async (trx) => {
  await bankForSetter(trx, actor, bankId);
  const saved = await trx('bank_questions').insert(questions.map((q) => questionRow(bankId, q))).returning('*');
  await audit(trx, actor, 'exam_bank.questions_added', 'question_bank', bankId, { after: { questionIds: saved.map((q) => q.id) } });
  return outAll(saved);
});
const loadQuestion = async (conn, actor, id, { lock = false } = {}) => {
  const q = await conn('bank_questions').where({ id }).whereNull('retired_at').modify((x) => { if (lock) x.forUpdate(); }).first();
  if (!q || !(await isSetter(conn, actor, q.bank_id))) throw new HttpError(404, 'Question not found');
  await loadBank(conn, q.bank_id);
  return q;
};
const assertNotOnPaper = async (trx, questionId) => {
  const used = await trx('quiz_questions as z').join('exam_papers as p', 'p.quiz_id', 'z.quiz_id').join('exams as x', 'x.id', 'p.exam_id').where({ 'z.question_id': questionId, 'x.status': 'scheduled' })
    .whereNot('p.status', 'draft').whereRaw("x.ends_at + interval '4 hours' > now()").first('p.id');
  if (used) throw new HttpError(409, 'This question is on a paper already sent for checking. Return the paper to draft first');
};
export const updateExamQuestion = (actor, id, b) => db.transaction(async (trx) => {
  const before = await loadQuestion(trx, actor, id, { lock: true });
  await assertNotOnPaper(trx, id);
  const row = await reviseQuestion(trx, actor, before, b);
  await audit(trx, actor, 'exam_question.updated', 'bank_question', id, { after: { version: row.version } });
  return out(row);
});
export const examQuestionHistory = async (actor, id) => {
  await loadQuestion(db, actor, id);
  return versionsOf(db, id);
};
export const retireExamQuestion = (actor, id) => db.transaction(async (trx) => {
  await loadQuestion(trx, actor, id, { lock: true });
  await assertNotOnPaper(trx, id);
  if (await trx('quiz_questions as z').join('exam_papers as p', 'p.quiz_id', 'z.quiz_id').where({ 'z.question_id': id, 'p.status': 'draft' }).first('p.id')) throw new HttpError(409, 'Take the question off the draft paper first');
  await trx('bank_questions').where({ id }).update({ retired_at: trx.fn.now() });
  await audit(trx, actor, 'exam_question.retired', 'bank_question', id);
});

// An exam is over when the last candidate's time has ended and nobody is still writing.
const isOver = async (conn, examId) => {
  const { rows: [r] } = await conn.raw(`SELECT x.status = 'cancelled' OR (x.ends_at + make_interval(mins => coalesce((SELECT max(extra_minutes) FROM exam_candidates WHERE exam_id = x.id), 0)) < now()
      AND NOT EXISTS (SELECT 1 FROM exam_papers p JOIN quiz_attempts t ON t.quiz_id = p.quiz_id WHERE p.exam_id = x.id AND t.submitted_at IS NULL)) AS over FROM exams x WHERE x.id = ?`, [examId]);
  return r.over;
};
// Moves a whole bank to the subject's lecturers for class use. It cannot become secret again.
export const openToClass = (actor, id) => db.transaction(async (trx) => {
  const b = await loadBank(trx, id, { lock: true });
  assertCan(actor, 'exam_papers.manage', b.scope);
  const exams = await trx('exam_papers as p').join('exams as x', 'x.id', 'p.exam_id').whereExists(trx('quiz_questions as z').join('bank_questions as q', 'q.id', 'z.question_id').whereRaw('z.quiz_id = p.quiz_id').where('q.bank_id', id).select(trx.raw('1'))).select('x.id', 'x.title');
  for (const x of exams) if (!(await isOver(trx, x.id))) throw new HttpError(409, `${x.title} uses these questions and is not over`);
  await trx('question_banks').where({ id }).update({ purpose: 'class' });
  await audit(trx, actor, 'exam_bank.opened_to_class', 'question_bank', id, { before: { purpose: 'exam' }, after: { purpose: 'class' } });
});

// ---- Papers ----

const SETTINGS = ['instructions', 'timeLimitMinutes', 'shuffleQuestions', 'shuffleOptions', 'questionsPerAttempt', 'needsOriginality'];
const papers = (conn) => conn('exam_papers as p').join('exams as x', 'x.id', 'p.exam_id').join('quizzes as q', 'q.id', 'p.quiz_id')
  .select('p.*', 'x.title', 'x.starts_at', 'x.ends_at', 'x.status as exam_status', 'x.gradebook_id', 'x.component_id', 'q.subject_id', 'q.instructions', 'q.time_limit_minutes', 'q.shuffle_questions', 'q.shuffle_options',
    'q.questions_per_attempt', 'q.needs_originality');
const loadPaper = async (conn, actor, id, { lock = false } = {}) => {
  if (lock) await conn('exam_papers').where({ id }).forUpdate().first('id');
  const p = await papers(conn).where('p.id', id).first();
  if (!p) throw new HttpError(404, 'Exam paper not found');
  const g = await loadGradebook(conn, p.gradebook_id);
  const scope = scopeOf(g);
  const used = await conn('quiz_questions as z').join('bank_questions as q', 'q.id', 'z.question_id').where('z.quiz_id', p.quiz_id).distinct('q.bank_id').pluck('q.bank_id');
  const mine = await conn('exam_bank_setters as x').join('question_banks as b', 'b.id', 'x.bank_id').where({ 'x.user_id': actor.id, 'b.subject_id': p.subject_id }).select('x.bank_id', 'x.removed_at');
  const active = mine.filter((m) => !m.removed_at).map((m) => m.bank_id);
  const setter = used.length ? used.every((b) => active.includes(b)) : active.length > 0;
  const seen = mine.some((m) => used.includes(m.bank_id));
  return { p, g, scope, setter, manager: can(actor, 'exam_papers.manage', scope), moderator: p.status !== 'draft' && !seen && can(actor, 'exam_papers.moderate', scope) };
};
const draftFor = async (trx, actor, id, who) => {
  const r = await loadPaper(trx, actor, id, { lock: true });
  if (!who.some((w) => r[w])) throw new HttpError(404, 'Exam paper not found');
  if (r.p.status !== 'draft') throw new HttpError(409, 'This paper has been sent for checking and cannot change');
  return r;
};
const paperView = async (conn, actor, id) => {
  const { p, setter, manager, moderator } = await loadPaper(conn, actor, id);
  if (!setter && !manager && !moderator) throw new HttpError(404, 'Exam paper not found');
  const questions = await quizQuestions(conn, p.quiz_id);
  const readable = setter || moderator;
  if (readable) await audit(conn, actor, 'exam_paper.opened', 'exam_paper', id);
  return { ...out(p), questionCount: questions.length, canReadQuestions: readable, canModerate: moderator && p.status === 'submitted' && p.submitted_by !== actor.id, ...(readable ? { questions: outAll(questions) } : {}) };
};
export const getPaper = (actor, id) => db.transaction((trx) => paperView(trx, actor, id));

export const createPaper = (actor, examId, b) => db.transaction(async (trx) => {
  const x = await trx('exams').where({ id: examId }).forUpdate().first();
  const g = x && await loadGradebook(trx, x.gradebook_id);
  const setter = g && await trx('exam_bank_setters as s').join('question_banks as k', 'k.id', 's.bank_id').where({ 's.user_id': actor.id, 'k.subject_id': g.subject_id, 'k.purpose': 'exam' }).whereNull('s.removed_at').first('s.bank_id');
  if (!g || (!setter && !can(actor, 'exam_papers.manage', scopeOf(g)))) throw new HttpError(404, 'Exam not found');
  if (x.status === 'cancelled') throw new HttpError(409, 'This exam is cancelled');
  if (await trx('exam_papers').where({ exam_id: examId }).first('id')) throw new HttpError(409, 'This exam already has a paper');
  const [quiz] = await trx('quizzes').insert({ ...pick(b, SETTINGS), subject_id: g.subject_id, purpose: 'exam', title: x.title, opens_at: x.starts_at, closes_at: x.ends_at, max_attempts: 1, show_answers: 'never', created_by: actor.id }).returning('id');
  const [p] = await trx('exam_papers').insert({ ...pick(b, ['attendanceRequired']), exam_id: examId, quiz_id: quiz.id, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'exam_paper.created', 'exam_paper', p.id, { after: { examId, ...b } });
  return paperView(trx, actor, p.id);
});
export const updatePaper = (actor, id, b) => db.transaction(async (trx) => {
  const { p } = await draftFor(trx, actor, id, ['setter', 'manager']);
  const quiz = pick(b, SETTINGS);
  const paper = pick(b, ['attendanceRequired']);
  if (!Object.keys({ ...quiz, ...paper }).length) throw new HttpError(400, 'Nothing to update');
  if (Object.keys(quiz).length) await trx('quizzes').where({ id: p.quiz_id }).update(quiz);
  if (Object.keys(paper).length) await trx('exam_papers').where({ id }).update(paper);
  await audit(trx, actor, 'exam_paper.updated', 'exam_paper', id, { after: b });
  return paperView(trx, actor, id);
});
export const setPaperQuestions = (actor, id, list) => db.transaction(async (trx) => {
  const { p } = await draftFor(trx, actor, id, ['setter']);
  const ids = list.map((q) => q.questionId);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'A question appears twice');
  const known = await trx('bank_questions as q').join('question_banks as b', 'b.id', 'q.bank_id').join('exam_bank_setters as s', 's.bank_id', 'b.id')
    .where({ 'b.subject_id': p.subject_id, 'b.purpose': 'exam', 's.user_id': actor.id }).whereNull('s.removed_at').whereNull('q.retired_at').whereIn('q.id', ids).select('q.id', 'q.marks');
  if (known.length !== ids.length) throw new HttpError(400, 'A question is not in an exam bank you set for this subject');
  await trx('quiz_questions').where({ quiz_id: p.quiz_id }).del();
  if (ids.length) await trx('quiz_questions').insert(list.map((q, i) => ({ quiz_id: p.quiz_id, question_id: q.questionId, position: i + 1, marks: q.marks ?? known.find((k) => k.id === q.questionId).marks })));
  await audit(trx, actor, 'exam_paper.questions_set', 'exam_paper', id, { after: list });
  return paperView(trx, actor, id);
});
const assertBefore = (p) => {
  if (p.exam_status === 'cancelled') throw new HttpError(409, 'This exam is cancelled');
  if (p.starts_at <= new Date()) throw new HttpError(409, 'The exam has already started');
};
export const submitPaper = (actor, id) => db.transaction(async (trx) => {
  const { p } = await draftFor(trx, actor, id, ['setter']);
  assertBefore(p);
  if (!p.component_id) throw new HttpError(409, 'Link the exam to a part of the assessment plan first, so its marks have somewhere to go');
  if (p.time_limit_minutes * MINUTE > p.ends_at - p.starts_at) throw new HttpError(409, 'The time limit is longer than the exam');
  await assertReady(trx, { id: p.quiz_id, questions_per_attempt: p.questions_per_attempt });
  await trx('exam_papers').where({ id }).update({ status: 'submitted', submitted_by: actor.id, submitted_at: trx.fn.now(), moderated_by: null, moderated_at: null, moderation_note: null });
  await audit(trx, actor, 'exam_paper.submitted', 'exam_paper', id);
});
export const moderatePaper = (actor, id, { accept, note }) => db.transaction(async (trx) => {
  const { p, setter, moderator, scope } = await loadPaper(trx, actor, id, { lock: true });
  if (p.status === 'submitted' && !moderator && can(actor, 'exam_papers.moderate', scope)) throw new HttpError(403, 'Someone who did not set these questions must check the paper');
  if (!moderator) throw new HttpError(setter ? 403 : 404, setter ? 'Access denied' : 'Exam paper not found');
  if (p.submitted_by === actor.id) throw new HttpError(403, 'Someone else must check a paper you submitted');
  if (p.status !== 'submitted') throw new HttpError(409, 'This paper is already approved');
  const checked = { moderated_by: actor.id, moderated_at: trx.fn.now(), moderation_note: note };
  if (accept) {
    assertBefore(p);
    await trx('quizzes').where({ id: p.quiz_id }).update({ published_at: trx.fn.now(), opens_at: p.starts_at, closes_at: p.ends_at });
    await trx('exam_papers').where({ id }).update({ status: 'approved', ...checked });
    await trx('component_sources').insert({ component_id: p.component_id, source_type: 'exam', source_id: p.exam_id }).onConflict().ignore();
  } else await trx('exam_papers').where({ id }).update({ status: 'draft', ...checked });
  await audit(trx, actor, `exam_paper.${accept ? 'approved' : 'returned'}`, 'exam_paper', id, { after: { note } });
  await tellUser(trx, p.submitted_by, 'exam_paper_checked', `Exam paper ${accept ? 'approved' : 'returned'}`, `Your paper for ${p.title} was ${accept ? 'approved' : 'returned for changes'}. Sign in to read the note.`);
});
// Takes back a submitted or approved paper so that it can be corrected and checked again.
export const withdrawPaper = (actor, id, reason) => db.transaction(async (trx) => {
  const { p, setter, manager } = await loadPaper(trx, actor, id, { lock: true });
  if (!manager && !(setter && p.status === 'submitted')) throw new HttpError(404, 'Exam paper not found');
  if (p.status === 'draft') throw new HttpError(409, 'This paper is still a draft');
  assertBefore(p);
  await trx('quizzes').where({ id: p.quiz_id }).update({ published_at: null });
  await trx('exam_papers').where({ id }).update({ status: 'draft' });
  await trx('component_sources').where({ source_type: 'exam', source_id: p.exam_id }).del();
  await audit(trx, actor, 'exam_paper.withdrawn', 'exam_paper', id, { before: { status: p.status }, after: { reason } });
});

// ---- Used by the timetable ----

export const assertNotStarted = async (trx, exam, patch) => {
  const p = await trx('exam_papers').where({ exam_id: exam.id }).first();
  if (!p) return;
  if (patch.component_id !== undefined && patch.component_id !== exam.component_id && p.status === 'approved') throw new HttpError(409, 'The approved online paper already sends its marks to this part. Withdraw the paper first');
  if ((patch.starts_at || patch.ends_at) && await trx('quiz_attempts').where({ quiz_id: p.quiz_id }).first('id')) throw new HttpError(409, 'Students have started. Give them extra time instead');
};
export const moveDeadlines = async (trx, actor, exam, studentIds, minutes, reason) => {
  if (!minutes) return;
  const open = await trx('quiz_attempts as t').join('exam_papers as p', 'p.quiz_id', 't.quiz_id').where('p.exam_id', exam.id).whereIn('t.student_id', studentIds).whereNull('t.submitted_at').pluck('t.id');
  for (const id of open) {
    await trx('quiz_attempts').where({ id }).update({ ends_at: trx.raw('ends_at + make_interval(mins => ?)', [minutes]) });
    await logAttempt(trx, id, 'time_added', actor, { minutes, reason });
  }
};
export const myOnlineExams = async (studentId) => {
  const rows = await db('exam_papers as p').join('exams as x', 'x.id', 'p.exam_id').join('exam_candidates as k', 'k.exam_id', 'x.id').join('quizzes as q', 'q.id', 'p.quiz_id')
    .leftJoin('quiz_attempts as t', (j) => j.on('t.quiz_id', 'q.id').andOn('t.student_id', 'k.student_id')).where({ 'k.student_id': studentId, 'p.status': 'approved' })
    .select('x.id', 'q.id as quiz_id', 'q.instructions', 'q.time_limit_minutes', 'q.needs_originality', 'p.attendance_required', 't.id as attempt_id', 't.started_at', 't.ends_at', 't.submitted_at');
  const statement = rows.some((r) => r.needs_originality) ? await getSetting('learning.originality_statement') : null;
  return new Map(rows.map((r) => [r.id, {
    quizId: r.quiz_id, instructions: r.instructions, timeLimitMinutes: r.time_limit_minutes, attendanceRequired: r.attendance_required, originalityStatement: r.needs_originality ? statement : null,
    attempt: r.attempt_id ? { id: r.attempt_id, startedAt: r.started_at, endsAt: r.ends_at, submittedAt: r.submitted_at } : null,
  }]));
};

// ---- On the day ----

// For a power cut or a lost connection: more time for everyone or for some, or an attempt opened again.
export const giveTime = (actor, id, { studentIds, minutes, reason, reopen = false }) => db.transaction(async (trx) => {
  const { p, g, scope } = await loadPaper(trx, actor, id);
  assertCan(actor, 'exams.manage', scope);
  if (p.status !== 'approved' || p.exam_status !== 'scheduled') throw new HttpError(409, 'This paper is not in use');
  if (g.status !== 'open') throw new HttpError(409, 'The marks for this exam have been submitted');
  const candidates = await trx('exam_candidates').where({ exam_id: p.exam_id, eligible: true }).modify((q) => { if (studentIds) q.whereIn('student_id', studentIds); }).forUpdate();
  if (studentIds && candidates.length !== new Set(studentIds).size) throw new HttpError(404, 'A student is not a candidate for this exam');
  const ids = candidates.map((k) => k.student_id);
  if (reopen) {
    if (!studentIds) throw new HttpError(400, 'Name the students whose attempts to open again');
    const attempts = await trx('quiz_attempts').where({ quiz_id: p.quiz_id }).whereIn('student_id', ids).whereNotNull('submitted_at').forUpdate();
    if (attempts.length !== ids.length) throw new HttpError(409, 'A student has nothing handed in to open again');
    if (await trx('exam_attempt_events').whereIn('attempt_id', attempts.map((t) => t.id)).where({ event: 'marked' }).first('id')) throw new HttpError(409, 'Marking has started on one of these');
    if (await trx('quiz_questions as z').join('bank_questions as q', 'q.id', 'z.question_id').join('question_banks as b', 'b.id', 'q.bank_id').where({ 'z.quiz_id': p.quiz_id, 'b.purpose': 'class' }).first('q.id')) throw new HttpError(409, 'These questions are no longer secret');
    for (const t of attempts) {
      await trx('quiz_attempts').where({ id: t.id }).update({ submitted_at: null, auto_submitted: false, score: null, graded_at: null, ends_at: new Date(Date.now() + minutes * MINUTE) });
      await logAttempt(trx, t.id, 'reopened', actor, { minutes, reason, submittedAt: t.submitted_at });
    }
  } else {
    if (candidates.some((k) => k.extra_minutes + minutes > MAX_EXTRA)) throw new HttpError(409, `Extra time cannot pass ${MAX_EXTRA} minutes in total`);
    await trx('exam_candidates').where({ exam_id: p.exam_id }).whereIn('student_id', ids).increment('extra_minutes', minutes);
    await moveDeadlines(trx, actor, { id: p.exam_id }, ids, minutes, reason);
  }
  await audit(trx, actor, reopen ? 'exam_attempt.reopened' : 'exam.time_added', 'exam', p.exam_id, { after: { studentIds: ids, minutes, reason } });
  return { students: ids.length };
});
// What the student's own device noticed. It is a hint for the invigilator, not proof of anything.
export const reportEvents = (actor, attemptId, events) => db.transaction(async (trx) => {
  const t = await trx('quiz_attempts as t').join('quizzes as q', 'q.id', 't.quiz_id').join('students as s', 's.id', 't.student_id').where({ 't.id': attemptId, 'q.purpose': 'exam', 's.person_id': actor.personId }).first('t.submitted_at');
  if (!t) throw new HttpError(404, 'Attempt not found');
  if (t.submitted_at) throw new HttpError(409, 'This attempt is already handed in');
  for (const e of events) await logAttempt(trx, attemptId, e.event, actor, null, e.at ?? null);
});

// ---- Scripts and marking ----

const scriptNumber = (id) => id.slice(0, 8).toUpperCase();
export const listScripts = async (actor, id) => {
  await closeOverdueAttempts();
  const { p, g, scope } = await loadPaper(db, actor, id);
  const office = ['exams.manage', 'exams.read'].some((x) => can(actor, x, scope));
  const rooms = office ? [] : await db('exam_sittings as s').join('exam_invigilators as i', 'i.sitting_id', 's.id').where({ 's.exam_id': p.exam_id, 'i.user_id': actor.id }).pluck('s.id');
  if (office || (rooms.length && !(await isOver(db, p.exam_id)))) {
    const rows = await db('exam_candidates as k').join('students as st', 'st.id', 'k.student_id').join('persons as p', 'p.id', 'st.person_id')
      .leftJoin('quiz_attempts as t', (j) => j.on('t.student_id', 'k.student_id').andOn('t.quiz_id', db.raw('?', [p.quiz_id]))).where('k.exam_id', p.exam_id).modify((q) => { if (!office) q.whereIn('k.sitting_id', rooms); })
      .orderBy(['p.last_name', 'p.first_name']).select('k.student_id', 'k.attendance', 'k.eligible', 'k.extra_minutes', 'st.student_number', db.raw(`${personName()} as name`), 't.id', 't.number', 't.started_at', 't.ends_at', 't.submitted_at', 't.auto_submitted', 't.graded_at', 't.score', 't.max_score');
    const activity = new Map((await db('exam_attempt_events').whereIn('attempt_id', rows.map((r) => r.id).filter(Boolean)).groupBy('attempt_id')
      .select('attempt_id', db.raw("max(at) FILTER (WHERE event = 'saved') AS last_saved_at, count(DISTINCT ip) FILTER (WHERE event IN ('started','resumed','saved','submitted')) AS addresses, count(*) FILTER (WHERE event = 'left_page') AS times_left_page"))).map(({ attempt_id: a, ...v }) => [a, out(v)]));
    return rows.map((r) => ({
      student: { _id: r.student_id, fullName: r.name, registrationNumber: r.student_number }, attendance: r.attendance, eligible: r.eligible, extraMinutes: r.extra_minutes,
      attempt: r.id ? { ...attemptSummary(r), ...(office ? { scriptNumber: scriptNumber(r.id) } : { score: null }), ...activity.get(r.id) } : null,
    }));
  }
  if (!(await canMark(db, actor, g))) throw new HttpError(404, 'Exam paper not found');
  if (!(await isOver(db, p.exam_id))) throw new HttpError(409, 'Scripts open for marking once the exam is over for everyone');
  return (await db('quiz_attempts').where({ quiz_id: p.quiz_id }).orderBy('id')).map((t) => ({ attempt: { ...attemptSummary(t), scriptNumber: scriptNumber(t.id) } }));
};
const loadScript = async (conn, id) => {
  const t = await conn('quiz_attempts').where({ id }).first();
  const quiz = t && await conn('quizzes').where({ id: t.quiz_id, purpose: 'exam' }).first();
  const x = quiz && await conn('exam_papers as p').join('exams as x', 'x.id', 'p.exam_id').where('p.quiz_id', quiz.id).first('x.id', 'x.gradebook_id');
  if (!x) throw new HttpError(404, 'Script not found');
  return { t, quiz, examId: x.id, g: await loadGradebook(conn, x.gradebook_id) };
};
const scriptToMark = async (conn, actor, id) => {
  const s = await loadScript(conn, id);
  if (!(await canMark(conn, actor, s.g))) throw new HttpError(404, 'Script not found');
  if (!(await isOver(conn, s.examId))) throw new HttpError(409, 'Scripts open for marking once the exam is over for everyone');
  return s;
};
const scriptView = async (conn, t, quiz) => ({ ...await attemptView(conn, t, quiz, { staff: true }), scriptNumber: scriptNumber(t.id) });
export const getScript = async (actor, id) => {
  await closeOverdueAttempts();
  const { t, quiz } = await scriptToMark(db, actor, id);
  await audit(db, actor, 'exam_script.opened', 'quiz_attempt', id);
  return scriptView(db, t, quiz);
};
export const scriptFile = async (actor, id, fileId) => {
  await scriptToMark(db, actor, id);
  if (!(await db('quiz_answers').where({ attempt_id: id, file_id: fileId }).first('file_id'))) throw new HttpError(404, 'File not found');
  return fileId;
};
export const markScript = (actor, id, b) => db.transaction(async (trx) => {
  await lockAttempt(trx, id);
  const { t, quiz, g } = await scriptToMark(trx, actor, id);
  const { status } = await trx('gradebooks').where({ id: g.id }).forShare().first('status');
  if (status !== 'open') throw new HttpError(409, 'These marks have been submitted. Request a change in the gradebook instead');
  const { row } = await applyMarks(trx, actor, t, b);
  await logAttempt(trx, id, 'marked', actor, { marks: b.marks.map(({ questionId, score }) => ({ questionId, score })) });
  return scriptView(trx, row, quiz);
});
export const scriptLog = async (actor, id) => {
  const { g } = await loadScript(db, id);
  if (!['exams.manage', 'exams.read'].some((x) => can(actor, x, scopeOf(g)))) throw new HttpError(404, 'Script not found');
  return outAll(await db('exam_attempt_events').where({ attempt_id: id }).orderBy('id'));
};

registerMarkSource('exam', {
  describe: async (conn, examId) => {
    const r = await conn('exam_papers as p').join('exams as x', 'x.id', 'p.exam_id').join('gradebooks as g', 'g.id', 'x.gradebook_id').join('subjects as s', 's.id', 'g.subject_id').join('quizzes as q', 'q.id', 'p.quiz_id')
      .where({ 'x.id': examId, 'p.status': 'approved' }).first('x.title', 'g.subject_id', 's.offering_id', 'g.term_id', 'q.id as quiz_id', 'q.questions_per_attempt');
    if (!r) return null;
    const marks = await conn('quiz_questions').where({ quiz_id: r.quiz_id }).orderBy('position').limit(r.questions_per_attempt ?? 500).pluck('marks');
    return { title: r.title, subjectId: r.subject_id, offeringId: r.offering_id, termId: r.term_id, outOf: marks.reduce((a, b) => a + b, 0) };
  },
  marks: async (conn, examId) => (await conn('quiz_attempts as t').join('exam_papers as p', 'p.quiz_id', 't.quiz_id').where('p.exam_id', examId).select('t.student_id', 't.score', 't.graded_at'))
    .map((t) => ({ studentId: t.student_id, score: t.graded_at ? t.score : null })),
});
