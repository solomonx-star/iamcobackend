import { randomBytes } from 'crypto';
import db from '../config/db.js';
import { assertNotHeld } from '../finance/adjustments.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertCan, can, scopeQuery } from './access.service.js';
import { scopeOfApplication, lockApplication, move } from './application.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { intakeScope } from './catalogue.service.js';
import { saveFile } from './file.service.js';
import { notifyPerson } from './notification.service.js';
import { getSetting, nextNumber } from './settings.service.js';

const SCOPE = { campusId: 'e.campus_id', departmentId: 'pr.department_id', programmeId: 'e.programme_id', cohortId: 'e.cohort_id' };
export const scopeOfEnrolment = (e) => ({ campusId: e.campus_id, departmentId: e.department_id, programmeId: e.programme_id, cohortId: e.cohort_id });

const enrolments = (conn = db) => conn('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').join('campuses as c', 'c.id', 'e.campus_id')
  .join('intakes as i', 'i.id', 'e.intake_id').leftJoin('cohorts as co', 'co.id', 'e.cohort_id')
  .select('e.*', 'pr.department_id', 'pr.code as programme_code', 'pr.name as programme_name', 'c.name as campus_name', 'i.code as intake_code',
    'i.name as intake_name', 'co.code as cohort_code', 'co.name as cohort_name');

export const lockEnrolment = async (trx, id) => {
  await trx('enrolments').where({ id }).forUpdate().first('id');
  const e = await enrolments(trx).where('e.id', id).first();
  if (!e) throw new HttpError(404, 'Enrolment not found');
  return e;
};

export const newStudentNumber = async (trx, year) => {
  for (;;) { // imported numbers may already use the next one
    const number = await nextNumber(trx, 'student_number', year);
    if (!(await trx('students').where({ student_number: number }).first('id'))) return number;
  }
};

const assertCohort = async (trx, cohortId, intakeId) => {
  if (!cohortId) return;
  const cohort = await trx('cohorts').where({ id: cohortId, intake_id: intakeId }).forUpdate().first();
  if (!cohort) throw new HttpError(400, 'That cohort belongs to a different intake');
  if (!cohort.capacity) return;
  const { n } = await trx('enrolments').where({ cohort_id: cohortId }).whereIn('status', ['admitted', 'active', 'deferred', 'suspended']).count({ n: '*' }).first();
  if (n >= cohort.capacity) throw new HttpError(409, 'That cohort is full');
};

// ---- Registration of an accepted applicant ----

export const registerStudent = (actor, applicationId, { cohortId, startedOn }) => db.transaction(async (trx) => {
  const a = await lockApplication(trx, applicationId);
  assertCan(actor, 'enrolments.register', { ...scopeOfApplication(a), cohortId });
  if (a.status !== 'offer_accepted') throw new HttpError(409, 'Only an applicant who has accepted an offer can be registered');
  const offer = await trx('offers').where({ application_id: applicationId, status: 'accepted' }).first();
  if (offer.type === 'conditional' && !offer.conditions_met_at) throw new HttpError(409, 'The offer conditions have not been confirmed as met');
  const intake = await trx('intakes').where({ id: a.intake_id }).first();
  await assertCohort(trx, cohortId, intake.id);

  await trx('persons').where({ id: a.person_id }).forUpdate().first('id');
  let student = await trx('students').where({ person_id: a.person_id }).first();
  const isNew = !student;
  if (isNew) {
    [student] = await trx('students')
      .insert({ person_id: a.person_id, student_number: await newStudentNumber(trx, Number(intake.starts_on.slice(0, 4))) }).returning('*');
  }
  const [e] = await trx('enrolments').insert({
    student_id: student.id, application_id: a.id, programme_id: intake.programme_id, intake_id: intake.id, cohort_id: cohortId ?? null,
    campus_id: intake.campus_id, curriculum_version_id: intake.curriculum_version_id, delivery_mode: a.delivery_mode,
    admission_route: a.admission_route, started_on: startedOn ?? intake.starts_on,
  }).returning('*');
  await trx('enrolment_history').insert({ enrolment_id: e.id, change: 'registered', after: JSON.stringify({ status: 'active' }), changed_by: actor.id });
  await move(trx, actor, a, 'registered');
  await trx('users').where({ person_id: a.person_id, portal_role: 'applicant' }).update({ portal_role: 'student' });
  await audit(trx, actor, 'student.registered', 'student', student.id, { after: { studentNumber: student.student_number, enrolmentId: e.id, applicationId } });
  await notifyPerson(trx, a.person_id, 'student_registered', 'You are registered',
    `You are now registered for ${a.programme_name}. Your student number is ${student.student_number}.`);
  return { studentId: student.id, studentNumber: student.student_number, enrolmentId: e.id, newStudent: isNew };
});

// ---- Reading ----

export const listStudents = (actor, f) => {
  const q = scopeQuery(enrolments(), actor, 'students.read', SCOPE).join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id')
    .select('s.student_number', 's.person_id', 'p.first_name', 'p.middle_name', 'p.last_name', 'p.email', 'p.phone', 'p.gender', 'p.date_of_birth');
  const eq = { status: 'e.status', campusId: 'e.campus_id', programmeId: 'e.programme_id', intakeId: 'e.intake_id', cohortId: 'e.cohort_id' };
  for (const [k, col] of Object.entries(eq)) if (f[k]) q.where(col, f[k]);
  if (f.search) {
    const s = like(f.search);
    q.where((w) => w.whereILike('s.student_number', s).orWhereILike('p.email', s).orWhereRaw("p.first_name || ' ' || p.last_name ILIKE ?", [s]));
  }
  return paginate(q, f, ['p.last_name', 'p.first_name', 'e.id']);
};

const loadStudent = async (conn, id) => {
  const s = await conn('students').where({ id }).first();
  if (!s) throw new HttpError(404, 'Student not found');
  return { student: s, list: await enrolments(conn).where('e.student_id', id).orderBy('e.started_on', 'desc') };
};
const assertStudent = (actor, permission, { student, list }) => {
  // A student added directly may have no enrolment yet. Only College-wide staff can see them.
  if (!can(actor, permission) && !list.some((e) => can(actor, permission, scopeOfEnrolment(e)))) throw new HttpError(404, 'Student not found');
  return student;
};

export const studentRecord = async (actor, id) => {
  const loaded = await loadStudent(db, id);
  const own = loaded.student.person_id === actor.personId;
  if (!own) assertStudent(actor, 'students.read', loaded);
  const { student } = loaded;
  // Staff limited to one campus or programme see only the enrolments they cover.
  const list = own ? loaded.list : loaded.list.filter((e) => can(actor, 'students.read', scopeOfEnrolment(e)));
  const ids = list.map((e) => e.id);
  const [person, contacts, education, history, registrations, cards] = await Promise.all([
    db('persons').where({ id: student.person_id }).first(),
    db('emergency_contacts').where({ person_id: student.person_id }),
    db('education_history').where({ person_id: student.person_id }).orderBy('from_year'),
    db('enrolment_history').whereIn('enrolment_id', ids).orderBy('id'),
    db('course_registrations as r').join('courses as c', 'c.id', 'r.course_id').join('academic_terms as t', 't.id', 'r.term_id').whereIn('r.enrolment_id', ids)
      .select('r.*', 'c.code as course_code', 'c.title as course_title', 't.name as term_name').orderBy(['t.starts_on', 'c.code']),
    db('student_id_cards').whereIn('enrolment_id', ids).orderBy('issued_at', 'desc'),
  ]);
  return { student, person, contacts, education, enrolments: list, history: own ? history.map(({ reason, changed_by, ...h }) => h) : history, registrations, cards };
};

export const ownStudentId = async (actor) => {
  const s = await db('students').where({ person_id: actor.personId }).first('id');
  if (!s) throw new HttpError(404, 'You do not have a student record');
  return s.id;
};

// ---- Person details ----

const replaceList = async (trx, table, personId, rows, keys) => {
  if (!rows) return;
  await trx(table).where({ person_id: personId }).del();
  if (rows.length) await trx(table).insert(rows.map((r) => ({ ...pick(r, keys), person_id: personId })));
};
const savePerson = async (trx, actor, personId, body, keys) => {
  const before = await trx('persons').where({ id: personId }).forUpdate().first();
  const patch = pick(body, keys);
  const old = {
    emergencyContacts: body.emergencyContacts && await trx('emergency_contacts').where({ person_id: personId }),
    educationHistory: body.educationHistory && await trx('education_history').where({ person_id: personId }),
  };
  if (Object.keys(patch).length) await trx('persons').where({ id: personId }).update(patch);
  await replaceList(trx, 'emergency_contacts', personId, body.emergencyContacts, ['name', 'relationship', 'phone', 'address']);
  await replaceList(trx, 'education_history', personId, body.educationHistory, ['institution', 'qualification', 'result', 'fromYear', 'toYear']);
  await audit(trx, actor, 'person.updated', 'person', personId, {
    before: { ...Object.fromEntries(Object.keys(patch).map((k) => [k, before[k]])), ...old },
    after: { ...patch, emergencyContacts: body.emergencyContacts, educationHistory: body.educationHistory },
  });
};

const CONTACT = ['phone', 'address'];
const IDENTITY = ['firstName', 'middleName', 'lastName', 'dateOfBirth', 'gender', 'nationality', 'nationalId'];

// Identity details are fixed once an application is in review, because documents are checked against them.
export const updateOwnProfile = (actor, body) => db.transaction(async (trx) => {
  const fixed = await trx('students').where({ person_id: actor.personId }).first('id')
    ?? await trx('applications').where({ person_id: actor.personId }).whereNotIn('status', ['draft', 'rejected', 'withdrawn', 'offer_declined', 'offer_expired']).first('id');
  if (fixed && IDENTITY.some((k) => body[k] !== undefined)) throw new HttpError(403, 'Ask the College to change your name, date of birth or identity details');
  await savePerson(trx, actor, actor.personId, body, fixed ? CONTACT : [...CONTACT, ...IDENTITY]);
});

export const updateStudent = (actor, id, body) => db.transaction(async (trx) => {
  const s = assertStudent(actor, 'students.update', await loadStudent(trx, id));
  await savePerson(trx, actor, s.person_id, body, [...CONTACT, ...IDENTITY, 'email']);
});

export const setPhoto = (actor, id, file) => db.transaction(async (trx) => {
  const s = assertStudent(actor, 'students.update', await loadStudent(trx, id));
  const saved = await saveFile(trx, file, actor.id, { imagesOnly: true });
  await trx('persons').where({ id: s.person_id }).update({ photo_file_id: saved.id });
  await audit(trx, actor, 'student.photo_changed', 'student', id);
});
export const photoOf = async (actor, id) => {
  const loaded = await loadStudent(db, id);
  if (loaded.student.person_id !== actor.personId) assertStudent(actor, 'students.read', loaded);
  return (await db('persons').where({ id: loaded.student.person_id }).first('photo_file_id')).photo_file_id;
};

// A returning student who signed up again has two person records. This joins them into the older one.
export const linkPerson = (actor, applicationId, targetId) => db.transaction(async (trx) => {
  const a = await lockApplication(trx, applicationId);
  assertCan(actor, 'students.update', {});
  const sourceId = a.person_id;
  const people = await trx('persons').whereIn('id', [sourceId, targetId]).orderBy('id').forUpdate();
  const target = people.find((p) => p.id === targetId);
  if (!target || sourceId === targetId || target.merged_into) throw new HttpError(400, 'Choose a different, current person record');
  if (await trx('students').where({ person_id: sourceId }).first()) throw new HttpError(409, 'This applicant already has a student record of their own');
  if (await trx('users').where({ person_id: targetId }).first()) throw new HttpError(409, 'That person already has an account. Ask them to apply with it');
  await trx('applications').where({ person_id: sourceId }).update({ person_id: targetId });
  const isStudent = await trx('students').where({ person_id: targetId }).first();
  await trx('users').where({ person_id: sourceId }).update({ person_id: targetId, ...(isStudent ? { portal_role: 'student' } : {}) });
  await trx('persons').where({ id: sourceId }).update({ merged_into: targetId });
  await audit(trx, actor, 'person.merged', 'person', sourceId, { after: { mergedInto: targetId, applicationId } });
});

// ---- Status changes and transfers ----

const STATUS_MOVES = {
  admitted: ['active', 'deferred', 'withdrawn'],
  active: ['deferred', 'suspended', 'withdrawn', 'completed'],
  deferred: ['active', 'withdrawn'],
  suspended: ['active', 'withdrawn'],
  withdrawn: ['active'],
  completed: ['graduated'],
  graduated: ['alumni'],
};
const checkStatusMove = (e, to) => {
  if (!STATUS_MOVES[e.status]?.includes(to)) throw new HttpError(409, `An enrolment that is ${e.status} cannot become ${to}`);
};
const checkTransfer = async (trx, e, p) => {
  if (!['admitted', 'active', 'deferred'].includes(e.status)) throw new HttpError(409, `An enrolment that is ${e.status} cannot be transferred`);
  const intake = await trx('intakes').where({ id: p.intakeId }).first();
  if (!intake || intake.status === 'draft') throw new HttpError(400, 'Choose an intake that has opened');
  if (intake.id === e.intake_id && (p.cohortId ?? null) === e.cohort_id) throw new HttpError(400, 'The student is already there');
  await assertCohort(trx, p.cohortId, intake.id);
  return intake;
};

export const requestEnrolmentChange = (actor, enrolmentId, body) => db.transaction(async (trx) => {
  const e = await lockEnrolment(trx, enrolmentId);
  const student = await trx('students').where({ id: e.student_id }).first();
  const own = student.person_id === actor.personId;
  if (own) {
    if (body.change !== 'status' || !['deferred', 'withdrawn'].includes(body.status)) throw new HttpError(403, 'You can only ask to defer or withdraw');
  } else assertCan(actor, 'enrolments.request_change', scopeOfEnrolment(e));
  let payload;
  let scope = scopeOfEnrolment(e);
  if (body.change === 'status') {
    checkStatusMove(e, body.status);
    payload = { status: body.status, effectiveOn: body.effectiveOn ?? null };
  } else {
    const intake = await checkTransfer(trx, e, body);
    payload = { intakeId: body.intakeId, cohortId: body.cohortId ?? null };
    // Crossing campus or programme needs an approver whose authority covers both sides.
    const target = { ...(await intakeScope(trx, intake)), cohortId: body.cohortId };
    scope = Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, v === target[k] ? v : undefined]));
  }
  return requestApproval(trx, actor, { kind: `enrolment.${body.change}`, entityType: 'enrolment', entityId: enrolmentId, payload, reason: body.reason, scope });
});

const applyEnrolment = async (trx, r, actor, e, change, before, patch) => {
  await trx('enrolments').where({ id: e.id }).update(patch);
  await trx('enrolment_history').insert({
    enrolment_id: e.id, change, before: JSON.stringify(before), after: JSON.stringify(r.payload), reason: r.reason, approval_id: r.id, changed_by: actor.id,
  });
  await audit(trx, actor, `enrolment.${change}`, 'enrolment', e.id, { before, after: r.payload });
};

registerApproval('enrolment.status', {
  permission: 'approve.enrolment_change',
  apply: async (trx, r, actor) => {
    const e = await lockEnrolment(trx, r.entity_id);
    const to = r.payload.status;
    checkStatusMove(e, to);
    const today = new Date().toISOString().slice(0, 10);
    const date = r.payload.effectiveOn ?? today;
    // Someone who leaves before classes begin ends on the start date.
    const closing = date < e.started_on ? e.started_on : date;
    const ends = ['withdrawn', 'completed'].includes(to) ? closing : ['graduated', 'alumni'].includes(to) ? e.ended_on : null;
    await applyEnrolment(trx, r, actor, e, 'status', { status: e.status }, { status: to, ended_on: ends });
    if (to === 'withdrawn') {
      await trx('course_registrations').where({ enrolment_id: e.id, status: 'registered' })
        .update({ status: 'dropped', dropped_by: actor.id, dropped_at: trx.fn.now() });
    }
    if (!['active', 'admitted'].includes(to)) {
      await trx('student_id_cards').where({ enrolment_id: e.id }).whereNull('revoked_at').update({ revoked_at: trx.fn.now(), revoke_reason: `Enrolment ${to}` });
    }
  },
});
registerApproval('enrolment.transfer', {
  permission: 'approve.enrolment_change',
  apply: async (trx, r, actor) => {
    const e = await lockEnrolment(trx, r.entity_id);
    const intake = await checkTransfer(trx, e, r.payload);
    await applyEnrolment(trx, r, actor, e, 'transfer', { intakeId: e.intake_id, cohortId: e.cohort_id, campusId: e.campus_id, programmeId: e.programme_id,
      curriculumVersionId: e.curriculum_version_id }, {
      intake_id: intake.id, cohort_id: r.payload.cohortId, campus_id: intake.campus_id, programme_id: intake.programme_id,
      // Staying on the same programme keeps the curriculum the student started under.
      curriculum_version_id: intake.programme_id === e.programme_id ? e.curriculum_version_id : intake.curriculum_version_id,
    });
  },
});

// ---- Course registration ----

export const availableOfferings = async (actor, enrolmentId, termId) => {
  const e = await enrolments().where('e.id', enrolmentId).first();
  await assertEnrolmentAccess(db, actor, e, 'students.read');
  return db('course_offerings as o').join('courses as c', 'c.id', 'o.course_id')
    .join('curriculum_courses as cc', (j) => j.on('cc.course_id', 'o.course_id').andOnVal('cc.curriculum_version_id', e.curriculum_version_id))
    .where({ 'o.term_id': termId, 'o.campus_id': e.campus_id, 'o.status': 'open' })
    .where((q) => q.whereNull('o.cohort_id').orWhere('o.cohort_id', e.cohort_id))
    .select('o.*', 'c.code', 'c.title', 'cc.credits', 'cc.is_core', 'cc.stage')
    .select(db.raw("(SELECT count(*) FROM course_registrations r WHERE r.offering_id = o.id AND r.status <> 'dropped') AS registered"))
    .select(db.raw(`(SELECT coalesce(json_agg(json_build_object('weekday', m.weekday, 'startsAt', m.starts_at, 'endsAt', m.ends_at)), '[]')
      FROM offering_meetings m WHERE m.offering_id = o.id) AS meetings`))
    .orderBy(['cc.stage', 'c.code']);
};

const assertEnrolmentAccess = async (conn, actor, e, permission) => {
  if (!e) throw new HttpError(404, 'Enrolment not found');
  const s = await conn('students').where({ id: e.student_id }).first('person_id');
  const own = s.person_id === actor.personId;
  if (!own && !can(actor, permission, scopeOfEnrolment(e))) throw new HttpError(404, 'Enrolment not found');
  return own;
};

// Staff may override prerequisites, capacity and dates by giving a reason. Clashes and duplicates always block.
export const registerCourse = (actor, enrolmentId, { offeringId, overrideReason }) => db.transaction(async (trx) => {
  const e = await lockEnrolment(trx, enrolmentId);
  const own = await assertEnrolmentAccess(trx, actor, e, 'courses.register');
  if (own && overrideReason) throw new HttpError(403, 'Only staff can override registration rules');
  if (e.status !== 'active') throw new HttpError(409, 'Only an active enrolment can register for courses');
  await assertNotHeld(trx, e.student_id, 'registration');

  const o = await trx('course_offerings').where({ id: offeringId }).forUpdate().first();
  if (!o || o.status !== 'open') throw new HttpError(409, 'This course is not open for registration');
  if (o.campus_id !== e.campus_id) throw new HttpError(409, 'This course runs at another campus');
  if (o.cohort_id && o.cohort_id !== e.cohort_id) throw new HttpError(409, 'This course is for another cohort');
  const cc = await trx('curriculum_courses').where({ curriculum_version_id: e.curriculum_version_id, course_id: o.course_id }).first();
  if (!cc) throw new HttpError(409, "This course is not in the student's curriculum");

  const regs = await trx('course_registrations').where({ enrolment_id: e.id }).whereNot('status', 'dropped');
  if (regs.some((r) => r.course_id === o.course_id && (r.term_id === o.term_id || r.status === 'completed'))) {
    throw new HttpError(409, 'Already registered for or completed this course');
  }
  const { rows: clash } = await trx.raw(
    `SELECT c.code FROM course_registrations r JOIN enrolments en ON en.id = r.enrolment_id JOIN offering_meetings m ON m.offering_id = r.offering_id
       JOIN offering_meetings n ON n.offering_id = ? AND n.weekday = m.weekday AND n.starts_at < m.ends_at AND m.starts_at < n.ends_at
       JOIN courses c ON c.id = r.course_id
     WHERE en.student_id = ? AND r.term_id = ? AND r.status = 'registered' LIMIT 1`,
    [offeringId, e.student_id, o.term_id],
  );
  if (clash.length) throw new HttpError(409, `The timetable clashes with ${clash[0].code}`);

  const broken = [];
  const term = await trx('academic_terms').where({ id: o.term_id }).first();
  const now = new Date();
  if (now < term.registration_opens_at || now > term.registration_closes_at) broken.push('Registration is closed for this term');
  const passed = regs.filter((r) => r.status === 'completed').map((r) => r.course_id)
    .concat(await trx('prior_results').where({ enrolment_id: e.id, passed: true }).whereNull('withdrawn_at').pluck('course_id'));
  const missing = cc.prerequisite_course_ids.filter((id) => !passed.includes(id));
  if (missing.length) broken.push(`Prerequisites not completed: ${(await trx('courses').whereIn('id', missing).pluck('code')).join(', ')}`);
  const { n } = await trx('course_registrations').where({ offering_id: o.id }).whereNot('status', 'dropped').count({ n: '*' }).first();
  if (o.capacity && n >= o.capacity) broken.push('This course is full');
  const max = await getSetting('registration.max_credits', trx);
  const load = regs.filter((r) => r.term_id === o.term_id).reduce((t, r) => t + Number(r.credits), Number(cc.credits));
  if (max && load > max) broken.push(`This would exceed ${max} credits for the term`);
  if (broken.length && !overrideReason) throw new HttpError(409, broken[0], broken.map((message) => ({ message })));

  const [row] = await trx('course_registrations').insert({
    enrolment_id: e.id, offering_id: o.id, course_id: o.course_id, term_id: o.term_id, credits: cc.credits, registered_by: actor.id,
    override_reason: broken.length ? overrideReason : null,
  }).returning('*');
  await audit(trx, actor, 'course.registered', 'enrolment', e.id, { after: { offeringId, overrode: broken, overrideReason } });
  return row;
});

export const dropCourse = (actor, enrolmentId, registrationId, { overrideReason }) => db.transaction(async (trx) => {
  const e = await lockEnrolment(trx, enrolmentId);
  const own = await assertEnrolmentAccess(trx, actor, e, 'courses.register');
  const r = await trx('course_registrations').where({ id: registrationId, enrolment_id: e.id, status: 'registered' }).first();
  if (!r) throw new HttpError(404, 'Registration not found');
  const term = await trx('academic_terms').where({ id: r.term_id }).first();
  if (new Date() > term.add_drop_closes_at && (own || !overrideReason)) throw new HttpError(409, 'The add/drop deadline has passed');
  await trx('course_registrations').where({ id: r.id }).update({ status: 'dropped', dropped_by: actor.id, dropped_at: trx.fn.now() });
  await audit(trx, actor, 'course.dropped', 'enrolment', e.id, { after: { registrationId, overrideReason } });
});

// ---- ID cards ----

export const issueCard = (actor, enrolmentId, validUntil) => db.transaction(async (trx) => {
  const e = await lockEnrolment(trx, enrolmentId);
  assertCan(actor, 'id_cards.issue', scopeOfEnrolment(e));
  if (e.status !== 'active') throw new HttpError(409, 'Only an active student can have an ID card');
  await trx('student_id_cards').where({ enrolment_id: e.id }).whereNull('revoked_at').update({ revoked_at: trx.fn.now(), revoke_reason: 'Replaced' });
  const [card] = await trx('student_id_cards')
    .insert({ enrolment_id: e.id, verification_token: randomBytes(18).toString('base64url'), valid_until: validUntil, issued_by: actor.id }).returning('*');
  await audit(trx, actor, 'id_card.issued', 'enrolment', e.id, { after: { cardId: card.id, validUntil } });
  return card;
});

// Public. Confirms the card is genuine and says no more than is printed on it.
export const verifyCard = async (token) => {
  const c = await db('student_id_cards as k').join('enrolments as e', 'e.id', 'k.enrolment_id').join('students as s', 's.id', 'e.student_id')
    .join('persons as p', 'p.id', 's.person_id').join('programmes as pr', 'pr.id', 'e.programme_id').where('k.verification_token', token)
    .first('k.valid_until', 'k.revoked_at', 'e.status', 's.student_number', 'p.first_name', 'p.last_name', 'pr.name as programme');
  if (!c) return { valid: false };
  const valid = !c.revoked_at && c.status === 'active' && c.valid_until >= new Date().toISOString().slice(0, 10);
  return valid ? { valid, name: `${c.first_name} ${c.last_name}`, studentNumber: c.student_number, programme: c.programme, validUntil: c.valid_until } : { valid };
};
