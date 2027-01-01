// Qualification checks for employers and institutions. The QR code on a document answers "is this paper real?".
// This answers "did this person finish here?", and only after the graduate agrees.
import db from '../config/db.js';
import { addDays, fullNameSql, lock, thisYear, today } from '../finance/common.js';
import { assertCan, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { notifyAddress, notifyPerson } from '../services/notification.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import { sameText } from '../utils/crypto.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { FINISHED, hash, newToken } from './common.js';

const SCOPE = { campusId: 'e.campus_id', departmentId: 'pr.department_id', programmeId: 'e.programme_id', cohortId: 'e.cohort_id' };

// The answer is the same whether or not we know the name, so the form cannot be used to find out who studied here.
export const ask = (b) => db.transaction(async (trx) => {
  const code = newToken();
  const reference = await nextNumber(trx, 'verification_request', thisYear());
  const [v] = await trx('verification_requests').insert({
    ...pick(b, ['organisation', 'contactName', 'contactEmail', 'purpose', 'graduateName', 'documentSerial', 'programmeText', 'finishedYear']), reference, access_hash: hash(code),
  }).returning('id');
  await audit(trx, null, 'verification.requested', 'verification_request', v.id, { after: { organisation: b.organisation } });
  await notifyAddress(trx, b.contactEmail, 'verification_received', `Qualification check ${reference}`, `We have received your request ${reference}. We ask the graduate for permission before we answer, so it can take some days.`);
  return { reference, accessCode: code };
});
export const look = async (reference, code) => {
  const v = await db('verification_requests').where({ reference }).first();
  if (!v || !sameText(v.access_hash, hash(code))) throw new HttpError(404, 'No request matches that reference and access code');
  return { reference, status: v.status, askedOn: v.created_at, answeredOn: v.decided_at, result: v.status === 'confirmed' ? v.released : null };
};

const requests = (conn = db) => conn('verification_requests as v').leftJoin('enrolments as e', 'e.id', 'v.enrolment_id').leftJoin('programmes as pr', 'pr.id', 'e.programme_id').leftJoin('students as s', 's.id', 'e.student_id').leftJoin('persons as p', 'p.id', 's.person_id')
  .select('v.*', 'e.campus_id', 'e.programme_id', 'e.cohort_id', 'pr.department_id', 'pr.name as programme_name', 's.student_number', 's.person_id', conn.raw(`${fullNameSql()} as matched_name`));
const plain = ({ access_hash, campus_id, programme_id, cohort_id, department_id, person_id, ...v }) => v;
export const listRequests = async (f) => {
  const q = requests();
  if (f.status) q.where('v.status', f.status);
  const page = await paginate(q, f, ['v.created_at', 'v.id']);
  return { ...page, data: page.data.map(plain) };
};
// Possible matches for staff to choose from. They decide; the system does not guess.
export const candidates = async (actor, id) => {
  const v = await db('verification_requests').where({ id }).first();
  if (!v) throw new HttpError(404, 'Request not found');
  const q = db('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id')
    .leftJoin('academic_documents as d', (j) => j.on('d.enrolment_id', 'e.id').andOn(db.raw("d.kind = 'certificate' AND d.revoked_at IS NULL")))
    .whereIn('e.status', FINISHED).where((w) => {
      w.whereRaw(`${fullNameSql()} ILIKE ?`, [like(v.graduate_name)]).orWhereRaw("concat_ws(' ', p.first_name, p.middle_name, p.last_name) ILIKE ?", [like(v.graduate_name)]);
      if (v.document_serial) w.orWhere('d.serial', v.document_serial);
    });
  return scopeQuery(q, actor, 'students.read', SCOPE).orderBy('e.ended_on', 'desc').limit(20)
    .select('e.id as enrolment_id', 'd.id as document_id', 'd.serial', 's.student_number', 'pr.name as programme_name', 'e.status', 'e.ended_on', db.raw(`${fullNameSql()} as name`));
};
const open = async (trx, id) => {
  await lock(trx, 'verification_requests', id, 'Request');
  const v = await requests(trx).where('v.id', id).first();
  if (v.status !== 'open') throw new HttpError(409, 'This request has already been answered');
  return v;
};
export const matchGraduate = (actor, id, { enrolmentId }) => db.transaction(async (trx) => {
  const v = await open(trx, id);
  if (v.consent === 'granted') throw new HttpError(409, 'The graduate has already agreed for the current match');
  const e = await trx('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as s', 's.id', 'e.student_id').where('e.id', enrolmentId).whereIn('e.status', FINISHED).first('e.*', 'pr.department_id', 's.person_id');
  if (!e) throw new HttpError(404, 'That person has not finished a programme here');
  assertCan(actor, 'verifications.manage', { campusId: e.campus_id, departmentId: e.department_id, programmeId: e.programme_id, cohortId: e.cohort_id });
  const d = await trx('academic_documents').where({ enrolment_id: enrolmentId, kind: 'certificate' }).whereNull('revoked_at').first('id');
  await trx('verification_requests').where({ id }).update({ enrolment_id: enrolmentId, document_id: d?.id ?? null, consent: 'asked', asked_at: trx.fn.now() });
  await audit(trx, actor, 'verification.matched', 'verification_request', id, { after: { enrolmentId } });
  await notifyPerson(trx, e.person_id, 'verification_consent', `${v.organisation} asks about your qualification`, `${v.organisation} asks us to confirm your qualification. Purpose: ${v.purpose}\n\nWe will answer only if you agree. Sign in to allow or refuse.`, { category: 'academic' });
});
export const mine = (actor) => requests().where('s.person_id', actor.personId).whereNot('v.consent', 'not_asked').orderBy('v.created_at', 'desc')
  .then((rows) => rows.map(({ id, reference, organisation, purpose, programme_name, consent, status, created_at }) => ({ id, reference, organisation, purpose, programme_name, consent, status, created_at })));
export const giveConsent = (actor, id, agree) => db.transaction(async (trx) => {
  const v = await open(trx, id);
  if (v.person_id !== actor.personId) throw new HttpError(404, 'Request not found');
  await trx('verification_requests').where({ id }).update({ consent: agree ? 'granted' : 'refused', consent_at: trx.fn.now() });
  await audit(trx, actor, `verification.consent_${agree ? 'granted' : 'refused'}`, 'verification_request', id);
});
// Refusals and silence are not disclosed: the employer is only told that we cannot confirm.
export const decide = (actor, id, { confirm, note }) => db.transaction(async (trx) => {
  const v = await open(trx, id);
  if (v.enrolment_id) assertCan(actor, 'verifications.manage', { campusId: v.campus_id, departmentId: v.department_id, programmeId: v.programme_id, cohortId: v.cohort_id });
  let released = null;
  if (confirm) {
    if (v.consent !== 'granted') throw new HttpError(409, 'The graduate has not agreed to this check');
    const e = await trx('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id').where('e.id', v.enrolment_id)
      .first('e.status', 'e.ended_on', 'pr.name', 'pr.award_level', trx.raw(`${fullNameSql()} as person`));
    if (!FINISHED.includes(e.status)) throw new HttpError(409, 'This enrolment is no longer recorded as finished');
    const d = await trx('academic_documents').where({ enrolment_id: v.enrolment_id, kind: 'certificate' }).whereNull('revoked_at').first('serial');
    const { name: institution } = await trx('institution').first('name');
    released = { name: e.person, programme: e.name, awardLevel: e.award_level, completedOn: e.ended_on, certificateSerial: d?.serial ?? null, institution };
  } else {
    if (!note) throw new HttpError(400, 'Record why the check was not confirmed');
    const days = await getSetting('verifications.student_consent_days', trx);
    if (v.consent === 'asked' && addDays(v.asked_at.toISOString().slice(0, 10), days) > today()) throw new HttpError(409, `The graduate has ${days} days to answer`);
  }
  await trx('verification_requests').where({ id }).update({ status: confirm ? 'confirmed' : 'not_confirmed', released: released && JSON.stringify(released), staff_note: note ?? null, decided_by: actor.id, decided_at: trx.fn.now() });
  await audit(trx, actor, `verification.${confirm ? 'confirmed' : 'not_confirmed'}`, 'verification_request', id, { after: { note } });
  await notifyAddress(trx, v.contact_email, 'verification_answered', `Qualification check ${v.reference}`, `Your request ${v.reference} has been answered. Use your reference and access code to read the answer.`);
});
