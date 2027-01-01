// Academic standing, Board of Examiners and progression.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { assertCan, can, scopeQuery } from './access.service.js';
import { requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { policyFor, roundTo } from './gradingPolicy.service.js';
import { notifyPerson } from './notification.service.js';
import { ownStudent } from './people.service.js';
import { lockEnrolment, scopeOfEnrolment } from './student.service.js';

// ---- Standing ----

const publishedHere = (conn, enrolmentId) => conn('results as r').join('subjects as s', 's.id', 'r.subject_id').leftJoin('course_offerings as o', 'o.id', 's.offering_id').leftJoin('courses as c', 'c.id', 'o.course_id')
  .leftJoin('course_registrations as cr', (j) => j.on('cr.offering_id', 's.offering_id').andOn('cr.enrolment_id', 'r.enrolment_id').andOn(conn.raw("cr.status <> 'dropped'")))
  .leftJoin('academic_terms as t', 't.id', 'r.term_id').leftJoin('academic_years as y', 'y.id', 't.academic_year_id')
  .where('r.enrolment_id', enrolmentId).whereNotNull('r.published_at').orderByRaw('t.starts_on NULLS FIRST, r.attempt, r.published_at')
  .select('r.id', 'r.subject_id', 'r.term_id', 'r.percent', 'r.grade', 'r.grade_point', 'r.passed', 'r.attempt', 'r.withheld_at', 'r.gradebook_id', 'o.course_id', 'cr.credits', 't.name as term_name', 'y.name as year_name')
  .select(conn.raw('coalesce(c.code, s.code)::text as code, coalesce(c.title, s.name::text) as title'));

// Results from before this system, as they were given then. They come first and carry `imported`.
const published = async (conn, enrolmentId) => {
  const old = await conn('prior_results as r').join('courses as c', 'c.id', 'r.course_id').join('academic_terms as t', 't.id', 'r.term_id').join('academic_years as y', 'y.id', 't.academic_year_id').join('enrolments as e', 'e.id', 'r.enrolment_id')
    .leftJoin('curriculum_courses as k', (j) => j.on('k.curriculum_version_id', 'e.curriculum_version_id').andOn('k.course_id', 'r.course_id'))
    .where('r.enrolment_id', enrolmentId).whereNull('r.withdrawn_at').orderBy(['t.starts_on', 'r.attempt', 'c.code'])
    .select('r.id', 'r.term_id', 'r.percent', 'r.grade', 'r.grade_point', 'r.passed', 'r.attempt', 'r.course_id', 't.name as term_name', 'y.name as year_name', 'c.code', 'c.title', conn.raw('coalesce(r.credits, k.credits) as credits'));
  return [...old.map((r) => ({ ...r, subject_id: null, withheld_at: null, gradebook_id: null, imported: true })), ...await publishedHere(conn, enrolmentId)];
};

const average = (rows, key) => {
  const usable = rows.filter((r) => r[key] !== null);
  const weight = (r) => r.credits || 1; // subjects not linked to a course have no credits and count equally
  const total = usable.reduce((t, r) => t + weight(r), 0);
  return total ? roundTo(usable.reduce((t, r) => t + r[key] * weight(r), 0) / total, 2) : null;
};
const pickAttempts = (rows, mode) => {
  const courses = new Map();
  for (const r of rows) { // oldest first, so a later row wins when the mode is "latest"
    const key = r.course_id ?? r.code?.toLowerCase() ?? r.subject_id;
    const held = courses.get(key);
    if (!held || mode === 'latest' || r.percent > held.percent) courses.set(key, r);
  }
  return [...courses.values()];
};
const summary = (rows, policy) => {
  const used = pickAttempts(rows, policy.rules.attemptUsed);
  return {
    courses: used.length, averagePercent: average(used, 'percent'), gpa: average(used, 'grade_point'), creditsEarned: used.filter((r) => r.passed).reduce((t, r) => t + (r.credits ?? 0), 0),
    failed: used.filter((r) => !r.passed),
  };
};

export const standingOf = async (conn, e) => {
  const policy = await policyFor(conn, e.programme_id);
  const all = await published(conn, e.id);
  const rows = all.filter((r) => !r.withheld_at);
  const s = summary(rows, policy);
  const core = await conn('curriculum_courses').where({ curriculum_version_id: e.curriculum_version_id, is_core: true }).pluck('course_id');
  const passed = new Set(rows.filter((r) => r.passed).map((r) => r.course_id));
  const basis = policy.rules.averageBasis === 'gpa' ? s.gpa : s.averagePercent;
  return {
    policy, rows, all, withheld: all.length - rows.length, ...s, basis, coreLeft: core.filter((id) => !passed.has(id)).length,
    curriculumDone: core.length > 0 && core.every((id) => passed.has(id)),
    classification: basis === null ? null : policy.rules.classifications.find((c) => basis >= c.min)?.name ?? null,
    terms: [...new Set(rows.map((r) => r.term_id))].map((id) => {
      const own = rows.filter((r) => r.term_id === id);
      const { gpa, averagePercent } = summary(own, policy);
      return { termId: id, term: own[0].term_name, year: own[0].year_name, gpa, averagePercent, results: own };
    }),
  };
};
const publicStanding = (s) => ({
  averagePercent: s.averagePercent, gpa: s.policy.rules.averageBasis === 'gpa' ? s.gpa : null, creditsEarned: s.creditsEarned, courses: s.courses, withheld: s.withheld, coreCoursesLeft: s.coreLeft,
  failed: s.failed.map((r) => ({ code: r.code, title: r.title, percent: r.percent, grade: r.grade, attempt: r.attempt })),
});

// A starting point for the board, worked out from the grading policy. The board may decide otherwise and say why.
const suggest = async (trx, e, termId) => {
  const s = await standingOf(trx, e);
  const open = await trx('academic_cases').where({ student_id: e.student_id }).whereIn('status', ['open', 'under_review']).count({ n: '*' }).first();
  const waiting = await trx('results as r').join('gradebooks as g', 'g.id', 'r.gradebook_id').where('r.enrolment_id', e.id).whereNull('r.published_at').whereNot('g.status', 'released')
    .modify((q) => { if (termId) q.where('r.term_id', termId); }).count({ n: '*' }).first();
  const unmarked = termId ? await trx('course_registrations').where({ enrolment_id: e.id, term_id: termId, status: 'registered' }).count({ n: '*' }).first() : { n: 0 };
  const standing = { ...publicStanding(s), openCases: open.n, resultsWaiting: Math.max(waiting.n, unmarked.n) };
  const { rules } = s.policy;
  const canResit = s.failed.every((r) => r.attempt < rules.resitMaxAttempts);
  let decision;
  if (!s.courses || s.withheld || open.n || standing.resultsWaiting) decision = 'pending';
  else if (s.failed.length && s.failed.length <= rules.maxFailedForResit && canResit) decision = 'resit';
  else if (s.failed.length > rules.maxFailedToProceed) decision = 'repeat';
  else if (rules.probationBelow !== null && s.basis < rules.probationBelow) decision = 'probation';
  else if (s.failed.length) decision = 'proceed_with_carry';
  else decision = s.curriculumDone ? 'complete' : 'proceed';
  return { decision, standing };
};

// ---- Boards ----

const SCOPE = { campusId: 'b.campus_id', departmentId: 'pr.department_id', programmeId: 'b.programme_id', cohortId: 'b.cohort_id' };
const boards = (conn = db) => conn('exam_boards as b').join('programmes as pr', 'pr.id', 'b.programme_id').leftJoin('cohorts as co', 'co.id', 'b.cohort_id').leftJoin('academic_terms as t', 't.id', 'b.term_id')
  .select('b.*', 'pr.department_id', 'pr.name as programme_name', 'co.name as cohort_name', 't.name as term_name');
const scopeOfBoard = (b) => ({ campusId: b.campus_id, departmentId: b.department_id, programmeId: b.programme_id, cohortId: b.cohort_id });
const draftBoard = async (trx, actor, id, permission = 'boards.manage') => {
  await trx('exam_boards').where({ id }).forUpdate().first('id');
  const b = await boards(trx).where('b.id', id).first();
  if (!b) throw new HttpError(404, 'Board not found');
  assertCan(actor, permission, scopeOfBoard(b));
  if (b.status !== 'draft') throw new HttpError(409, 'A confirmed board cannot be changed');
  return b;
};
const MOVES_UP = ['proceed', 'proceed_with_carry', 'probation'];
const nextStage = (b, stage, decision) => (b.ends_stage && MOVES_UP.includes(decision) ? stage + 1 : stage);

// Recalculates every student. A decision the board already changed by hand is kept.
const fill = async (trx, b) => {
  const list = await trx('enrolments').where({ programme_id: b.programme_id, status: 'active' }).modify((q) => {
    if (b.campus_id) q.where({ campus_id: b.campus_id });
    if (b.cohort_id) q.where({ cohort_id: b.cohort_id });
  });
  const existing = await trx('board_decisions').where({ board_id: b.id });
  await trx('board_decisions').where({ board_id: b.id }).whereNotIn('enrolment_id', list.map((e) => e.id)).del();
  for (const e of list) {
    const last = await trx('board_decisions as d').join('exam_boards as x', 'x.id', 'd.board_id').where({ 'd.enrolment_id': e.id, 'x.status': 'confirmed' }).orderBy('x.confirmed_at', 'desc').first('d.next_stage');
    const stage = last?.next_stage ?? 1;
    const { decision: suggested, standing } = await suggest(trx, e, b.term_id);
    const old = existing.find((d) => d.enrolment_id === e.id);
    const decision = old?.decided_by ? old.decision : suggested;
    await trx('board_decisions').insert({ board_id: b.id, enrolment_id: e.id, stage, next_stage: nextStage(b, stage, decision), suggested, decision, standing: JSON.stringify(standing), reason: old?.reason ?? null, decided_by: old?.decided_by ?? null })
      .onConflict(['board_id', 'enrolment_id']).merge();
  }
};

export const createBoard = (actor, body) => db.transaction(async (trx) => {
  const row = { ...pick(body, ['title', 'programmeId', 'campusId', 'cohortId', 'termId', 'endsStage', 'heldOn']), created_by: actor.id, members: JSON.stringify(body.members ?? []) };
  const p = await trx('programmes').where({ id: body.programmeId }).first();
  if (!p) throw new HttpError(404, 'Programme not found');
  assertCan(actor, 'boards.manage', scopeOfBoard({ ...row, department_id: p.department_id }));
  const [b] = await trx('exam_boards').insert(row).returning('*');
  await fill(trx, b);
  await audit(trx, actor, 'board.created', 'exam_board', b.id, { after: b });
  return detail(trx, actor, b.id);
});
export const refreshBoard = (actor, id) => db.transaction(async (trx) => {
  await fill(trx, await draftBoard(trx, actor, id));
  return detail(trx, actor, id);
});
export const updateBoard = (actor, id, body) => db.transaction(async (trx) => {
  const b = await draftBoard(trx, actor, id);
  const patch = pick(body, ['title', 'heldOn', 'minutes']);
  if (body.members) patch.members = JSON.stringify(body.members);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  await trx('exam_boards').where({ id }).update(patch);
  await audit(trx, actor, 'board.updated', 'exam_board', id, { before: { title: b.title, heldOn: b.held_on, minutes: b.minutes, members: b.members }, after: body });
  return detail(trx, actor, id);
});
export const decide = (actor, id, enrolmentId, { decision, reason }) => db.transaction(async (trx) => {
  const b = await draftBoard(trx, actor, id);
  const d = await trx('board_decisions').where({ board_id: id, enrolment_id: enrolmentId }).first();
  if (!d) throw new HttpError(404, 'The student is not before this board');
  if (decision !== d.suggested && !reason) throw new HttpError(400, 'Give the reason for deciding differently from the rules');
  await trx('board_decisions').where({ board_id: id, enrolment_id: enrolmentId }).update({ decision, reason: reason ?? null, next_stage: nextStage(b, d.stage, decision), decided_by: actor.id });
  await audit(trx, actor, 'board.decision', 'enrolment', enrolmentId, { before: { decision: d.decision }, after: { boardId: id, suggested: d.suggested, decision, reason } });
});

const LABEL = {
  proceed: 'You may proceed.', proceed_with_carry: 'You may proceed while carrying failed courses.', probation: 'You may proceed on academic probation.', resit: 'You need to resit one or more courses.',
  repeat: 'You need to repeat.', pending: 'Your decision is waiting for outstanding results or a case.', withdraw: 'The board has recommended withdrawal. The registry will contact you.', complete: 'You have completed the programme requirements.',
};
export const confirmBoard = (actor, id) => db.transaction(async (trx) => {
  const b = await draftBoard(trx, actor, id, 'boards.confirm');
  if (b.created_by === actor.id) throw new HttpError(403, 'Someone else must confirm a board you prepared');
  if (!b.held_on || !b.minutes || !b.members.length) throw new HttpError(409, 'Record the meeting date, who attended and the minutes first');
  const list = await trx('board_decisions').where({ board_id: id });
  if (!list.length) throw new HttpError(409, 'There are no students before this board');
  if (list.some((d) => d.decided_by === actor.id)) throw new HttpError(403, 'Someone else must confirm decisions you changed');
  // Marks may have moved since the board was prepared, and a decision must not rest on old figures.
  const moved = [];
  for (const d of list) {
    const e = await trx('enrolments').where({ id: d.enrolment_id }).first();
    if (e.status !== 'active' || (await suggest(trx, e, b.term_id)).decision !== d.suggested) moved.push({ enrolmentId: d.enrolment_id, message: 'Results or status changed since the board was prepared' });
  }
  if (moved.length) throw new HttpError(409, 'Some results changed since this board was prepared. Refresh it and check again', moved);
  await trx('exam_boards').where({ id }).update({ status: 'confirmed', confirmed_by: actor.id, confirmed_at: trx.fn.now() });
  await audit(trx, actor, 'board.confirmed', 'exam_board', id, { after: { decisions: list.map((d) => ({ enrolmentId: d.enrolment_id, decision: d.decision })) } });
  for (const d of list) {
    const e = await lockEnrolment(trx, d.enrolment_id);
    const status = { complete: 'completed', withdraw: 'withdrawn' }[d.decision];
    // Ending an enrolment stays a registry step with its own approval. The board only starts it.
    if (status && !(await trx('approval_requests').where({ kind: 'enrolment.status', entity_id: e.id, status: 'pending' }).first('id'))) {
      await requestApproval(trx, actor, { kind: 'enrolment.status', entityType: 'enrolment', entityId: e.id, payload: { status, effectiveOn: b.held_on }, reason: `Board of Examiners: ${b.title}`, scope: scopeOfEnrolment(e) });
    }
    const { person_id: personId } = await trx('students').where({ id: e.student_id }).first('person_id');
    await notifyPerson(trx, personId, 'board_decision', `${e.programme_name}: progression decision`, LABEL[d.decision], { category: 'results' });
  }
});

const detail = async (conn, actor, id) => {
  const b = await boards(conn).where('b.id', id).first();
  if (!b || !['boards.read', 'boards.manage', 'boards.confirm'].some((p) => can(actor, p, scopeOfBoard(b)))) throw new HttpError(404, 'Board not found');
  const list = await conn('board_decisions as d').join('enrolments as e', 'e.id', 'd.enrolment_id').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id').where('d.board_id', id)
    .select('d.*', 's.id as student_id', 's.student_number', conn.raw("p.first_name || ' ' || p.last_name as name")).orderBy(['p.last_name', 'p.first_name']);
  return { ...out(b), decisions: outAll(list) };
};
export const getBoard = (actor, id) => detail(db, actor, id);
export const listBoards = async (actor, { programmeId, termId, status }) => {
  const q = scopeQuery(boards(), actor, 'boards.read', SCOPE).orderBy('b.created_at', 'desc').limit(500);
  if (programmeId) q.where('b.programme_id', programmeId);
  if (termId) q.where('b.term_id', termId);
  if (status) q.where('b.status', status);
  return outAll(await q);
};

const progressOf = async (studentId, visible = () => true) => {
  const list = (await db('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').where('e.student_id', studentId).select('e.*', 'pr.name as programme_name', 'pr.department_id').orderBy('e.started_on')).filter(visible);
  return Promise.all(list.map(async (e) => {
    const s = await standingOf(db, e);
    const decisions = await db('board_decisions as d').join('exam_boards as b', 'b.id', 'd.board_id').leftJoin('academic_terms as t', 't.id', 'b.term_id').where({ 'd.enrolment_id': e.id, 'b.status': 'confirmed' })
      .orderBy('b.confirmed_at').select('d.decision', 'd.stage', 'd.next_stage', 'b.held_on', 'b.title as board', 't.name as term');
    return {
      enrolmentId: e.id, programme: e.programme_name, status: e.status, stage: decisions.at(-1)?.next_stage ?? 1, standing: publicStanding(s),
      terms: s.terms.map(({ results, ...t }) => ({ ...t, results: results.map((r) => ({ code: r.code, title: r.title, credits: r.credits, percent: r.percent, grade: r.grade, gradePoint: r.grade_point, passed: r.passed, attempt: r.attempt, imported: Boolean(r.imported) })) })),
      decisions: outAll(decisions),
    };
  }));
};
export const myProgress = async (actor) => progressOf((await ownStudent(actor)).id);
export const studentProgress = async (actor, studentId) => {
  const list = await progressOf(studentId, (e) => can(actor, 'boards.read', scopeOfEnrolment(e)) || can(actor, 'students.read', scopeOfEnrolment(e)));
  if (!list.length) throw new HttpError(404, 'Student not found');
  return list;
};
