import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { pick } from '../utils/rows.js';
import { audit } from './audit.service.js';
import { assertCan, can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';

const found = (row, name) => { if (!row) throw new HttpError(404, `${name} not found`); return row; };

const insert = async (trx, actor, table, type, row) => {
  const [created] = await trx(table).insert(row).returning('*');
  await audit(trx, actor, `${type}.created`, type, created.id, { after: created });
  return created;
};
const update = async (trx, actor, table, type, before, patch) => {
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const [after] = await trx(table).where({ id: before.id }).update(patch).returning('*');
  await audit(trx, actor, `${type}.updated`, type, before.id, { before, after });
  return after;
};

// Plain records that only need an audit entry. `scope` maps a row to the access it requires.
const SIMPLE = {
  campus: { table: 'campuses', keys: ['code', 'name', 'address', 'phone', 'email', 'whatsapp', 'mapUrl', 'status'], permission: 'config.manage', scope: () => ({}) },
  department: { table: 'departments', keys: ['code', 'name', 'status'], permission: 'config.manage', scope: () => ({}) },
  programme: {
    table: 'programmes', permission: 'catalogue.manage',
    keys: ['code', 'name', 'awardLevel', 'departmentId', 'description', 'durationText', 'entryRequirementsText', 'status'],
    scope: (r) => ({ departmentId: r.department_id, programmeId: r.id }),
  },
  // Courses are shared between programmes, so any catalogue manager may edit them.
  course: {
    table: 'courses', permission: 'catalogue.manage', scope: null,
    keys: ['code', 'title', 'description', 'learningOutcomes', 'credits', 'contactHours', 'practicalHours', 'status'],
  },
  academic_year: { table: 'academic_years', keys: ['name', 'startsOn', 'endsOn'], permission: 'calendar.manage', scope: () => ({}) },
  academic_term: {
    table: 'academic_terms', permission: 'calendar.manage', scope: () => ({}),
    keys: ['academicYearId', 'name', 'type', 'startsOn', 'endsOn', 'registrationOpensAt', 'registrationClosesAt', 'addDropClosesAt'],
  },
};

export const createSimple = (actor, type, body) => db.transaction((trx) => {
  const t = SIMPLE[type];
  const row = pick(body, t.keys);
  if (t.scope) assertCan(actor, t.permission, t.scope(row));
  if (type === 'programme' && ![undefined, 'draft'].includes(row.status)) throw new HttpError(400, 'A programme starts as a draft');
  return insert(trx, actor, t.table, type, row);
});

export const updateSimple = (actor, type, id, body) => db.transaction(async (trx) => {
  const t = SIMPLE[type];
  const before = found(await trx(t.table).where({ id }).forUpdate().first(), type.replace('_', ' '));
  const patch = pick(body, t.keys);
  if (t.scope) {
    assertCan(actor, t.permission, t.scope(before));
    assertCan(actor, t.permission, t.scope({ ...before, ...patch }));
  }
  // Pausing, retiring and reopening are ordinary changes. Opening a new programme needs a second person.
  if (type === 'programme' && before.status === 'draft' && patch.status && patch.status !== 'draft') {
    throw new HttpError(409, 'A new programme opens through an approval. Use its activation request');
  }
  return update(trx, actor, t.table, type, before, patch);
});

export const requestActivation = (actor, programmeId, reason) => db.transaction(async (trx) => {
  const scope = await curriculumScope(trx, programmeId);
  assertCan(actor, 'catalogue.manage', scope);
  const p = await trx('programmes').where({ id: programmeId }).first();
  if (p.status !== 'draft') throw new HttpError(409, `This programme is already ${p.status}`);
  return requestApproval(trx, actor, { kind: 'programme.activate', entityType: 'programme', entityId: programmeId, reason, scope });
});
registerApproval('programme.activate', {
  permission: 'approve.programme',
  apply: async (trx, r, actor) => {
    await trx('programmes').where({ id: r.entity_id, status: 'draft' }).update({ status: 'active' });
    await audit(trx, actor, 'programme.activated', 'programme', r.entity_id, { after: { approvalId: r.id } });
  },
});

// ---- Curricula ----

export const getCurriculum = async (id, conn = db) => {
  const version = found(await conn('curriculum_versions').where({ id }).first(), 'Curriculum');
  const courses = await conn('curriculum_courses as cc').join('courses as c', 'c.id', 'cc.course_id')
    .where('cc.curriculum_version_id', id).orderBy(['cc.stage', 'cc.term_number', 'c.code']).select('cc.*', 'c.code', 'c.title');
  return { version, courses };
};

export const curriculumScope = async (trx, programmeId) => {
  const p = found(await trx('programmes').where({ id: programmeId }).first(), 'Programme');
  return { departmentId: p.department_id, programmeId: p.id };
};

const writeCourses = async (trx, versionId, courses) => {
  await trx('curriculum_courses').where({ curriculum_version_id: versionId }).del();
  const ids = new Set(courses.map((c) => c.courseId));
  if (ids.size !== courses.length) throw new HttpError(400, 'A course appears twice in this curriculum');
  for (const c of courses) {
    const course = found(await trx('courses').where({ id: c.courseId, status: 'active' }).first(), 'Course');
    const prerequisites = c.prerequisiteCourseIds ?? [];
    if (prerequisites.some((p) => p === c.courseId || !ids.has(p))) {
      throw new HttpError(400, `Prerequisites of ${course.code} must be other courses in this curriculum`);
    }
    await trx('curriculum_courses').insert({
      curriculum_version_id: versionId, course_id: c.courseId, stage: c.stage ?? 1, term_number: c.termNumber ?? 1,
      is_core: c.isCore ?? true, credits: c.credits ?? course.credits, prerequisite_course_ids: prerequisites,
    });
  }
};

export const createCurriculum = (actor, programmeId, body) => db.transaction(async (trx) => {
  assertCan(actor, 'catalogue.manage', await curriculumScope(trx, programmeId));
  await trx('programmes').where({ id: programmeId }).forUpdate().first();
  const { max } = await trx('curriculum_versions').where({ programme_id: programmeId }).max('version').first();
  const version = await insert(trx, actor, 'curriculum_versions', 'curriculum', {
    programme_id: programmeId, version: (max ?? 0) + 1, effective_from: body.effectiveFrom ?? null, review_on: body.reviewOn ?? null,
    rules: JSON.stringify(body.rules ?? {}),
  });
  await writeCourses(trx, version.id, body.courses ?? []);
  return getCurriculum(version.id, trx);
});

export const updateCurriculum = (actor, id, body) => db.transaction(async (trx) => {
  const before = found(await trx('curriculum_versions').where({ id }).forUpdate().first(), 'Curriculum');
  assertCan(actor, 'catalogue.manage', await curriculumScope(trx, before.programme_id));
  if (before.status !== 'draft') throw new HttpError(409, 'Only a draft curriculum can be changed. Create a new version instead');
  const patch = pick(body, ['effectiveFrom', 'reviewOn']);
  if (body.rules) patch.rules = JSON.stringify(body.rules);
  if (Object.keys(patch).length) await trx('curriculum_versions').where({ id }).update(patch);
  if (body.courses) await writeCourses(trx, id, body.courses);
  await audit(trx, actor, 'curriculum.updated', 'curriculum', id, { after: body });
  return getCurriculum(id, trx);
});

export const submitCurriculum = (actor, id, reason) => db.transaction(async (trx) => {
  const v = found(await trx('curriculum_versions').where({ id }).forUpdate().first(), 'Curriculum');
  const scope = await curriculumScope(trx, v.programme_id);
  assertCan(actor, 'catalogue.manage', scope);
  if (v.status !== 'draft') throw new HttpError(409, `This curriculum is already ${v.status}`);
  if (!(await trx('curriculum_courses').where({ curriculum_version_id: id }).first())) throw new HttpError(409, 'Add courses before submitting');
  await trx('curriculum_versions').where({ id }).update({ status: 'submitted' });
  return requestApproval(trx, actor, { kind: 'curriculum.approve', entityType: 'curriculum', entityId: id, reason, scope });
});

// Students already on it carry on. It can no longer be chosen for a new intake.
export const retireCurriculum = (actor, id, reason) => db.transaction(async (trx) => {
  const v = found(await trx('curriculum_versions').where({ id }).forUpdate().first(), 'Curriculum');
  assertCan(actor, 'catalogue.manage', await curriculumScope(trx, v.programme_id));
  if (v.status !== 'approved') throw new HttpError(409, 'Only an approved curriculum can be retired');
  if (await trx('intakes').where({ curriculum_version_id: id }).whereNot('status', 'closed').first('id')) throw new HttpError(409, 'An intake that has not closed still uses this curriculum');
  await trx('curriculum_versions').where({ id }).update({ status: 'retired' });
  await audit(trx, actor, 'curriculum.retired', 'curriculum', id, { before: { status: v.status }, after: { status: 'retired', reason } });
});

registerApproval('curriculum.approve', {
  permission: 'approve.curriculum',
  apply: (trx, r) => trx('curriculum_versions').where({ id: r.entity_id }).update({ status: 'approved' }),
  reject: (trx, r) => trx('curriculum_versions').where({ id: r.entity_id }).update({ status: 'draft' }),
});

// ---- Intakes, cohorts, forms ----

export const intakeScope = async (trx, intake) => {
  const p = found(await trx('programmes').where({ id: intake.programme_id }).first(), 'Programme');
  return { campusId: intake.campus_id, departmentId: p.department_id, programmeId: p.id };
};

const INTAKE_KEYS = ['code', 'name', 'programmeId', 'campusId', 'academicYearId', 'curriculumVersionId', 'deliveryModes', 'applicationsOpenAt',
  'applicationsCloseAt', 'startsOn', 'capacity', 'applicationFee', 'status'];

export const createIntake = (actor, body) => db.transaction(async (trx) => {
  const row = pick(body, INTAKE_KEYS);
  if (row.status && row.status !== 'draft') throw new HttpError(400, 'An intake starts as a draft');
  assertCan(actor, 'intakes.manage', await intakeScope(trx, row));
  return insert(trx, actor, 'intakes', 'intake', row);
});

export const updateIntake = (actor, id, body) => db.transaction(async (trx) => {
  const before = found(await trx('intakes').where({ id }).forUpdate().first(), 'Intake');
  const patch = pick(body, INTAKE_KEYS);
  const after = { ...before, ...patch };
  assertCan(actor, 'intakes.manage', await intakeScope(trx, before));
  assertCan(actor, 'intakes.manage', await intakeScope(trx, after));
  if (before.status !== 'draft') {
    // Applicants have already relied on these. Changing the fee later also needs finance approval.
    const fixed = ['programme_id', 'campus_id', 'curriculum_version_id', 'application_fee'];
    const clash = fixed.find((k) => patch[k] !== undefined && String(patch[k]) !== String(before[k])
      && !(k === 'application_fee' && Number(patch[k]) === Number(before[k])));
    if (clash) throw new HttpError(409, `The ${clash.replace(/_id$/, '').replace(/_/g, ' ')} cannot change after the intake has opened`);
    if (patch.status === 'draft') throw new HttpError(409, 'An opened intake cannot return to draft');
  }
  if (patch.status === 'open') {
    const programme = await trx('programmes').where({ id: after.programme_id }).first();
    const curriculum = await trx('curriculum_versions').where({ id: after.curriculum_version_id }).first();
    const campus = await trx('campuses').where({ id: after.campus_id }).first();
    if (programme.status !== 'active') throw new HttpError(409, 'The programme must be active before its intake opens');
    if (curriculum.status !== 'approved') throw new HttpError(409, 'The curriculum must be approved before its intake opens');
    if (campus.status !== 'active') throw new HttpError(409, 'The campus must be confirmed as active before its intake opens');
    found(await findForm(trx, after), 'Application form for this intake');
  }
  return update(trx, actor, 'intakes', 'intake', before, patch);
});

export const createCohort = (actor, intakeId, body) => db.transaction(async (trx) => {
  const intake = found(await trx('intakes').where({ id: intakeId }).first(), 'Intake');
  assertCan(actor, 'intakes.manage', await intakeScope(trx, intake));
  return insert(trx, actor, 'cohorts', 'cohort', { ...pick(body, ['code', 'name', 'capacity']), intake_id: intakeId });
});

// The most specific active form wins: intake, then programme, then the College-wide default.
export const findForm = (conn, intake) => conn('application_forms').where({ is_active: true })
  .where((q) => q.where('intake_id', intake.id).orWhere('programme_id', intake.programme_id)
    .orWhere((d) => d.whereNull('intake_id').whereNull('programme_id')))
  .orderByRaw('(intake_id IS NOT NULL) DESC, (programme_id IS NOT NULL) DESC').first();

// Saving a form retires the one it replaces. Applications keep the form they were started on.
export const saveForm = (actor, body) => db.transaction(async (trx) => {
  const target = { intake_id: body.intakeId ?? null, programme_id: body.programmeId ?? null };
  let scope = {};
  if (target.intake_id) scope = await intakeScope(trx, found(await trx('intakes').where({ id: target.intake_id }).first(), 'Intake'));
  else if (target.programme_id) scope = await curriculumScope(trx, target.programme_id);
  assertCan(actor, 'intakes.manage', scope);
  for (const list of [body.fields ?? [], body.documents ?? [], body.requirements ?? []]) {
    const keys = list.map((i) => i.key);
    if (keys.some((k) => !/^[a-z][a-zA-Z0-9_]*$/.test(k ?? '')) || new Set(keys).size !== keys.length || list.some((i) => !i.label)) {
      throw new HttpError(400, 'Every form item needs a label and a unique key made of letters, numbers and underscores');
    }
  }
  const types = ['text', 'textarea', 'number', 'date', 'select', 'boolean', 'email', 'phone'];
  const bad = (body.fields ?? []).find((f) => !types.includes(f.type) || (f.type === 'select' && !f.options?.length));
  if (bad) throw new HttpError(400, `Field "${bad.key}" has an unknown type or no options`);
  await trx('application_forms').where({ ...target, is_active: true }).update({ is_active: false });
  return insert(trx, actor, 'application_forms', 'application_form', {
    ...target, name: body.name, fields: JSON.stringify(body.fields ?? []), documents: JSON.stringify(body.documents ?? []),
    requirements: JSON.stringify(body.requirements ?? []),
  });
});

// ---- Course offerings ----

export const assertOfferingManager = async (trx, actor, row) => {
  if (row.cohort_id) {
    const cohort = found(await trx('cohorts as c').join('intakes as i', 'i.id', 'c.intake_id').where('c.id', row.cohort_id).first('i.programme_id', 'i.campus_id'), 'Cohort');
    return assertCan(actor, 'offerings.manage', { ...(await intakeScope(trx, cohort)), cohortId: row.cohort_id, campusId: row.campus_id });
  }
  if (can(actor, 'offerings.manage', { campusId: row.campus_id })) return undefined;
  // Without a cohort, a department or programme scoped manager still has to name a programme that teaches the course.
  const programmes = await trx('curriculum_courses as cc').join('curriculum_versions as v', 'v.id', 'cc.curriculum_version_id')
    .join('programmes as p', 'p.id', 'v.programme_id').where('cc.course_id', row.course_id).distinct('p.id', 'p.department_id');
  if (!programmes.some((p) => can(actor, 'offerings.manage', { campusId: row.campus_id, departmentId: p.department_id, programmeId: p.id }))) throw new HttpError(403, 'Access denied');
  return undefined;
};
export const createOffering = (actor, body) => db.transaction(async (trx) => {
  const row = pick(body, ['courseId', 'termId', 'campusId', 'cohortId', 'section', 'deliveryMode', 'capacity', 'studyPattern']);
  await assertOfferingManager(trx, actor, row);
  const offering = await insert(trx, actor, 'course_offerings', 'course_offering', row);
  for (const m of body.meetings ?? []) {
    await trx('offering_meetings').insert({ offering_id: offering.id, weekday: m.weekday, starts_at: m.startsAt, ends_at: m.endsAt });
  }
  return offering;
});
