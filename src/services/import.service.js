import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { assertCan } from './access.service.js';
import { audit } from './audit.service.js';
import { newStudentNumber } from './student.service.js';

export const COLUMNS = ['studentNumber', 'firstName', 'middleName', 'lastName', 'dateOfBirth', 'gender', 'email', 'phone', 'intakeCode', 'cohortCode', 'status', 'startedOn'];
const STATUSES = ['admitted', 'active', 'deferred', 'suspended', 'withdrawn', 'completed', 'graduated', 'alumni'];
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

const clean = (raw) => Object.fromEntries(COLUMNS.map((c) => [c, String(raw[c] ?? '').trim()]));

const check = async (conn, rows) => {
  const intakes = new Map((await conn('intakes').select('*')).map((i) => [i.code.toLowerCase(), i]));
  const cohorts = new Map((await conn('cohorts').select('*')).map((c) => [c.code.toLowerCase(), c]));
  const numbers = new Set((await conn('students').pluck('student_number')).map((n) => n.toLowerCase()));
  const people = await conn('persons').whereNull('merged_into').select('first_name', 'last_name', 'date_of_birth', 'email');
  const nameKey = (f, l, d) => `${f} ${l} ${d ?? ''}`.toLowerCase();
  const names = new Set(people.map((p) => nameKey(p.first_name, p.last_name, p.date_of_birth)));
  const emails = new Set(people.map((p) => p.email?.toLowerCase()).filter(Boolean));
  const seen = { numbers: new Map(), emails: new Map(), names: new Map() };

  return rows.map((raw, i) => {
    const r = clean(raw);
    const errors = [];
    const warnings = [];
    for (const k of ['firstName', 'lastName', 'intakeCode', 'status', 'startedOn']) if (!r[k]) errors.push(`${k} is missing`);
    for (const k of ['dateOfBirth', 'startedOn']) if (r[k] && !isDate(r[k])) errors.push(`${k} must be a real date written YYYY-MM-DD`);
    if (!r.dateOfBirth) warnings.push('dateOfBirth is missing');
    if (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) errors.push('email is not valid');
    if (r.status && !STATUSES.includes(r.status.toLowerCase())) errors.push(`status must be one of ${STATUSES.join(', ')}`);
    const intake = intakes.get(r.intakeCode.toLowerCase());
    if (r.intakeCode && !intake) errors.push(`intake ${r.intakeCode} does not exist`);
    if (r.cohortCode) {
      const cohort = cohorts.get(r.cohortCode.toLowerCase());
      if (!cohort || (intake && cohort.intake_id !== intake.id)) errors.push(`cohort ${r.cohortCode} does not exist in this intake`);
    }
    const key = nameKey(r.firstName, r.lastName, r.dateOfBirth);
    const repeat = (map, v, text, list) => { if (!v) return; if (map.has(v)) list.push(`${text} repeats row ${map.get(v)}`); else map.set(v, i + 1); };
    repeat(seen.numbers, r.studentNumber.toLowerCase(), 'studentNumber', errors);
    repeat(seen.emails, r.email.toLowerCase(), 'email', errors);
    repeat(seen.names, key, 'name and date of birth', warnings);
    if (r.studentNumber && numbers.has(r.studentNumber.toLowerCase())) errors.push(`student number ${r.studentNumber} already exists`);
    if (r.email && emails.has(r.email.toLowerCase())) errors.push('a person with this email already exists');
    if (names.has(key)) warnings.push('a person with this name and date of birth already exists');
    if (!r.studentNumber) warnings.push('a new student number will be generated');
    return { raw: r, errors, warnings, intake };
  });
};

export const previewImport = (actor, { fileName, rows }) => db.transaction(async (trx) => {
  assertCan(actor, 'imports.manage', {});
  const checked = await check(trx, rows);
  const [batch] = await trx('import_batches').insert({
    file_name: fileName, total_rows: rows.length, error_rows: checked.filter((c) => c.errors.length).length,
    warning_rows: checked.filter((c) => c.warnings.length).length, created_by: actor.id,
  }).returning('*');
  await trx.batchInsert('import_rows', checked.map((c, i) => ({
    batch_id: batch.id, row_number: i + 1, raw: JSON.stringify(c.raw), errors: JSON.stringify(c.errors), warnings: JSON.stringify(c.warnings),
  })), 200);
  await audit(trx, actor, 'import.previewed', 'import_batch', batch.id, { after: { fileName, rows: rows.length } });
  return batch;
});

const lockBatch = async (trx, actor, id, status) => {
  assertCan(actor, 'imports.manage', {});
  const batch = await trx('import_batches').where({ id, kind: 'students' }).forUpdate().first();
  if (!batch) throw new HttpError(404, 'Import not found');
  if (batch.status !== status) throw new HttpError(409, `This import is ${batch.status.replace('_', ' ')}`);
  return batch;
};

// Checks every row again, because records may have changed since the preview.
export const commitImport = (actor, id, { skipErrors = false }) => db.transaction(async (trx) => {
  await lockBatch(trx, actor, id, 'previewed');
  const rows = await trx('import_rows').where({ batch_id: id }).orderBy('row_number');
  const checked = await check(trx, rows.map((r) => r.raw));
  const bad = checked.filter((c) => c.errors.length).length;
  if (bad && !skipErrors) {
    throw new HttpError(409, `${bad} of ${rows.length} rows have errors. Fix them, or choose to skip them`,
      checked.flatMap((c, i) => (c.errors.length ? [{ row: i + 1, message: c.errors.join('; ') }] : [])));
  }
  const cohorts = new Map((await trx('cohorts').select('id', 'code')).map((c) => [c.code.toLowerCase(), c.id]));
  let imported = 0;
  for (const [i, c] of checked.entries()) {
    const row = rows[i];
    if (c.errors.length) {
      await trx('import_rows').where({ id: row.id }).update({ outcome: 'skipped', errors: JSON.stringify(c.errors) });
      continue;
    }
    const r = c.raw;
    const [person] = await trx('persons').insert({
      first_name: r.firstName, middle_name: r.middleName || null, last_name: r.lastName, date_of_birth: r.dateOfBirth || null,
      gender: r.gender || null, email: r.email || null, phone: r.phone || null,
    }).returning('id');
    const [student] = await trx('students').insert({
      person_id: person.id, import_batch_id: id, student_number: r.studentNumber || await newStudentNumber(trx, Number(r.startedOn.slice(0, 4))),
    }).returning('id');
    const [e] = await trx('enrolments').insert({
      student_id: student.id, programme_id: c.intake.programme_id, intake_id: c.intake.id, campus_id: c.intake.campus_id,
      curriculum_version_id: c.intake.curriculum_version_id, cohort_id: r.cohortCode ? cohorts.get(r.cohortCode.toLowerCase()) : null,
      delivery_mode: c.intake.delivery_modes[0], admission_route: 'legacy', status: r.status.toLowerCase(), started_on: r.startedOn, import_batch_id: id,
    }).returning('id');
    await trx('enrolment_history').insert({
      enrolment_id: e.id, change: 'imported', after: JSON.stringify({ status: r.status.toLowerCase() }), reason: `Legacy import, row ${row.row_number}`, changed_by: actor.id,
    });
    await trx('import_rows').where({ id: row.id }).update({ outcome: 'imported', person_id: person.id, student_id: student.id, enrolment_id: e.id });
    imported += 1;
  }
  const [batch] = await trx('import_batches').where({ id })
    .update({ status: 'committed', imported_rows: imported, committed_by: actor.id, committed_at: trx.fn.now() }).returning('*');
  await audit(trx, actor, 'import.committed', 'import_batch', id, { after: { imported, skipped: bad } });
  return batch;
});

// Refuses once anyone has used the imported records, so real work is never removed.
export const rollbackImport = (actor, id, reason) => db.transaction(async (trx) => {
  await lockBatch(trx, actor, id, 'committed');
  const rows = await trx('import_rows').where({ batch_id: id, outcome: 'imported' });
  const enrolmentIds = rows.map((r) => r.enrolment_id);
  const studentIds = rows.map((r) => r.student_id);
  const personIds = rows.map((r) => r.person_id);
  await trx('enrolments').whereIn('id', enrolmentIds).forUpdate().select('id');
  const checks = [
    trx('course_registrations').whereIn('enrolment_id', enrolmentIds).first('id'),
    trx('student_id_cards').whereIn('enrolment_id', enrolmentIds).first('id'),
    trx('enrolment_history').whereIn('enrolment_id', enrolmentIds).whereNot('change', 'imported').first('id'),
    trx('enrolments').whereIn('student_id', studentIds).whereNotIn('id', enrolmentIds).first('id'),
    trx('users').whereIn('person_id', personIds).first('id'),
    trx('applications').whereIn('person_id', personIds).first('id'),
    trx('approval_requests').where({ entity_type: 'enrolment', status: 'pending' }).whereIn('entity_id', enrolmentIds).first('id'),
  ];
  const used = [];
  for (const q of checks) used.push(await q);
  if (used.some(Boolean)) throw new HttpError(409, 'Some imported students already have later activity, so this import can no longer be rolled back');
  await trx.raw("SET LOCAL app.allow_delete = 'import_rollback'");
  await trx('enrolment_history').whereIn('enrolment_id', enrolmentIds).del();
  await trx('enrolments').whereIn('id', enrolmentIds).del();
  await trx('students').whereIn('id', studentIds).del();
  await trx('persons').whereIn('id', personIds).del();
  await trx('import_rows').where({ batch_id: id, outcome: 'imported' }).update({ outcome: 'rolled_back' });
  await trx('import_batches').where({ id }).update({ status: 'rolled_back', rolled_back_by: actor.id, rolled_back_at: trx.fn.now() });
  await audit(trx, actor, 'import.rolled_back', 'import_batch', id, { after: { removed: rows.length, reason } });
});
