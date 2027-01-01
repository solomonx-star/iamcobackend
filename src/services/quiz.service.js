// Class quizzes and their question banks. Rows with purpose 'exam' belong to the examinations module:
// students sit them through the attempt functions here, and everything else treats them as not found.
import { randomInt } from 'crypto';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { audit } from './audit.service.js';
import { assertModule } from './coursePage.service.js';
import { examSitting, logAttempt } from './examSitting.service.js';
import { assertOwnFile } from './learningFile.service.js';
import { getSetting } from './settings.service.js';
import { enterAsLearner, enterAsReader, enterAsTeacher, enterSubject, personName, tellLearners, tellStudent, when } from './subjectAccess.service.js';

const GRACE = 30_000; // for the last answers to arrive over a slow connection
const MANUAL = ['essay', 'file'];
const shuffled = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};
const plain = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const round = (n) => Math.round(n * 100) / 100;

// ---- Question banks ----

const loadBank = async (conn, id) => {
  const b = await conn('question_banks').where({ id, purpose: 'class' }).first();
  if (!b) throw new HttpError(404, 'Question bank not found');
  return b;
};
export const listBanks = async (actor, subjectId) => {
  await enterAsTeacher(db, actor, subjectId);
  return outAll(await db('question_banks as b').where({ 'b.subject_id': subjectId, 'b.purpose': 'class' }).orderBy('b.title')
    .select('b.*', db.raw('(SELECT count(*) FROM bank_questions q WHERE q.bank_id = b.id AND q.retired_at IS NULL) AS questions')));
};
export const createBank = (actor, subjectId, { title }) => db.transaction(async (trx) => {
  await enterAsTeacher(trx, actor, subjectId);
  const [b] = await trx('question_banks').insert({ subject_id: subjectId, title, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'question_bank.created', 'question_bank', b.id, { after: b });
  return out(b);
});

const texts = (v, min, max) => Array.isArray(v) && v.length >= min && v.length <= max && v.every((x) => typeof x === 'string' && x.trim() && x.length <= 2000);
// Checks a question and returns its stored content and answer.
export const questionShape = (q) => {
  const bad = (m) => { throw new HttpError(400, m); };
  switch (q.type) {
    case 'multiple_choice': {
      if (!texts(q.options, 2, 12)) bad('Give 2 to 12 options');
      const right = q.correct;
      if (!Array.isArray(right) || !right.length || new Set(right).size !== right.length || right.some((i) => !Number.isInteger(i) || i < 0 || i >= q.options.length)) bad('correct must list the positions of the right options, counting from 0');
      return [{ options: q.options, allowsMany: right.length > 1 }, right];
    }
    case 'true_false':
      if (typeof q.correct !== 'boolean') bad('correct must be true or false');
      return [{}, q.correct];
    case 'short_answer': // without accepted answers a lecturer marks it
      if (q.accepted !== undefined && q.accepted !== null && !texts(q.accepted, 1, 30)) bad('accepted must be a list of answers');
      return [{}, q.accepted ?? null];
    case 'matching':
      if (!Array.isArray(q.pairs) || q.pairs.length < 2 || q.pairs.length > 20 || q.pairs.some((p) => !texts([p?.left, p?.right], 2, 2))) bad('Give 2 to 20 pairs, each with left and right');
      if (q.extraRight !== undefined && !texts(q.extraRight, 0, 10)) bad('extraRight must be a list of wrong choices');
      return [{ left: q.pairs.map((p) => p.left), extraRight: q.extraRight ?? [] }, q.pairs.map((p) => p.right)];
    default: return [{}, null];
  }
};
const stored = (q) => questionShape(q).map((v) => (v === null ? null : JSON.stringify(v)));
export const questionRow = (bankId, q) => {
  const [content, answer] = stored(q);
  return { ...pick(q, ['type', 'prompt', 'explanation', 'topic', 'difficulty', 'learningOutcome', 'marks']), bank_id: bankId, content, answer };
};
// Keeps the old wording in the version history and saves the new one.
export const reviseQuestion = async (trx, actor, before, b) => {
  const patch = pick(b, ['prompt', 'explanation', 'topic', 'difficulty', 'learningOutcome', 'marks']);
  if (['options', 'correct', 'accepted', 'pairs', 'extraRight'].some((k) => b[k] !== undefined)) [patch.content, patch.answer] = stored({ ...b, type: before.type });
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  await trx('bank_question_versions').insert({ question_id: before.id, version: before.version, snapshot: JSON.stringify(before), replaced_by: actor.id });
  const [row] = await trx('bank_questions').where({ id: before.id }).update({ ...patch, version: before.version + 1 }).returning('*');
  return row;
};
export const versionsOf = async (conn, id) => (await conn('bank_question_versions').where({ question_id: id }).orderBy('version', 'desc'))
  .map((v) => ({ version: v.version, replacedBy: v.replaced_by, replacedAt: v.replaced_at, question: out(v.snapshot) }));

export const listQuestions = async (actor, bankId, { topic, type, difficulty }) => {
  await enterAsTeacher(db, actor, (await loadBank(db, bankId)).subject_id);
  const q = db('bank_questions').where({ bank_id: bankId }).whereNull('retired_at').orderBy('created_at');
  if (topic) q.where({ topic });
  if (type) q.where({ type });
  if (difficulty) q.where({ difficulty });
  return outAll(await q);
};
export const addQuestions = (actor, bankId, questions) => db.transaction(async (trx) => {
  await enterAsTeacher(trx, actor, (await loadBank(trx, bankId)).subject_id);
  const saved = await trx('bank_questions').insert(questions.map((q) => questionRow(bankId, q))).returning('*');
  await audit(trx, actor, 'question_bank.questions_added', 'question_bank', bankId, { after: { count: saved.length } });
  return outAll(saved);
});
const loadQuestion = async (trx, actor, id) => {
  const q = await trx('bank_questions').where({ id }).whereNull('retired_at').forUpdate().first();
  if (!q) throw new HttpError(404, 'Question not found');
  await enterAsTeacher(trx, actor, (await loadBank(trx, q.bank_id)).subject_id);
  return q;
};
// Learners who already started keep the question as it was.
export const updateQuestion = (actor, id, b) => db.transaction(async (trx) => {
  const before = await loadQuestion(trx, actor, id);
  const row = await reviseQuestion(trx, actor, before, b);
  await audit(trx, actor, 'question.updated', 'bank_question', id, { before, after: row });
  return out(row);
});
export const questionHistory = async (actor, id) => {
  const q = await db('bank_questions').where({ id }).first();
  if (!q) throw new HttpError(404, 'Question not found');
  await enterAsTeacher(db, actor, (await loadBank(db, q.bank_id)).subject_id);
  return versionsOf(db, id);
};
export const retireQuestion = (actor, id) => db.transaction(async (trx) => {
  await loadQuestion(trx, actor, id);
  await trx('bank_questions').where({ id }).update({ retired_at: trx.fn.now() });
  await audit(trx, actor, 'question.retired', 'bank_question', id);
});

// ---- Quizzes ----

const QUIZ = ['moduleId', 'title', 'instructions', 'opensAt', 'closesAt', 'timeLimitMinutes', 'maxAttempts', 'attemptPolicy', 'shuffleQuestions', 'shuffleOptions', 'questionsPerAttempt',
  'showAnswers', 'needsOriginality'];
const loadQuiz = async (conn, id, { lock, sitting } = {}) => {
  const q = conn('quizzes').where({ id, ...(sitting ? {} : { purpose: 'class' }) }).whereNull('cancelled_at').first();
  const quiz = await (lock ? q.forUpdate() : q);
  if (!quiz) throw new HttpError(404, 'Quiz not found');
  return quiz;
};
export const quizQuestions = (conn, quizId) => conn('quiz_questions as z').join('bank_questions as q', 'q.id', 'z.question_id').where('z.quiz_id', quizId).orderBy('z.position')
  .select('q.*', 'z.marks', 'z.position');

export const saveQuiz = (actor, { subjectId, id }, body) => db.transaction(async (trx) => {
  const before = id && await loadQuiz(trx, id, { lock: true });
  await enterAsTeacher(trx, actor, before?.subject_id ?? subjectId);
  const patch = pick(body, QUIZ);
  if (before && !Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  await assertModule(trx, before?.subject_id ?? subjectId, patch.module_id);
  const after = { ...before, ...patch };
  if (after.opens_at && new Date(after.closes_at) <= new Date(after.opens_at)) throw new HttpError(400, 'The closing time must be after the opening time');
  if (before?.published_at) {
    const started = await trx('quiz_attempts').where({ quiz_id: id }).first('id');
    const fixed = ['questions_per_attempt', 'attempt_policy'].filter((k) => patch[k] !== undefined && patch[k] !== before[k]);
    if (started && fixed.length) throw new HttpError(409, 'Students have started, so how the quiz is drawn and counted cannot change');
    await assertReady(trx, after);
  }
  if (patch.closes_at) patch.reminded_at = null;
  const [row] = before ? await trx('quizzes').where({ id }).update(patch).returning('*') : await trx('quizzes').insert({ ...patch, subject_id: subjectId, created_by: actor.id }).returning('*');
  await audit(trx, actor, `quiz.${before ? 'updated' : 'created'}`, 'quiz', row.id, { before, after: row });
  if (before?.published_at && +before.closes_at !== +row.closes_at) await tellLearners(trx, row.subject_id, 'quiz_changed', `${row.title}: closing time changed`, `The quiz now closes on ${when(row.closes_at)}.`);
  return out(row);
});
export const setQuizQuestions = (actor, id, list) => db.transaction(async (trx) => {
  const quiz = await loadQuiz(trx, id, { lock: true });
  await enterAsTeacher(trx, actor, quiz.subject_id);
  if (quiz.published_at) throw new HttpError(409, 'A published quiz keeps its questions');
  const ids = list.map((q) => q.questionId);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'A question appears twice');
  const known = await trx('bank_questions as q').join('question_banks as b', 'b.id', 'q.bank_id').where({ 'b.subject_id': quiz.subject_id, 'b.purpose': 'class' }).whereNull('q.retired_at').whereIn('q.id', ids).select('q.id', 'q.marks');
  if (known.length !== ids.length) throw new HttpError(400, "A question is not in this subject's banks");
  await trx('quiz_questions').where({ quiz_id: id }).del();
  if (ids.length) await trx('quiz_questions').insert(list.map((q, i) => ({ quiz_id: id, question_id: q.questionId, position: i + 1, marks: q.marks ?? known.find((k) => k.id === q.questionId).marks })));
  await audit(trx, actor, 'quiz.questions_set', 'quiz', id, { after: list });
});
export const assertReady = async (trx, quiz) => {
  const list = await quizQuestions(trx, quiz.id);
  if (!list.length) throw new HttpError(409, 'Add questions first');
  if (quiz.questions_per_attempt) {
    if (quiz.questions_per_attempt > list.length) throw new HttpError(409, `The quiz has only ${list.length} questions`);
    if (quiz.questions_per_attempt < list.length && new Set(list.map((q) => q.marks)).size > 1) throw new HttpError(409, 'When questions are drawn at random, all must carry the same marks');
  }
};
export const publishQuiz = (actor, id) => db.transaction(async (trx) => {
  const quiz = await loadQuiz(trx, id, { lock: true });
  const s = await enterAsTeacher(trx, actor, quiz.subject_id);
  if (quiz.published_at) return out(quiz);
  if (quiz.closes_at <= new Date()) throw new HttpError(409, 'The closing time has passed');
  await assertReady(trx, quiz);
  const [row] = await trx('quizzes').where({ id }).update({ published_at: trx.fn.now() }).returning('*');
  await audit(trx, actor, 'quiz.published', 'quiz', id);
  await tellLearners(trx, quiz.subject_id, 'quiz_set', `${s.name}: new quiz`, `${quiz.title} ${quiz.opens_at > new Date() ? `opens on ${when(quiz.opens_at)} and ` : ''}closes on ${when(quiz.closes_at)}.`);
  return out(row);
});
export const cancelQuiz = (actor, id, reason) => db.transaction(async (trx) => {
  const quiz = await loadQuiz(trx, id, { lock: true });
  await enterAsTeacher(trx, actor, quiz.subject_id);
  await trx('quizzes').where({ id }).update({ cancelled_at: trx.fn.now() });
  await audit(trx, actor, 'quiz.cancelled', 'quiz', id, { after: { reason } });
  if (quiz.published_at) await tellLearners(trx, quiz.subject_id, 'quiz_cancelled', `${quiz.title} is cancelled`, `Reason: ${reason}`);
});

const closesFor = async (conn, quiz, studentId) => {
  const e = await conn('work_extensions').where({ quiz_id: quiz.id, student_id: studentId }).first();
  return { closes: e && e.due_at > quiz.closes_at ? e.due_at : quiz.closes_at, extra: e?.extra_minutes ?? 0 };
};
export const listQuizzes = async (actor, subjectId) => {
  const { reader, studentId } = await enterSubject(db, actor, subjectId);
  const list = await db('quizzes').where({ subject_id: subjectId, purpose: 'class' }).whereNull('cancelled_at').orderBy('closes_at').modify((q) => { if (!reader) q.whereNotNull('published_at'); });
  if (!studentId) return outAll(list);
  const attempts = await db('quiz_attempts').where({ student_id: studentId }).whereIn('quiz_id', list.map((q) => q.id));
  return Promise.all(list.map(async (q) => ({ ...out(q), myClosesAt: (await closesFor(db, q, studentId)).closes, attemptsUsed: attempts.filter((t) => t.quiz_id === q.id).length })));
};
export const getQuiz = async (actor, id) => {
  const quiz = await loadQuiz(db, id);
  const { reader, teacher, studentId } = await enterSubject(db, actor, quiz.subject_id);
  if (!reader && !quiz.published_at) throw new HttpError(404, 'Quiz not found');
  const view = out(quiz);
  if (quiz.needs_originality) view.originalityStatement = await getSetting('learning.originality_statement');
  if (teacher) view.questions = outAll(await quizQuestions(db, id));
  if (studentId) {
    view.myClosesAt = (await closesFor(db, quiz, studentId)).closes;
    view.myAttempts = (await db('quiz_attempts').where({ quiz_id: id, student_id: studentId }).orderBy('number')).map(attemptSummary);
  }
  return view;
};

// ---- Attempts ----

export const attemptSummary = (t) => ({
  _id: t.id, number: t.number, startedAt: t.started_at, endsAt: t.ends_at, submittedAt: t.submitted_at, autoSubmitted: t.auto_submitted,
  status: !t.submitted_at ? 'in_progress' : t.graded_at ? 'graded' : 'waiting_for_marking', score: t.graded_at ? t.score : null, maxScore: t.max_score,
});
// Fixes the learner's own copy of the questions: which ones, in what order, with options shuffled.
export const makePaper = (quiz, questions) => {
  const drawn = quiz.questions_per_attempt ? shuffled(questions).slice(0, quiz.questions_per_attempt).sort((a, b) => a.position - b.position) : questions;
  return (quiz.shuffle_questions ? shuffled(drawn) : drawn).map((q) => {
    const item = { questionId: q.id, type: q.type, prompt: q.prompt, marks: q.marks, explanation: q.explanation, answer: q.answer };
    if (q.type === 'multiple_choice') {
      const options = q.content.options.map((text, i) => ({ id: i, text }));
      Object.assign(item, { allowsMany: q.content.allowsMany, options: quiz.shuffle_options ? shuffled(options) : options });
    }
    if (q.type === 'matching') {
      // Ids follow the shuffled order, so they say nothing about which choice belongs where.
      const right = shuffled([...new Set([...q.answer, ...q.content.extraRight])]).map((text, id) => ({ id, text }));
      Object.assign(item, { left: q.content.left, right, answer: q.answer.map((text) => right.find((r) => r.text === text).id) });
    }
    return item;
  });
};
// A score, or null when a person has to mark it.
export const autoScore = (q, response) => {
  const empty = response === undefined || response === null || response === '' || (Array.isArray(response) && !response.length);
  if (empty) return 0;
  if (MANUAL.includes(q.type) || (q.type === 'short_answer' && !q.answer)) return null;
  if (q.type === 'multiple_choice') return response.length === q.answer.length && q.answer.every((i) => response.includes(i)) ? q.marks : 0;
  if (q.type === 'true_false') return response === q.answer ? q.marks : 0;
  if (q.type === 'short_answer') return q.answer.some((a) => plain(a) === plain(response)) ? q.marks : 0;
  return round((q.answer.filter((id, i) => response[i] === id).length / q.answer.length) * q.marks);
};
const assertResponse = (q, r) => {
  const ok = r === null || r === undefined || {
    multiple_choice: () => Array.isArray(r) && new Set(r).size === r.length && r.every((i) => q.options.some((o) => o.id === i)) && (q.allowsMany || r.length <= 1),
    true_false: () => typeof r === 'boolean',
    short_answer: () => typeof r === 'string' && r.length <= 1000,
    essay: () => typeof r === 'string' && r.length <= 50_000,
    matching: () => Array.isArray(r) && r.length === q.left.length && r.every((i) => i === null || q.right.some((o) => o.id === i)),
    file: () => typeof r === 'string' && r.length <= 2000,
  }[q.type]();
  if (!ok) throw new HttpError(400, `The answer to "${q.prompt.slice(0, 60)}" has the wrong form`);
};

export const attemptView = async (conn, t, quiz, { staff = false } = {}) => {
  const answers = await conn('quiz_answers').where({ attempt_id: t.id });
  const { closes } = await closesFor(conn, quiz, t.student_id);
  const secret = quiz.purpose === 'exam' && !staff; // examinations releases these results itself
  const showAnswers = staff || (!secret && t.submitted_at && (quiz.show_answers === 'after_submit' || (quiz.show_answers === 'after_close' && new Date() > Math.max(closes, quiz.closes_at))));
  const showMarks = staff || (!secret && Boolean(t.graded_at));
  return {
    ...attemptSummary(t), ...(secret && t.submitted_at ? { status: 'submitted', score: null } : {}), quiz: { _id: quiz.id, title: quiz.title }, secondsLeft: t.submitted_at ? 0 : Math.max(0, Math.round((t.ends_at - Date.now()) / 1000)), feedback: showMarks ? t.feedback : null,
    questions: t.paper.map(({ answer, explanation, ...q }) => {
      const a = answers.find((x) => x.question_id === q.questionId);
      return { ...q, response: a?.response ?? null, fileId: a?.file_id ?? null, savedAt: a?.saved_at ?? null, ...(showAnswers ? { answer, explanation } : {}),
        ...(showMarks ? { score: a?.score ?? null, feedback: a?.feedback ?? null } : {}) };
    }),
  };
};

export const finishAttempt = async (trx, actor, t, auto) => {
  const answers = await trx('quiz_answers').where({ attempt_id: t.id });
  let total = 0;
  let waiting = false;
  for (const q of t.paper) {
    const a = answers.find((x) => x.question_id === q.questionId);
    const score = a?.file_id && q.type === 'file' ? null : autoScore(q, a?.response);
    if (score === null) waiting = true; else total += score;
    await trx('quiz_answers').insert({ attempt_id: t.id, question_id: q.questionId, score }).onConflict(['attempt_id', 'question_id']).merge(['score']);
  }
  const [row] = await trx('quiz_attempts').where({ id: t.id })
    .update({ submitted_at: auto ? t.ends_at : trx.fn.now(), auto_submitted: auto, ...(waiting ? {} : { score: round(total), graded_at: trx.fn.now() }) }).returning('*');
  await audit(trx, actor, 'quiz.submitted', 'quiz_attempt', t.id, { after: { auto } });
  if (await trx('quizzes').where({ id: t.quiz_id, purpose: 'exam' }).first('id')) await logAttempt(trx, t.id, auto ? 'auto_submitted' : 'submitted', actor);
  return row;
};
const overdue = (t) => !t.submitted_at && Date.now() > t.ends_at.getTime() + GRACE;
export const lockAttempt = (trx, id) => trx('quiz_attempts').where({ id }).forUpdate().first();
// Hands in what was saved once the time is up. Runs on its own, so the next step can refuse without undoing it.
const closeIfOverdue = (id) => db.transaction(async (trx) => {
  const t = await lockAttempt(trx, id);
  if (t && overdue(t)) await finishAttempt(trx, null, t, true);
});
export const closeOverdueAttempts = async () => {
  const ids = await db('quiz_attempts').whereNull('submitted_at').where('ends_at', '<', new Date(Date.now() - GRACE)).limit(500).pluck('id');
  for (const id of ids) await closeIfOverdue(id);
  return ids.length;
};

const ownAttempt = async (trx, actor, id) => {
  const t = await lockAttempt(trx, id);
  const mine = t && await trx('students').where({ id: t.student_id, person_id: actor.personId }).first('id');
  if (!mine) throw new HttpError(404, 'Attempt not found');
  return { t, quiz: await trx('quizzes').where({ id: t.quiz_id }).first() };
};

// Starting again while an attempt is open returns that attempt, so a closed browser loses nothing.
export const startAttempt = async (actor, quizId, { originalityAccepted } = {}) => {
  for (const id of await db('quiz_attempts as t').join('students as st', 'st.id', 't.student_id').where({ 't.quiz_id': quizId, 'st.person_id': actor.personId }).whereNull('t.submitted_at').pluck('t.id')) {
    await closeIfOverdue(id);
  }
  return db.transaction(async (trx) => {
    const quiz = await loadQuiz(trx, quizId, { sitting: true });
    const exam = quiz.purpose === 'exam' && await examSitting(trx, actor, quizId);
    const studentId = exam ? exam.studentId : await enterAsLearner(trx, actor, quiz.subject_id);
    await trx('students').where({ id: studentId }).forUpdate().first('id'); // two taps on Start make one attempt
    const used = await trx('quiz_attempts').where({ quiz_id: quizId, student_id: studentId }).orderBy('number');
    const open = used.find((t) => !t.submitted_at);
    if (open && exam) await logAttempt(trx, open.id, 'resumed', actor);
    if (open) return attemptView(trx, open, quiz);
    const now = new Date();
    const { closes, extra } = exam || await closesFor(trx, quiz, studentId);
    if (!quiz.published_at || (exam ? exam.opens : quiz.opens_at) > now) throw new HttpError(409, 'This quiz is not open yet');
    if (now >= closes) throw new HttpError(409, 'This quiz has closed');
    if (used.length >= quiz.max_attempts) throw new HttpError(409, 'You have used all your attempts');
    if (quiz.needs_originality && originalityAccepted !== true) throw new HttpError(400, 'Accept the originality statement first');
    const paper = makePaper(quiz, await quizQuestions(trx, quizId));
    const ends = quiz.time_limit_minutes ? new Date(Math.min(closes, now.getTime() + (quiz.time_limit_minutes + extra) * 60_000)) : closes;
    const [t] = await trx('quiz_attempts').insert({
      quiz_id: quizId, student_id: studentId, number: used.length + 1, paper: JSON.stringify(paper), max_score: paper.reduce((s, q) => s + q.marks, 0), started_at: now, ends_at: ends,
      originality_accepted_at: quiz.needs_originality ? now : null,
    }).returning('*');
    await audit(trx, actor, 'quiz.started', 'quiz_attempt', t.id);
    if (exam) await logAttempt(trx, t.id, 'started', actor);
    return attemptView(trx, t, quiz);
  });
};
// Saves any number of answers. Sending the same ones again changes nothing.
export const saveAnswers = async (actor, attemptId, answers) => {
  await closeIfOverdue(attemptId);
  return db.transaction(async (trx) => {
    const { t, quiz } = await ownAttempt(trx, actor, attemptId);
    if (t.submitted_at) throw new HttpError(409, t.auto_submitted ? 'Time is up. The answers you had saved were handed in' : 'This attempt is already handed in');
    for (const a of answers) {
      const q = t.paper.find((x) => x.questionId === a.questionId);
      if (!q) throw new HttpError(400, 'A question is not in this quiz');
      assertResponse(q, a.response);
      if (a.fileId && q.type !== 'file') throw new HttpError(400, 'This question does not take a file');
      await assertOwnFile(trx, actor, a.fileId);
      await trx('quiz_answers').insert({ attempt_id: attemptId, question_id: a.questionId, response: a.response === undefined || a.response === null ? null : JSON.stringify(a.response), file_id: a.fileId ?? null, saved_at: new Date() })
        .onConflict(['attempt_id', 'question_id']).merge(['response', 'file_id', 'saved_at']);
    }
    if (quiz.purpose === 'exam') await logAttempt(trx, attemptId, 'saved', actor, { questionIds: answers.map((a) => a.questionId) });
    return { saved: answers.length, secondsLeft: Math.max(0, Math.round((t.ends_at - Date.now()) / 1000)) };
  });
};
export const submitAttempt = async (actor, attemptId) => {
  await closeIfOverdue(attemptId);
  return db.transaction(async (trx) => {
    const { t, quiz } = await ownAttempt(trx, actor, attemptId);
    return attemptView(trx, t.submitted_at ? t : await finishAttempt(trx, actor, t, false), quiz);
  });
};
export const getAttempt = async (actor, id) => {
  await closeIfOverdue(id);
  const t = await db('quiz_attempts').where({ id }).first();
  if (!t) throw new HttpError(404, 'Attempt not found');
  const quiz = await db('quizzes').where({ id: t.quiz_id }).first();
  const own = await db('students').where({ id: t.student_id, person_id: actor.personId }).first('id');
  if (!own) {
    if (quiz.purpose !== 'class') throw new HttpError(404, 'Attempt not found');
    await enterAsTeacher(db, actor, quiz.subject_id);
  }
  return attemptView(db, t, quiz, { staff: !own });
};
export const listAttempts = async (actor, quizId) => {
  const quiz = await loadQuiz(db, quizId);
  await enterAsReader(db, actor, quiz.subject_id);
  const rows = await db('quiz_attempts as t').join('students as st', 'st.id', 't.student_id').join('persons as p', 'p.id', 'st.person_id').where('t.quiz_id', quizId)
    .orderBy(['p.last_name', 'p.first_name', 't.number']).select('t.*', 'st.student_number', db.raw(`${personName()} as student_name`));
  return rows.map((t) => ({ ...attemptSummary(t), student: { _id: t.student_id, fullName: t.student_name, registrationNumber: t.student_number } }));
};
// Saves marks on a handed-in attempt. It counts as graded once every question has one.
export const applyMarks = async (trx, actor, t, { marks, feedback }) => {
  if (!t.submitted_at) throw new HttpError(409, 'This attempt is still in progress');
  for (const m of marks) {
    const q = t.paper.find((x) => x.questionId === m.questionId);
    if (!q) throw new HttpError(400, 'A question is not in this quiz');
    if (m.score > q.marks) throw new HttpError(400, `The mark cannot be above ${q.marks}`);
    await trx('quiz_answers').where({ attempt_id: t.id, question_id: m.questionId }).update({ score: m.score, ...(m.feedback !== undefined ? { feedback: m.feedback } : {}) });
  }
  const scores = await trx('quiz_answers').where({ attempt_id: t.id }).pluck('score');
  const complete = scores.every((s) => s !== null);
  const [row] = await trx('quiz_attempts').where({ id: t.id }).update({
    ...(feedback !== undefined ? { feedback } : {}), ...(complete ? { score: round(scores.reduce((a, b) => a + b, 0)), graded_by: actor.id, graded_at: trx.fn.now() } : {}),
  }).returning('*');
  await audit(trx, actor, 'quiz.marked', 'quiz_attempt', t.id, { before: { score: t.score }, after: { marks, score: row.score } });
  return { row, complete };
};
// Marks the written answers, and can correct an automatic mark.
export const markAttempt = (actor, id, { marks, feedback }) => db.transaction(async (trx) => {
  const t = await lockAttempt(trx, id);
  if (!t) throw new HttpError(404, 'Attempt not found');
  const quiz = await trx('quizzes').where({ id: t.quiz_id }).first();
  if (quiz.purpose !== 'class') throw new HttpError(404, 'Attempt not found');
  await enterAsTeacher(trx, actor, quiz.subject_id);
  const { row, complete } = await applyMarks(trx, actor, t, { marks, feedback });
  if (complete && !t.graded_at) await tellStudent(trx, t.student_id, 'work_graded', `${quiz.title}: marked`, 'Your quiz has been marked. Sign in to see the result.');
  return attemptView(trx, row, quiz, { staff: true });
});
