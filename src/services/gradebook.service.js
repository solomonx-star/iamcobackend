// The official gradebook: assessment plan, marks, and the path open -> submitted -> moderated -> approved -> released.
// Totals are kept in `results`, which students, transcripts and boards read.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { saveFile } from './file.service.js';
import { grade, onPolicyActivated, policyFor, roundTo } from './gradingPolicy.service.js';
import { markSource, registerMarkSource } from './markSource.service.js';
import { notify, notifyPerson } from './notification.service.js';
import { getSetting } from './settings.service.js';

// ---- What a gradebook belongs to, and who may touch it ----

const subjects = (conn) => conn('subjects as s').join('class_groups as c', 'c.id', 's.class_id').leftJoin('cohorts as co', 'co.id', 'c.cohort_id')
  .leftJoin('course_offerings as o', 'o.id', 's.offering_id').leftJoin('cohorts as oc', 'oc.id', 'o.cohort_id')
  .leftJoin('intakes as i', (j) => j.on('i.id', conn.raw('coalesce(co.intake_id, oc.intake_id)'))).leftJoin('programmes as pr', 'pr.id', 'i.programme_id')
  .select('s.id as subject_id', 's.class_id', 's.name as subject_name', 's.code as subject_code', 's.total_marks', 's.lecturer_id', 's.offering_id',
    'c.name as class_name', 'c.lecturer_id as class_lecturer_id', 'i.programme_id', 'pr.department_id', 'i.id as intake_id', 'o.course_id', 'o.term_id as offering_term_id')
  .select(conn.raw('coalesce(co.id, oc.id) as cohort_id, coalesce(o.campus_id, i.campus_id) as campus_id'));
const gradebooks = (conn = db) => subjects(conn).join('gradebooks as g', 'g.subject_id', 's.id').leftJoin('academic_terms as t', 't.id', 'g.term_id')
  .leftJoin('users as mu', 'mu.id', 'g.marker_id').leftJoin('persons as mp', 'mp.id', 'mu.person_id')
  .select('g.*', 't.name as term_name', conn.raw("mp.first_name || ' ' || mp.last_name as marker_name"));

export const scopeOf = (g) => ({ campusId: g.campus_id, departmentId: g.department_id, programmeId: g.programme_id, cohortId: g.cohort_id });
const teaches = async (conn, actor, g) => g.marker_id === actor.id || g.lecturer_id === actor.id
  || Boolean(await conn('teaching_allocations').where({ subject_id: g.subject_id, lecturer_id: actor.id }).whereNull('ended_at').first('id'));
export const canMark = async (conn, actor, g) => can(actor, 'results.enter', scopeOf(g)) || teaches(conn, actor, g);
const READERS = ['classes.read', 'results.enter', 'results.moderate', 'results.approve', 'results.publish', 'assessments.manage'];
const canRead = async (conn, actor, g) => READERS.some((p) => can(actor, p, scopeOf(g))) || g.class_lecturer_id === actor.id || teaches(conn, actor, g);

export const loadGradebook = async (conn, id) => {
  const g = await gradebooks(conn).where('g.id', id).first();
  if (!g) throw new HttpError(404, 'Gradebook not found');
  return g;
};
const lock = async (trx, id) => {
  await trx('gradebooks').where({ id }).forUpdate().first('id');
  return loadGradebook(trx, id);
};
const openFor = async (trx, actor, id) => {
  const g = await lock(trx, id);
  if (!(await canMark(trx, actor, g))) throw new HttpError(403, 'You do not mark this subject');
  if (g.status !== 'open') throw new HttpError(409, 'These marks have been submitted. Request a change instead');
  return g;
};
const view = ({ class_lecturer_id, offering_term_id, intake_id, ...g }) => out(g);

// ---- Creating ----

const DEFAULT_PLAN = (total) => [{ title: 'Final mark', kind: 'final_exam', weight: 100, maxMarks: total }];

const insertComponents = async (trx, g, plan) => {
  if (!plan.length || plan.length > 50) throw new HttpError(400, 'An assessment plan needs between 1 and 50 components');
  const total = plan.reduce((t, c) => t + c.weight, 0);
  if (Math.abs(total - 100) > 0.001) throw new HttpError(400, `The weights must add up to 100. They add up to ${roundTo(total, 2)}`);
  const existing = await trx('gradebook_components').where({ gradebook_id: g.id });
  const kept = plan.map((c) => c.id).filter(Boolean);
  if (kept.some((id) => !existing.some((e) => e.id === id)) || new Set(kept).size !== kept.length) throw new HttpError(400, 'Unknown component in the plan');
  const gone = existing.filter((e) => !kept.includes(e.id)).map((e) => e.id);
  if (gone.length) {
    if (await trx('component_marks').whereIn('component_id', gone).first('student_id')) throw new HttpError(409, 'A component that already has marks cannot be removed');
    if (await trx('exams').whereIn('component_id', gone).first('id')) throw new HttpError(409, 'A component with an exam on the timetable cannot be removed');
    await trx('gradebook_components').whereIn('id', gone).del();
  }
  for (const [i, c] of plan.entries()) {
    const row = {
      gradebook_id: g.id, position: i + 1, title: c.title, kind: c.kind, weight: c.weight, max_marks: c.maxMarks ?? 100,
      min_percent: c.minPercent ?? null, best_of: c.bestOf ?? null,
    };
    if (c.id) {
      const top = await trx('component_marks').where({ component_id: c.id }).max('score as max').first();
      if (top.max !== null && top.max > row.max_marks) throw new HttpError(409, `${c.title} already has a mark above ${row.max_marks}`);
    }
    const [saved] = c.id ? await trx('gradebook_components').where({ id: c.id }).update(row).returning('*') : await trx('gradebook_components').insert(row).returning('*');
    await trx('component_sources').where({ component_id: saved.id }).del();
    for (const s of c.sources ?? []) {
      const d = await markSource(s.type)?.describe(trx, s.id);
      if (!d) throw new HttpError(400, `Coursework not found: ${s.type} ${s.id}`);
      if (d.subjectId !== g.subject_id || (d.termId && g.term_id && d.termId !== g.term_id)) throw new HttpError(400, `${d.title} belongs to another subject or term`);
      await trx('component_sources').insert({ component_id: saved.id, source_type: s.type, source_id: s.id });
    }
    if ((c.bestOf ?? 0) > (c.sources ?? []).length) throw new HttpError(400, `${c.title}: bestOf is larger than the number of linked items`);
  }
};

const create = async (trx, actor, s, termId, plan) => {
  const policy = await policyFor(trx, s.programme_id);
  const [g] = await trx('gradebooks').insert({
    subject_id: s.subject_id, class_id: s.class_id, term_id: termId, policy_id: policy.id, marker_id: s.lecturer_id, created_by: actor.id,
  }).returning('*');
  await insertComponents(trx, g, plan ?? DEFAULT_PLAN(s.total_marks));
  await audit(trx, actor, 'gradebook.created', 'gradebook', g.id, { after: { subjectId: s.subject_id, termId, plan } });
  return g.id;
};
const loadSubject = async (trx, id) => {
  const s = await subjects(trx).where('s.id', id).first();
  if (!s) throw new HttpError(404, 'Subject not found');
  return s;
};
// A linked course offering already fixes the term.
const termOf = (s, termId) => {
  if (s.offering_term_id && termId && termId !== s.offering_term_id) throw new HttpError(400, 'This subject runs in another term');
  return s.offering_term_id ?? termId ?? null;
};
const planOf = async (conn, id) => (await conn('gradebook_components').where({ gradebook_id: id }).orderBy('position'))
  .map((c) => ({ title: c.title, kind: c.kind, weight: c.weight, maxMarks: c.max_marks, minPercent: c.min_percent }));

export const createGradebook = (actor, { subjectId, termId, components, copyFromId }) => db.transaction(async (trx) => {
  const s = await loadSubject(trx, subjectId);
  if (!can(actor, 'assessments.manage', scopeOf(s)) && !(await canMark(trx, actor, s))) throw new HttpError(403, 'You do not teach this subject');
  let plan = components;
  if (copyFromId) {
    const source = await loadGradebook(trx, copyFromId);
    if (!(await canRead(trx, actor, source))) throw new HttpError(403, 'Access denied');
    plan = await planOf(trx, copyFromId);
  }
  return detail(trx, actor, await create(trx, actor, s, termOf(s, termId), plan));
});
// The template's single-mark screen: finds the subject's gradebook or starts one with a single component.
export const gradebookForSubject = async (trx, actor, subjectId, termId) => {
  const s = await loadSubject(trx, subjectId);
  if (!(await canMark(trx, actor, s))) throw new HttpError(403, 'You do not teach this subject');
  await trx('subjects').where({ id: subjectId }).forUpdate().first('id');
  const term = termOf(s, termId);
  const g = await trx('gradebooks').where({ subject_id: subjectId, kind: 'main' }).whereRaw('term_id IS NOT DISTINCT FROM ?::uuid', [term]).first('id');
  return g?.id ?? create(trx, actor, s, term);
};

export const savePlan = (actor, id, components) => db.transaction(async (trx) => {
  const g = await lock(trx, id);
  if (!can(actor, 'assessments.manage', scopeOf(g)) && !(await teaches(trx, actor, g))) throw new HttpError(403, 'Access denied');
  if (g.status !== 'open') throw new HttpError(409, 'The assessment plan is fixed once marks are submitted');
  const before = await planOf(trx, id);
  await insertComponents(trx, g, components);
  await recompute(trx, g);
  await audit(trx, actor, 'gradebook.plan_saved', 'gradebook', id, { before, after: components });
  return detail(trx, actor, id);
});
export const setMarker = (actor, id, markerId) => db.transaction(async (trx) => {
  const g = await lock(trx, id);
  assertCan(actor, 'assessments.manage', scopeOf(g));
  const u = await trx('users').where({ id: markerId, status: 'active' }).whereIn('portal_role', ['lecturer', 'admin', 'super_admin']).first('id');
  if (!u) throw new HttpError(400, 'Choose an active member of staff');
  await trx('gradebooks').where({ id }).update({ marker_id: markerId });
  await audit(trx, actor, 'gradebook.marker_set', 'gradebook', id, { before: { markerId: g.marker_id }, after: { markerId } });
});

// ---- Totals ----

const rosterIds = (conn, g) => (g.kind === 'resit' ? conn('gradebook_candidates').where({ gradebook_id: g.id }).pluck('student_id')
  : conn('subject_learners').where({ subject_id: g.subject_id }).pluck('student_id'));

export const totalOf = (policy, components, marks) => {
  let weighted = 0; let weights = 0; let failedComponent = false;
  for (const c of components) {
    const m = marks.find((x) => x.component_id === c.id);
    if (!m || m.state === 'excused') continue; // an excused component passes its weight to the others
    const p = m.state === 'absent' ? 0 : (m.score / c.max_marks) * 100;
    weighted += p * c.weight;
    weights += Number(c.weight);
    if (c.min_percent !== null && p < c.min_percent) failedComponent = true;
  }
  const answered = components.every((c) => marks.some((m) => m.component_id === c.id));
  return { complete: answered && weights > 0, failedComponent, percent: weights ? roundTo(weighted / weights, policy.decimals, policy.rounding) : 0 };
};

// Which programme enrolment a result counts towards.
const enrolmentFor = async (trx, g, studentId) => {
  if (g.offering_id) {
    return (await trx('course_registrations as r').join('enrolments as e', 'e.id', 'r.enrolment_id').where({ 'r.offering_id': g.offering_id, 'e.student_id': studentId })
      .whereNot('r.status', 'dropped').first('e.id'))?.id ?? null;
  }
  const all = await trx('enrolments').where({ student_id: studentId }).orderBy('started_on', 'desc');
  if (g.programme_id) return all.find((e) => e.cohort_id === g.cohort_id)?.id ?? all.find((e) => e.programme_id === g.programme_id)?.id ?? null;
  return all.length === 1 ? all[0].id : null;
};

const recompute = async (trx, g, only, { approvalId } = {}) => {
  const policy = await trx('grading_policies').where({ id: g.policy_id }).first();
  const components = await trx('gradebook_components').where({ gradebook_id: g.id });
  const marks = await trx('component_marks').where({ gradebook_id: g.id }).modify((q) => { if (only) q.whereIn('student_id', only); });
  const existing = await trx('results').where({ gradebook_id: g.id });
  const candidates = g.kind === 'resit' ? await trx('gradebook_candidates').where({ gradebook_id: g.id }) : [];
  for (const studentId of new Set(marks.map((m) => m.student_id))) {
    const own = marks.filter((m) => m.student_id === studentId);
    const t = totalOf(policy, components, own);
    const candidate = candidates.find((c) => c.student_id === studentId);
    const cap = policy.rules.resitMarkCap;
    const capped = candidate?.capped && cap !== null && t.percent > cap;
    const percent = capped ? cap : t.percent;
    const g1 = grade(policy, percent, t);
    const single = components.length === 1 && !capped && own[0].state === 'marked' && Number(components[0].max_marks) === Number(g.total_marks);
    const values = {
      percent, ...g1, complete: t.complete, attempt: candidate?.attempt ?? 1,
      marks_obtained: single ? own[0].score : roundTo((percent * g.total_marks) / 100, 2),
      entered_by: own.reduce((a, b) => (a.updated_at > b.updated_at ? a : b)).entered_by,
      ...(approvalId ? { change_approval_id: approvalId } : {}),
    };
    const before = existing.find((r) => r.student_id === studentId);
    if (before) {
      if (before.published_at) delete values.entered_by; // the original marker stays on record; the approval names who changed it
      await trx('results').where({ id: before.id }).update(values);
    } else {
      await trx('results').insert({
        student_id: studentId, subject_id: g.subject_id, class_id: g.class_id, term_id: g.term_id, gradebook_id: g.id, enrolment_id: await enrolmentFor(trx, g, studentId), ...values,
      });
    }
  }
};

onPolicyActivated.run = async (trx, policy) => {
  const open = await gradebooks(trx).where('g.status', 'open');
  for (const g of open) {
    const current = await policyFor(trx, g.programme_id);
    if (current.id !== policy.id) continue;
    await trx('gradebooks').where({ id: g.id }).update({ policy_id: policy.id });
    await recompute(trx, { ...g, policy_id: policy.id });
  }
};

// ---- Entering marks ----

const MARK_KEYS = (m) => `${m.componentId}:${m.studentId}`;
const checkMark = (c, m) => {
  const state = m.state ?? 'marked';
  if (state === 'marked' && typeof m.score !== 'number') throw new HttpError(400, `Give a score for ${c.title}, or mark the student absent`);
  if (state !== 'marked' && m.score !== undefined && m.score !== null) throw new HttpError(400, 'An absent or excused student has no score');
  if (state === 'marked' && m.score > c.max_marks) throw new HttpError(400, `${c.title} is out of ${c.max_marks}`);
  if (state === 'excused' && !m.note) throw new HttpError(400, 'Say why the student is excused');
  return { state, score: state === 'marked' ? m.score : null, note: m.note ?? null };
};
const writeMark = async (trx, g, c, studentId, values) => {
  await trx('component_marks').insert({ component_id: c.id, gradebook_id: g.id, student_id: studentId, ...values }).onConflict(['component_id', 'student_id']).merge(Object.keys(values));
};
const brief = (m) => m && { state: m.state, score: m.score };

export const enterMarks = (actor, id, marks) => db.transaction(async (trx) => {
  const g = await openFor(trx, actor, id);
  await applyEntered(trx, actor, g, marks);
  return detail(trx, actor, id);
});
export const applyEntered = async (trx, actor, g, marks) => {
  if (new Set(marks.map(MARK_KEYS)).size !== marks.length) throw new HttpError(400, 'The same mark appears twice');
  const components = await trx('gradebook_components').where({ gradebook_id: g.id });
  const roster = await rosterIds(trx, g);
  const old = await trx('component_marks').where({ gradebook_id: g.id });
  const changes = [];
  for (const m of marks) {
    const c = components.find((x) => x.id === m.componentId);
    if (!c) throw new HttpError(400, 'Unknown component');
    if (!roster.includes(m.studentId)) throw new HttpError(404, 'Student not found in this class');
    const values = checkMark(c, m);
    // Excusing someone shifts weight to their other marks, so it is not the marker's decision alone.
    if (values.state === 'excused' && !can(actor, 'assessments.manage', scopeOf(g))) throw new HttpError(403, 'Only examinations staff can excuse a student');
    await writeMark(trx, g, c, m.studentId, { ...values, from_source: false, entered_by: actor.id, updated_at: new Date() });
    changes.push({ componentId: c.id, studentId: m.studentId, before: brief(old.find((o) => o.component_id === c.id && o.student_id === m.studentId)), after: brief(values) });
  }
  await recompute(trx, g, marks.map((m) => m.studentId));
  await audit(trx, actor, 'marks.entered', 'gradebook', g.id, { after: { marks: changes } });
};

// Copies coursework marks and exam absences in. A mark typed by hand is never overwritten.
const pull = async (trx, actor, g, { missingAsZero = false } = {}) => {
  const components = await trx('gradebook_components').where({ gradebook_id: g.id });
  const roster = await rosterIds(trx, g);
  const current = await trx('component_marks').where({ gradebook_id: g.id });
  const changes = [];
  const put = async (c, studentId, values) => {
    const now = current.find((m) => m.component_id === c.id && m.student_id === studentId);
    if (now && (!now.from_source || (now.state === values.state && now.score === values.score))) return;
    await writeMark(trx, g, c, studentId, { ...values, note: null, from_source: true, entered_by: actor.id, updated_at: new Date() });
    changes.push({ componentId: c.id, studentId, before: brief(now), after: brief(values) });
  };
  const absences = await trx('exams as x').join('exam_candidates as k', 'k.exam_id', 'x.id').where({ 'x.gradebook_id': g.id, 'x.status': 'scheduled', 'k.attendance': 'absent' })
    .whereNotNull('x.component_id').select('x.component_id', 'k.student_id');
  for (const c of components) {
    for (const a of absences) if (a.component_id === c.id && roster.includes(a.student_id)) await put(c, a.student_id, { state: 'absent', score: null });
    const links = await trx('component_sources').where({ component_id: c.id });
    if (!links.length) continue;
    const items = [];
    for (const l of links) {
      const source = markSource(l.source_type);
      const d = await source?.describe(trx, l.source_id);
      if (!d) throw new HttpError(409, `${c.title}: linked coursework no longer exists`);
      items.push({ outOf: d.outOf, scores: new Map((await source.marks(trx, l.source_id)).map((m) => [m.studentId, m.score])) });
    }
    for (const studentId of roster) {
      const got = items.map((i) => { const s = i.scores.get(studentId); return s === null || s === undefined ? null : Math.min(1, s / i.outOf); });
      const need = c.best_of ?? items.length;
      const marked = got.filter((x) => x !== null);
      if (marked.length < need && !missingAsZero) continue;
      const best = marked.sort((a, b) => b - a).slice(0, need);
      await put(c, studentId, { state: 'marked', score: roundTo((best.reduce((a, b) => a + b, 0) / need) * c.max_marks, 2) });
    }
  }
  if (changes.length) {
    await recompute(trx, g, [...new Set(changes.map((x) => x.studentId))]);
    await audit(trx, actor, 'marks.synced', 'gradebook', g.id, { after: { missingAsZero, marks: changes } });
  }
  return changes.length;
};
export const syncMarks = (actor, id, options) => db.transaction(async (trx) => {
  const g = await openFor(trx, actor, id);
  const changed = await pull(trx, actor, g, options);
  return { changed, gradebook: await detail(trx, actor, id) };
});

// ---- Reading ----

const nameSql = "p.first_name || ' ' || p.last_name";
const missingMarks = async (conn, g, roster) => {
  const components = await conn('gradebook_components').where({ gradebook_id: g.id }).orderBy('position');
  const marks = await conn('component_marks').where({ gradebook_id: g.id });
  const people = await conn('students as s').join('persons as p', 'p.id', 's.person_id').whereIn('s.id', roster).select('s.id', 's.student_number', conn.raw(`${nameSql} as name`));
  return people.flatMap((s) => {
    const own = marks.filter((m) => m.student_id === s.id);
    const missing = components.filter((c) => !own.some((m) => m.component_id === c.id)).map((c) => ({ studentId: s.id, message: `${s.name} (${s.student_number}): no mark for ${c.title}` }));
    return missing.length || own.some((m) => m.state !== 'excused') ? missing : [{ studentId: s.id, message: `${s.name} (${s.student_number}): excused from everything, so there is no result to give` }];
  });
};
const statistics = async (conn, id) => conn('results').where({ gradebook_id: id, complete: true })
  .first(conn.raw('count(*) AS students, count(*) FILTER (WHERE passed) AS passed, round(avg(percent), 2) AS average, min(percent) AS lowest, max(percent) AS highest, round(stddev_pop(percent), 2) AS spread'));

const detail = async (conn, actor, id) => {
  const g = await loadGradebook(conn, id);
  if (!(await canRead(conn, actor, g))) throw new HttpError(403, 'Access denied');
  const [components, sources, marks, results, candidates, events, policy] = [
    await conn('gradebook_components').where({ gradebook_id: id }).orderBy('position'),
    await conn('component_sources as cs').join('gradebook_components as c', 'c.id', 'cs.component_id').where('c.gradebook_id', id).select('cs.*'),
    await conn('component_marks').where({ gradebook_id: id }),
    await conn('results').where({ gradebook_id: id }),
    await conn('gradebook_candidates').where({ gradebook_id: id }),
    await conn('gradebook_events as e').join('users as u', 'u.id', 'e.by_user').join('persons as p', 'p.id', 'u.person_id').where('e.gradebook_id', id)
      .select('e.*', conn.raw(`${nameSql} as by_name`)).orderBy('e.id'),
    await conn('grading_policies').where({ id: g.policy_id }).first(),
  ];
  const ids = [...new Set([...(await rosterIds(conn, g)), ...results.map((r) => r.student_id)])];
  const students = await conn('students as s').join('persons as p', 'p.id', 's.person_id').whereIn('s.id', ids).orderBy(['p.last_name', 'p.first_name'])
    .select('s.id', 's.student_number', conn.raw(`${nameSql} as name`));
  return {
    ...view(g),
    policy: { id: policy.id, name: policy.name, passMark: policy.pass_mark, bands: policy.bands, provisional: !policy.approval_id },
    components: components.map((c) => ({ ...out(c), sources: sources.filter((s) => s.component_id === c.id).map((s) => ({ type: s.source_type, id: s.source_id })) })),
    students: students.map((s) => {
      const r = results.find((x) => x.student_id === s.id);
      return {
        studentId: s.id, studentNumber: s.student_number, name: s.name, attempt: candidates.find((c) => c.student_id === s.id)?.attempt ?? 1,
        marks: marks.filter((m) => m.student_id === s.id).map((m) => ({ componentId: m.component_id, state: m.state, score: m.score, note: m.note, fromSource: m.from_source })),
        result: r ? { id: r.id, percent: r.percent, grade: r.grade, gradePoint: r.grade_point, passed: r.passed, complete: r.complete, withheld: Boolean(r.withheld_at) } : null,
      };
    }),
    statistics: out(await statistics(conn, id)),
    history: outAll(events),
  };
};
export const getGradebook = (actor, id) => detail(db, actor, id);

export const listGradebooks = async (actor, f) => {
  const q = gradebooks().orderBy(['c.name', 's.name', 'g.created_at']);
  for (const [k, col] of Object.entries({ classId: 'g.class_id', subjectId: 'g.subject_id', termId: 'g.term_id', status: 'g.status', kind: 'g.kind' })) if (f[k]) q.where(col, f[k]);
  if (f.mine === 'true') q.where((w) => w.where('g.marker_id', actor.id).orWhere('s.lecturer_id', actor.id));
  const own = new Set(await db('teaching_allocations').where({ lecturer_id: actor.id }).whereNull('ended_at').pluck('subject_id'));
  return (await q).filter((g) => own.has(g.subject_id) || [g.marker_id, g.lecturer_id, g.class_lecturer_id].includes(actor.id) || READERS.some((p) => can(actor, p, scopeOf(g)))).map(view);
};

// ---- Submission, moderation, approval, release ----

const moveTo = async (trx, actor, g, to, patch, note) => {
  await trx('gradebooks').where({ id: g.id }).update({ status: to, ...patch });
  await trx('gradebook_events').insert({
    gradebook_id: g.id, from_status: g.status, to_status: to, note: note ?? null, statistics: JSON.stringify(await statistics(trx, g.id)), by_user: actor.id,
  });
  await audit(trx, actor, `gradebook.${to === 'open' ? 'returned' : to}`, 'gradebook', g.id, { before: { status: g.status }, after: { status: to, note } });
};
const need = (g, status, message) => { if (g.status !== status) throw new HttpError(409, message); };
const enteredAny = async (trx, actor, g) => g.submitted_by === actor.id || Boolean(await trx('component_marks').where({ gradebook_id: g.id, entered_by: actor.id }).first('student_id'));
const notMarker = async (trx, actor, g, verb) => {
  if (await enteredAny(trx, actor, g)) throw new HttpError(403, `Someone else must ${verb} marks you entered or submitted`);
};
const title = (g) => `${g.class_name}: ${g.subject_name}`;

export const submitGradebook = (actor, id, note) => db.transaction(async (trx) => {
  const g = await openFor(trx, actor, id);
  await pull(trx, actor, g);
  const roster = await rosterIds(trx, g);
  if (!roster.length) throw new HttpError(409, 'There are no students to submit marks for');
  const missing = await missingMarks(trx, g, roster);
  if (missing.length) throw new HttpError(409, `${missing.length} marks are missing`, missing.slice(0, 200));
  await moveTo(trx, actor, g, 'submitted', { submitted_by: actor.id, submitted_at: trx.fn.now() }, note);
});

export const moderateGradebook = (actor, id, { accept, note }) => db.transaction(async (trx) => {
  const g = await lock(trx, id);
  assertCan(actor, 'results.moderate', scopeOf(g));
  need(g, 'submitted', 'Only submitted marks can be moderated');
  await notMarker(trx, actor, g, 'moderate');
  if (!note) throw new HttpError(400, 'Record what you checked, or what needs correcting');
  if (accept) return moveTo(trx, actor, g, 'moderated', { moderated_by: actor.id, moderated_at: trx.fn.now() }, note);
  return sendBack(trx, actor, g, note);
});
const sendBack = async (trx, actor, g, note) => {
  await moveTo(trx, actor, g, 'open', { submitted_by: null, submitted_at: null, moderated_by: null, moderated_at: null }, note);
  await notify(trx, g.submitted_by, 'marks_returned', `${title(g)}: marks returned`, `The marks were returned for correction.\n\n${note}`, { category: 'academic' });
};

export const approveGradebook = (actor, id, { approve, note }) => db.transaction(async (trx) => {
  const g = await lock(trx, id);
  assertCan(actor, 'results.approve', scopeOf(g));
  need(g, 'moderated', 'Only moderated marks can be approved');
  await notMarker(trx, actor, g, 'approve');
  if (g.moderated_by === actor.id && await getSetting('results.separate_approver', trx)) throw new HttpError(403, 'Someone else must approve marks you moderated');
  if (approve) return moveTo(trx, actor, g, 'approved', { approved_by: actor.id, approved_at: trx.fn.now() }, note);
  if (!note) throw new HttpError(400, 'Say why the marks are being returned');
  return sendBack(trx, actor, g, note);
});

const updateRegistrations = async (trx, g, studentIds) => {
  if (!g.offering_id) return;
  // A pass at any attempt completes the course. That is what the prerequisite check reads. While a result is withheld it does not count.
  await trx.raw(`UPDATE course_registrations r SET status = CASE
      (SELECT bool_or(x.passed) FROM results x WHERE x.subject_id = ? AND x.student_id = e.student_id AND x.published_at IS NOT NULL AND x.withheld_at IS NULL)
      WHEN true THEN 'completed' WHEN false THEN 'failed' ELSE 'registered' END
    FROM enrolments e WHERE e.id = r.enrolment_id AND r.offering_id = ? AND r.status <> 'dropped' AND e.student_id = ANY(?)`, [g.subject_id, g.offering_id, studentIds]);
};

const release = async (trx, actor, g) => {
  need(g, 'approved', `${title(g)}: marks must be approved before release`);
  await notMarker(trx, actor, g, 'release');
  const rows = await trx('results').where({ gradebook_id: g.id, complete: true }).whereIn('student_id', await rosterIds(trx, g)).whereNull('published_at')
    .update({ published_by: actor.id, published_at: trx.fn.now() }).returning(['student_id', 'withheld_at']);
  await moveTo(trx, actor, g, 'released', { released_by: actor.id, released_at: trx.fn.now() });
  const held = await trx('academic_cases').where({ kind: 'misconduct', gradebook_id: g.id }).whereIn('status', ['open', 'under_review']).select('student_id', 'reference');
  for (const c of held) {
    await trx('results').where({ gradebook_id: g.id, student_id: c.student_id }).whereNull('withheld_at')
      .update({ withheld_at: trx.fn.now(), withheld_by: actor.id, withheld_reason: `Misconduct case ${c.reference}` });
  }
  await updateRegistrations(trx, g, rows.map((r) => r.student_id));
  return rows.map((r) => r.student_id);
};
const tellStudents = async (trx, studentIds, subject) => {
  for (const personId of await trx('students').whereIn('id', [...new Set(studentIds)]).pluck('person_id')) {
    await notifyPerson(trx, personId, 'results_published', subject, 'New results have been published. Sign in to see them.', { category: 'results' });
  }
};

export const releaseGradebooks = (actor, ids) => db.transaction(async (trx) => {
  const students = [];
  for (const id of [...new Set(ids)].sort()) {
    const g = await lock(trx, id);
    assertCan(actor, 'results.publish', scopeOf(g));
    students.push(...await release(trx, actor, g));
  }
  await tellStudents(trx, students, 'Results published');
  return students.length;
});
// The template's "publish this class" button: releases everything in the class that has been approved.
export const publishClass = (actor, { classId, termId }) => db.transaction(async (trx) => {
  const rows = await gradebooks(trx).where('g.class_id', classId).whereNot('g.status', 'released').modify((q) => { if (termId) q.where('g.term_id', termId); });
  if (!(await trx('class_groups').where({ id: classId }).first('id'))) throw new HttpError(404, 'Class not found');
  if (!rows.length) {
    if (!can(actor, 'results.publish')) throw new HttpError(403, 'Access denied');
    throw new HttpError(409, 'There are no unpublished results for this class');
  }
  rows.forEach((g) => assertCan(actor, 'results.publish', scopeOf(g)));
  const ready = rows.filter((g) => g.status === 'approved');
  const waiting = rows.filter((g) => g.status !== 'approved').map((g) => ({ gradebookId: g.id, message: `${g.subject_name}: ${g.status}` }));
  if (!ready.length) throw new HttpError(409, 'No results in this class have been approved yet', waiting);
  const students = [];
  for (const g of ready) students.push(...await release(trx, actor, await lock(trx, g.id)));
  await tellStudents(trx, students, `${ready[0].class_name}: results published`);
  return { count: students.length, waiting };
});

export const withhold = async (trx, actor, resultId, reason) => {
  const [r] = await trx('results').where({ id: resultId }).whereNull('withheld_at').update({ withheld_at: trx.fn.now(), withheld_by: actor.id, withheld_reason: reason }).returning('*');
  if (!r) return;
  await updateRegistrationsFor(trx, r);
  await audit(trx, actor, 'result.withheld', 'result', resultId, { after: { reason } });
};
const updateRegistrationsFor = async (trx, r) => updateRegistrations(trx, await loadGradebook(trx, r.gradebook_id), [r.student_id]);
export const setWithheld = (actor, resultId, { withheld, reason }) => db.transaction(async (trx) => {
  const r = await trx('results').where({ id: resultId }).forUpdate().first();
  if (!r) throw new HttpError(404, 'Result not found');
  const g = await loadGradebook(trx, r.gradebook_id);
  assertCan(actor, 'results.withhold', scopeOf(g));
  if (Boolean(r.withheld_at) === withheld) throw new HttpError(409, withheld ? 'This result is already withheld' : 'This result is not withheld');
  if (withheld) return withhold(trx, actor, resultId, reason);
  if (await trx('academic_cases').where({ kind: 'misconduct', student_id: r.student_id, gradebook_id: r.gradebook_id }).whereIn('status', ['open', 'under_review']).first('id')) {
    throw new HttpError(409, 'An open misconduct case still holds this result');
  }
  await trx('results').where({ id: resultId }).update({ withheld_at: null, withheld_by: null, withheld_reason: null });
  await updateRegistrationsFor(trx, r);
  await audit(trx, actor, 'result.restored', 'result', resultId, { before: { reason: r.withheld_reason }, after: { reason } });
  if (r.published_at) await tellStudents(trx, [r.student_id], `${title(g)}: result available`);
});

// ---- Changes after submission ----

export const requestMarkChange = (actor, id, { studentId, marks, reason, evidence }, file) => db.transaction(async (trx) => {
  const g = await lock(trx, id);
  if (!(await canMark(trx, actor, g))) throw new HttpError(403, 'You do not mark this subject');
  if (g.status === 'open') throw new HttpError(409, 'These marks are not submitted yet, so they can be edited directly');
  if (!evidence && !file) throw new HttpError(400, 'Describe the evidence or attach it');
  if (!(await rosterIds(trx, g)).includes(studentId)) throw new HttpError(404, 'Student not found in this class');
  const components = await trx('gradebook_components').where({ gradebook_id: id });
  const clean = marks.map((m) => {
    const c = components.find((x) => x.id === m.componentId);
    if (!c) throw new HttpError(400, 'Unknown component');
    return { componentId: c.id, title: c.title, ...checkMark(c, m) };
  });
  const before = await trx('component_marks').where({ gradebook_id: id, student_id: studentId }).whereIn('component_id', clean.map((m) => m.componentId));
  const saved = file ? await saveFile(trx, file, actor.id) : null;
  return requestApproval(trx, actor, {
    kind: 'result.change', entityType: 'gradebook', entityId: id, reason, scope: scopeOf(g),
    payload: { studentId, marks: clean, before: before.map((m) => ({ componentId: m.component_id, ...brief(m) })), evidence: evidence ?? null, evidenceFileId: saved?.id ?? null },
  });
});
registerApproval('result.change', {
  permission: 'approve.result_change',
  apply: async (trx, r, actor) => {
    const g = await lock(trx, r.entity_id);
    if (g.status === 'open') throw new HttpError(409, 'The marks were returned to the marker, who can now edit them directly');
    const { studentId, marks } = r.payload;
    const components = await trx('gradebook_components').where({ gradebook_id: g.id });
    const old = await trx('component_marks').where({ gradebook_id: g.id, student_id: studentId });
    for (const m of marks) {
      await writeMark(trx, g, components.find((c) => c.id === m.componentId), studentId, {
        state: m.state, score: m.score, note: m.note, from_source: false, entered_by: r.requested_by, change_approval_id: r.id, updated_at: new Date(),
      });
    }
    const before = await trx('results').where({ gradebook_id: g.id, student_id: studentId }).first();
    await recompute(trx, g, [studentId], { approvalId: r.id });
    if (g.status === 'released') {
      await trx('results').where({ gradebook_id: g.id, student_id: studentId, complete: true }).whereNull('published_at').update({ published_by: actor.id, published_at: trx.fn.now() });
      await updateRegistrations(trx, g, [studentId]);
      await tellStudents(trx, [studentId], `${title(g)}: result updated`);
    }
    const after = await trx('results').where({ gradebook_id: g.id, student_id: studentId }).first();
    await audit(trx, actor, 'result.changed', 'result', after.id, {
      before: { percent: before?.percent, grade: before?.grade, marks: old.map((m) => ({ componentId: m.component_id, ...brief(m) })) },
      after: { percent: after.percent, grade: after.grade, marks, reason: r.reason, evidence: r.payload.evidence, evidenceFileId: r.payload.evidenceFileId, approvalId: r.id },
    });
  },
});
export const changeEvidence = async (actor, approvalId) => {
  const r = await db('approval_requests').where({ id: approvalId, kind: 'result.change' }).first();
  const allowed = r && (r.requested_by === actor.id || can(actor, 'approve.result_change', { campusId: r.campus_id, departmentId: r.department_id, programmeId: r.programme_id, cohortId: r.cohort_id }));
  if (!allowed || !r.payload.evidenceFileId) throw new HttpError(404, 'No evidence file');
  await audit(db, actor, 'result.evidence_opened', 'approval_request', approvalId);
  return r.payload.evidenceFileId;
};

// ---- Resits ----

export const createResit = (actor, parentId, { studentIds, components }) => db.transaction(async (trx) => {
  const g = await lock(trx, parentId);
  assertCan(actor, 'assessments.manage', scopeOf(g));
  if (g.kind !== 'main') throw new HttpError(400, 'Open a resit from the original gradebook');
  need(g, 'released', 'Results must be released before a resit is opened');
  const policy = await trx('grading_policies').where({ id: g.policy_id }).first();
  const rows = await trx('results').where({ subject_id: g.subject_id }).whereNotNull('published_at').whereRaw('term_id IS NOT DISTINCT FROM ?::uuid', [g.term_id]);
  // Someone with an approved special consideration sits again as if for the first time, without the mark cap.
  const granted = await trx('academic_cases').where({ kind: 'special_consideration', outcome: 'granted', remedy: 'uncapped_resit' })
    .whereIn('gradebook_id', db('gradebooks').where({ id: parentId }).orWhere({ parent_id: parentId }).select('id')).pluck('student_id');
  const tally = [...new Set(rows.map((r) => r.student_id))].map((studentId) => {
    const own = rows.filter((r) => r.student_id === studentId);
    return { studentId, passed: own.some((r) => r.passed), attempts: own.length, held: own.some((r) => r.withheld_at), uncapped: granted.includes(studentId) };
  });
  const may = (t) => !t.held && (!t.passed || t.uncapped) && t.attempts < policy.rules.resitMaxAttempts;
  const wanted = studentIds ?? tally.filter((t) => may(t)).map((t) => t.studentId);
  const refused = wanted.filter((id) => !tally.some((t) => t.studentId === id && may(t)));
  if (refused.length) throw new HttpError(409, 'Some students passed, have no result, are on hold or have no attempts left', refused.map((studentId) => ({ studentId, message: 'Cannot resit' })));
  if (!wanted.length) throw new HttpError(409, 'No student is due a resit');
  const [resit] = await trx('gradebooks').insert({
    subject_id: g.subject_id, class_id: g.class_id, term_id: g.term_id, kind: 'resit', parent_id: parentId, policy_id: g.policy_id, marker_id: g.marker_id, created_by: actor.id,
  }).returning('*');
  await trx('gradebook_candidates').insert(wanted.map((id) => {
    const t = tally.find((x) => x.studentId === id);
    return { gradebook_id: resit.id, student_id: id, attempt: t.attempts + 1, capped: !t.uncapped };
  }));
  await insertComponents(trx, resit, components ?? [{ title: 'Resit exam', kind: 'final_exam', weight: 100, maxMarks: 100 }]);
  await audit(trx, actor, 'gradebook.resit_opened', 'gradebook', resit.id, { after: { parentId, studentIds: wanted } });
  return detail(trx, actor, resit.id);
});

// ---- Built-in mark sources, used only until the teaching module registers its own ----

if (!markSource('assignment')) {
  registerMarkSource('assignment', {
    describe: async (conn, id) => {
      const a = await conn('assignments').where({ id }).first();
      return a && { title: a.title, subjectId: a.subject_id, outOf: a.total_marks };
    },
    marks: async (conn, id) => (await conn('submissions').where({ assignment_id: id })).map((s) => ({ studentId: s.student_id, score: s.score })),
  });
}
if (!markSource('attendance')) {
  registerMarkSource('attendance', { // sourceId is the subject
    describe: async (conn, id) => {
      const s = await conn('subjects').where({ id }).first();
      return s && { title: `${s.name} attendance`, subjectId: s.id, outOf: 100 };
    },
    marks: async (conn, id) => (await conn('attendance_records as a').join('attendance_registers as r', 'r.id', 'a.register_id').where('r.subject_id', id).whereNot('a.status', 'excused')
      .groupBy('a.student_id').select('a.student_id', conn.raw("round(100.0 * count(*) FILTER (WHERE a.status <> 'absent') / count(*), 2) AS score")))
      .map((r) => ({ studentId: r.student_id, score: r.score })),
  });
}
