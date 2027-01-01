// Transcripts and certificates: numbered, frozen when issued, checked by anyone holding the QR code, revoked but never edited.
import { randomBytes } from 'crypto';
import db from '../config/db.js';
import { assertNotHeld } from '../finance/adjustments.js';
import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { standingOf } from './board.service.js';
import { notifyPerson } from './notification.service.js';
import { ownStudent } from './people.service.js';
import { getSetting, nextNumber } from './settings.service.js';
import { lockEnrolment, scopeOfEnrolment } from './student.service.js';

const today = () => new Date().toISOString().slice(0, 10);

const personOf = (conn, studentId) => conn('students as s').join('persons as p', 'p.id', 's.person_id').where('s.id', studentId).first('s.student_number', 's.person_id', 'p.first_name', 'p.middle_name', 'p.last_name', 'p.date_of_birth');
// What the document will say. Refuses when something on it would not be official yet.
const compose = async (trx, e, kind) => {
  await assertNotHeld(trx, e.student_id, kind);
  const signatories = await getSetting('documents.signatories', trx);
  if (!signatories?.length) throw new HttpError(409, 'Add the approved signatories in settings first (documents.signatories)');
  const s = await standingOf(trx, e);
  const used = await trx('grading_policies').whereIn('id', trx('gradebooks').whereIn('id', s.rows.map((r) => r.gradebook_id).filter(Boolean)).select('policy_id'));
  if (!s.policy.approval_id || used.some((p) => !p.approval_id)) throw new HttpError(409, 'The grading policy is still provisional. Management must approve it, and results graded under it, before official documents are issued');
  if (s.withheld) throw new HttpError(409, 'A result is on hold for this student');
  if (!s.rows.length) throw new HttpError(409, 'This student has no published results');
  const [p, institution] = [await personOf(trx, e.student_id), await trx('institution').first()];
  const common = {
    institution: { name: institution.name, address: institution.address, website: institution.website }, name: [p.first_name, p.middle_name, p.last_name].filter(Boolean).join(' '), studentNumber: p.student_number,
    programme: e.programme_name, campus: e.campus_name, signatories, issuedOn: today(),
  };
  if (kind === 'certificate') {
    if (!['completed', 'graduated', 'alumni'].includes(e.status)) throw new HttpError(409, 'Only a student who has completed the programme can receive a certificate');
    return { ...common, classification: s.classification, completedOn: e.ended_on };
  }
  return {
    ...common, dateOfBirth: p.date_of_birth, status: e.status, startedOn: e.started_on, endedOn: e.ended_on, averagePercent: s.averagePercent, gpa: s.policy.rules.averageBasis === 'gpa' ? s.gpa : null,
    creditsEarned: s.creditsEarned, scale: s.policy.bands, passMark: s.policy.pass_mark,
    terms: s.terms.map((t) => ({
      term: t.term, year: t.year, gpa: s.policy.rules.averageBasis === 'gpa' ? t.gpa : null, averagePercent: t.averagePercent,
      results: t.results.map((r) => ({ code: r.code, title: r.title, credits: r.credits, percent: r.percent, grade: r.grade, gradePoint: r.grade_point, passed: r.passed, attempt: r.attempt })),
    })),
  };
};

const issue = async (trx, actor, e, kind, { approvalId = null, replacesId = null, reason } = {}) => {
  const content = await compose(trx, e, kind);
  if (replacesId) await revokeRow(trx, actor, replacesId, `Replaced: ${reason}`);
  const [d] = await trx('academic_documents').insert({
    kind, serial: await nextNumber(trx, kind, new Date().getFullYear()), enrolment_id: e.id, content: JSON.stringify(content), verification_token: randomBytes(18).toString('base64url'), issued_by: actor.id, approval_id: approvalId, replaces_id: replacesId,
  }).returning('*');
  await audit(trx, actor, `${kind}.issued`, 'academic_document', d.id, { after: { serial: d.serial, enrolmentId: e.id, replacesId } });
  await notifyPerson(trx, (await personOf(trx, e.student_id)).person_id, 'document_issued', `Your ${kind} is ready`, `Your ${kind} ${d.serial} has been issued. Sign in to download it.`, { category: 'academic' });
  return d;
};
const replaced = async (trx, replacesId, enrolmentId, kind) => {
  if (!replacesId) return;
  if (!(await trx('academic_documents').where({ id: replacesId, enrolment_id: enrolmentId, kind }).whereNull('revoked_at').first('id'))) throw new HttpError(409, 'The document to replace is not live for this student');
};

export const issueTranscript = (actor, { enrolmentId, replacesId, reason }) => db.transaction(async (trx) => {
  const e = await lockEnrolment(trx, enrolmentId);
  assertCan(actor, 'academic_documents.issue', scopeOfEnrolment(e));
  await replaced(trx, replacesId, enrolmentId, 'transcript');
  if (replacesId && !reason) throw new HttpError(400, 'Say why the transcript is being reissued');
  return view(await issue(trx, actor, e, 'transcript', { replacesId, reason }));
});
export const requestCertificate = (actor, { enrolmentId, replacesId, reason }) => db.transaction(async (trx) => {
  const e = await lockEnrolment(trx, enrolmentId);
  assertCan(actor, 'academic_documents.issue', scopeOfEnrolment(e));
  await compose(trx, e, 'certificate'); // fail now, not when someone approves it
  await replaced(trx, replacesId, enrolmentId, 'certificate');
  if (!replacesId && await trx('academic_documents').where({ enrolment_id: e.id, kind: 'certificate' }).whereNull('revoked_at').first('id')) {
    throw new HttpError(409, 'This student already has a certificate. Send replacesId to reissue it');
  }
  return requestApproval(trx, actor, { kind: 'certificate.issue', entityType: 'enrolment', entityId: e.id, payload: { replacesId: replacesId ?? null }, reason, scope: scopeOfEnrolment(e) });
});
registerApproval('certificate.issue', {
  permission: 'approve.certificate',
  apply: async (trx, r, actor) => {
    await replaced(trx, r.payload.replacesId, r.entity_id, 'certificate');
    await issue(trx, actor, await lockEnrolment(trx, r.entity_id), 'certificate', { approvalId: r.id, replacesId: r.payload.replacesId, reason: r.reason });
  },
});

const revokeRow = async (trx, actor, id, reason) => {
  await trx('academic_documents').where({ id }).update({ revoked_at: trx.fn.now(), revoked_by: actor.id, revoke_reason: reason });
  await audit(trx, actor, 'academic_document.revoked', 'academic_document', id, { after: { reason } });
};
// Stopping a wrong document from verifying must be immediate, so it needs no second person.
export const revoke = (actor, id, reason) => db.transaction(async (trx) => {
  const d = await trx('academic_documents').where({ id }).forUpdate().first();
  if (!d) throw new HttpError(404, 'Document not found');
  assertCan(actor, 'academic_documents.issue', scopeOfEnrolment(await lockEnrolment(trx, d.enrolment_id)));
  if (d.revoked_at) throw new HttpError(409, 'This document is already revoked');
  await revokeRow(trx, actor, id, reason);
});

// ---- Reading ----

export const verifyUrl = async (token, conn = db) => {
  const page = await getSetting('documents.verify_url', conn);
  return page ? `${page}${token}` : `${(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/v1/academics/verify/${token}`;
};
const view = ({ replaces_id, ...d }) => ({ ...out(d), replacesId: replaces_id, status: d.revoked_at ? 'revoked' : 'issued' });

export const listDocuments = async (actor, { enrolmentId, kind, serial }) => {
  const rows = await db('academic_documents as d').join('enrolments as e', 'e.id', 'd.enrolment_id').join('programmes as pr', 'pr.id', 'e.programme_id').modify((q) => {
    if (enrolmentId) q.where('d.enrolment_id', enrolmentId); if (kind) q.where('d.kind', kind); if (serial) q.where('d.serial', serial);
  }).select('d.id', 'd.kind', 'd.serial', 'd.enrolment_id', 'd.issued_at', 'd.revoked_at', 'd.revoke_reason', 'd.replaces_id', db.raw("d.content->>'name' as name"), 'e.campus_id', 'e.programme_id', 'e.cohort_id', 'pr.department_id')
    .orderBy('d.issued_at', 'desc').limit(1000);
  return rows.filter((d) => can(actor, 'academic_documents.read', scopeOfEnrolment(d))).map(({ campus_id, programme_id, cohort_id, department_id, ...d }) => view(d));
};
export const myDocuments = async (actor) => {
  const s = await ownStudent(actor);
  return outAll(await db('academic_documents as d').join('enrolments as e', 'e.id', 'd.enrolment_id').where('e.student_id', s.id).whereNull('d.revoked_at').select('d.id', 'd.kind', 'd.serial', 'd.issued_at', db.raw("d.content->>'programme' as programme")).orderBy('d.issued_at', 'desc'));
};
export const getDocument = async (actor, id) => {
  const d = await db('academic_documents as d').join('enrolments as e', 'e.id', 'd.enrolment_id').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as s', 's.id', 'e.student_id').where('d.id', id)
    .first('d.*', 's.person_id', 'e.campus_id', 'e.programme_id', 'e.cohort_id', 'pr.department_id');
  const own = d?.person_id === actor.personId;
  if (!d || (own ? d.revoked_at : !can(actor, 'academic_documents.read', scopeOfEnrolment(d)))) throw new HttpError(404, 'Document not found');
  const { person_id, campus_id, programme_id, cohort_id, department_id, ...doc } = d;
  return { ...view(doc), verifyUrl: await verifyUrl(d.verification_token) };
};
export const openDocument = async (actor, id) => {
  const d = await getDocument(actor, id);
  await audit(db, actor, 'academic_document.downloaded', 'academic_document', id);
  return d;
};

// Public. Says only what someone holding the paper already sees, and never the marks.
export const verify = async (token) => {
  const d = await db('academic_documents').where({ verification_token: token }).first();
  if (!d) return { valid: false, status: 'not_found' };
  await db('document_verifications').insert({ document_id: d.id, valid: !d.revoked_at });
  if (d.revoked_at) return { valid: false, status: 'revoked' };
  const c = d.content;
  return { valid: true, status: 'issued', type: d.kind, serial: d.serial, name: c.name, programme: c.programme, institution: c.institution.name, issuedOn: c.issuedOn };
};
