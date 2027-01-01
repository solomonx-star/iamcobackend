import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { outAll, pick } from '../utils/rows.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { endSessions } from './user.service.js';
import { getSetting } from './settings.service.js';

const found = (row, name) => { if (!row) throw new HttpError(404, `${name} not found`); return row; };

const dueDate = async (trx) => new Date(Date.now() + (await getSetting('privacy.response_days', trx)) * 86_400_000);
export const createRequest = (actor, body) => db.transaction(async (trx) => {
  const [r] = await trx('privacy_requests').insert({ ...pick(body, ['kind', 'details']), user_id: actor.id, created_by: actor.id, due_at: await dueDate(trx) }).returning('*');
  await audit(trx, actor, 'privacy.requested', 'privacy_request', r.id, { after: { kind: r.kind } });
  return r;
});
// For someone without an account who wrote or came in. Staff say how they checked who it was.
export const recordRequest = (actor, body) => db.transaction(async (trx) => {
  if (body.leadId) found(await trx('leads').where({ id: body.leadId }).first('id'), 'Enquiry');
  const [r] = await trx('privacy_requests').insert({
    ...pick(body, ['kind', 'details', 'contactName', 'contactEmail', 'identityCheck', 'leadId']), created_by: actor.id, due_at: await dueDate(trx),
  }).returning('*');
  await audit(trx, actor, 'privacy.requested', 'privacy_request', r.id, { after: { kind: r.kind } });
  return r;
});
export const listRequests = (f) => db('privacy_requests').modify((q) => { if (f.status) q.where({ status: f.status }); }).orderBy('due_at').limit(500);
export const myRequests = (actor) => db('privacy_requests').where({ user_id: actor.id }).orderBy('created_at', 'desc').select('id', 'kind', 'details', 'status', 'due_at', 'outcome_note', 'created_at', 'closed_at');
export const closeRequest = (actor, id, { status, note }) => db.transaction(async (trx) => {
  const r = found(await trx('privacy_requests').where({ id }).forUpdate().first(), 'Request');
  if (r.status !== 'open') throw new HttpError(409, `This request is already ${r.status}`);
  if (status === 'fulfilled' && r.kind === 'erasure') throw new HttpError(409, 'An erasure is completed through its approval');
  await trx('privacy_requests').where({ id }).update({ status, outcome_note: note, closed_by: actor.id, closed_at: trx.fn.now() });
  await audit(trx, actor, `privacy.${status}`, 'privacy_request', id);
});

// ---- A copy of everything held about a person ----

// Other modules add their own: registerPersonalData('name', (conn, { personId, userId, studentId, email }) => rows)
const sources = {};
export const registerPersonalData = (name, read) => { sources[name] = read; };
registerPersonalData('person', (c, s) => s.personId && c('persons').where({ id: s.personId }).select('first_name', 'middle_name', 'last_name', 'date_of_birth', 'gender', 'nationality', 'national_id', 'email', 'phone', 'address', 'created_at'));
registerPersonalData('account', (c, s) => s.userId && c('users').where({ id: s.userId }).select('email', 'portal_role', 'status', 'email_verified_at', 'last_login_at', 'created_at'));
registerPersonalData('emergencyContacts', (c, s) => s.personId && c('emergency_contacts').where({ person_id: s.personId }).select('name', 'relationship', 'phone', 'address'));
registerPersonalData('education', (c, s) => s.personId && c('education_history').where({ person_id: s.personId }).select('institution', 'qualification', 'result', 'from_year', 'to_year'));
registerPersonalData('applications', (c, s) => s.personId && c('applications').where({ person_id: s.personId }).select('reference', 'status', 'answers', 'delivery_mode', 'submitted_at', 'created_at'));
registerPersonalData('student', (c, s) => s.studentId && c('students').where({ id: s.studentId }).select('student_number', 'created_at'));
registerPersonalData('enrolments', (c, s) => s.studentId && c('enrolments as e').join('programmes as p', 'p.id', 'e.programme_id').where('e.student_id', s.studentId).select('p.name as programme', 'e.status', 'e.started_on', 'e.ended_on'));
registerPersonalData('invoices', (c, s) => s.studentId && c('student_invoices').where({ student_id: s.studentId }));
registerPersonalData('consents', (c, s) => c('consent_records').where((q) => { q.where({ person_id: s.personId ?? null }); if (s.email) q.orWhere({ address: s.email }); }).select('purpose', 'granted', 'source', 'recorded_at'));
registerPersonalData('messages', (c, s) => s.email && c('notifications').where((q) => { q.where({ recipient: s.email }); if (s.userId) q.orWhere({ user_id: s.userId }); }).whereNot('category', 'security').select('channel', 'subject', 'body', 'status', 'created_at'));
registerPersonalData('enquiries', (c, s) => c('leads').where((q) => { q.whereRaw('false'); if (s.email) q.orWhere({ email: s.email }); if (s.leadId) q.orWhere({ id: s.leadId }); }).select('first_name', 'last_name', 'email', 'phone', 'interests', 'source', 'stage', 'created_at'));
registerPersonalData('supportRequests', (c, s) => s.userId && c('support_tickets as t').join('ticket_messages as m', 'm.ticket_id', 't.id').where({ 't.requester_id': s.userId, 'm.internal': false }).select('t.reference', 't.category', 't.subject', 'm.body', 'm.created_at'));

const collect = async (subject) => {
  const data = {};
  for (const [name, read] of Object.entries(sources)) data[name] = outAll((await read(db, subject)) || []);
  return { generatedAt: new Date(), data };
};
const subjectOfUser = async (conn, userId) => {
  const u = await conn('users').where({ id: userId }).first();
  const s = await conn('students').where({ person_id: u.person_id }).first('id');
  // An unproven email address gives no right to what others sent from it.
  return { userId, personId: u.person_id, studentId: s?.id, email: u.email_verified_at ? u.email : null };
};
const subjectOf = async (conn, r) => {
  if (r.user_id) return subjectOfUser(conn, r.user_id);
  const lead = r.lead_id && await conn('leads').where({ id: r.lead_id }).first('id', 'email');
  return { leadId: lead?.id, email: lead?.email ?? null };
};
export const myData = async (actor) => {
  await audit(db, actor, 'privacy.own_data_exported', 'user', actor.id);
  return collect(await subjectOfUser(db, actor.id));
};
export const exportFor = async (actor, id) => {
  const r = found(await db('privacy_requests').where({ id }).first(), 'Request');
  await audit(db, actor, 'privacy.data_exported', 'privacy_request', id);
  return collect(await subjectOf(db, r));
};

// ---- Erasure ----

// Academic and financial records are kept, so only people who never became applicants or students can be erased.
const mustKeep = async (conn, s) => {
  if (!s.personId) return null;
  if (s.studentId) return 'This person is or was a student. Their academic and financial records must be kept';
  if (await conn('applications').where({ person_id: s.personId }).whereNotNull('submitted_at').first('id')) return 'This person has submitted an application, which must be kept';
  const { portal_role: portal } = await conn('users').where({ id: s.userId }).first('portal_role');
  if (!['applicant', 'parent'].includes(portal) || await conn('user_roles').where({ user_id: s.userId }).first('id')) return 'This person holds or held a staff role';
  return null;
};

export const eraseLead = async (trx, id) => {
  const l = await trx('leads').where({ id }).first('email', 'phone');
  await trx('lead_activities').where({ lead_id: id }).del();
  await trx('leads').where({ id }).update({
    first_name: 'Erased', last_name: 'Erased', email: null, phone: null, interests: null, source_detail: null, utm: '{}', follow_up_at: null, follow_up_note: null, not_proceeding_reason: null,
    possible_duplicate_of: null, erased_at: trx.fn.now(),
  });
  if (l.email && !(await trx('leads').where({ email: l.email }).first('id')) && !(await trx('users').where({ email: l.email }).first('id'))) await eraseAddress(trx, l.email);
};
const eraseAddress = async (trx, email) => {
  await trx('notifications').where({ recipient: email }).update({ recipient: 'erased', subject: '[erased]', body: '[erased]', status: trx.raw("CASE WHEN status = 'queued' THEN 'suppressed' ELSE status END") });
  await trx('consent_records').where({ address: email }).del(); // without consent on record, nothing more is sent
};

const eraseSponsor = (trx, s) => trx('sponsor_access').where((q) => { q.whereRaw('false'); if (s.userId) q.orWhere({ user_id: s.userId }); if (s.email) q.orWhere({ email: s.email }); })
  .update({ name: 'Erased', email: trx.raw("'erased-' || id || '@invalid'"), status: 'ended', code_hash: null, ended_at: trx.raw('coalesce(ended_at, now())') });

const erase = async (trx, s) => {
  await eraseSponsor(trx, s);
  const leads = await trx('leads').whereNull('erased_at').where((q) => { q.whereRaw('false'); if (s.leadId) q.orWhere({ id: s.leadId }); if (s.email) q.orWhere({ email: s.email }); }).pluck('id');
  for (const id of leads) await eraseLead(trx, id);
  if (!s.userId) return;
  const { email } = await trx('users').where({ id: s.userId }).first('email');
  await eraseAddress(trx, email);
  for (const t of ['emergency_contacts', 'education_history']) await trx(t).where({ person_id: s.personId }).del();
  await trx('consent_records').where({ person_id: s.personId }).del();
  const drafts = trx('applications').where({ person_id: s.personId }).select('id');
  await trx('applications').where({ person_id: s.personId }).update({ answers: '{}' });
  const photo = trx('persons').where({ id: s.personId }).whereNotNull('photo_file_id').select('photo_file_id');
  await trx('files').whereIn('id', trx('application_documents').whereIn('application_id', drafts).select('file_id')).orWhereIn('id', photo)
    .update({ content: Buffer.from('erased'), file_name: 'erased', size_bytes: 6, mime_type: 'text/plain' });
  await trx('persons').where({ id: s.personId }).update({ first_name: 'Erased', middle_name: null, last_name: 'Erased', date_of_birth: null, gender: null, nationality: null, national_id: null, email: null, phone: null, address: null, photo_file_id: null });
  await trx('user_mfa').where({ user_id: s.userId }).del();
  await trx('user_tokens').where({ user_id: s.userId }).del();
  await trx('users').where({ id: s.userId }).update({ verified_phone: null, email: `erased-${s.userId}@invalid`, status: 'suspended', password_hash: 'erased' });
  await endSessions(trx, s.userId);
};

export const requestErasure = (actor, id, reason) => db.transaction(async (trx) => {
  const r = found(await trx('privacy_requests').where({ id }).first(), 'Request');
  if (r.status !== 'open' || r.kind !== 'erasure') throw new HttpError(409, 'This is not an open erasure request');
  const s = await subjectOf(trx, r);
  const reasonToKeep = await mustKeep(trx, s);
  if (reasonToKeep) throw new HttpError(409, `${reasonToKeep}. Close the request with an explanation instead`);
  if (!s.userId && !s.leadId) throw new HttpError(409, 'Link the request to an enquiry, so the right record is erased');
  return requestApproval(trx, actor, { kind: 'privacy.erase', entityType: 'privacy_request', entityId: id, reason });
});
registerApproval('privacy.erase', {
  permission: 'approve.privacy_erasure',
  apply: async (trx, a, actor) => {
    const r = await trx('privacy_requests').where({ id: a.entity_id }).forUpdate().first();
    const s = await subjectOf(trx, r);
    if (r.status !== 'open' || await mustKeep(trx, s)) throw new HttpError(409, 'This person’s records have changed, so they can no longer be erased');
    await erase(trx, s);
    await trx('privacy_requests').where({ id: r.id }).update({ status: 'fulfilled', outcome_note: 'Erased', contact_name: null, contact_email: null, details: null, closed_by: actor.id, closed_at: trx.fn.now() });
    await audit(trx, actor, 'privacy.erased', 'privacy_request', r.id);
  },
});

// Runs only for periods management has set. Until then nothing is removed.
export const applyRetention = () => db.transaction(async (trx) => {
  const leadMonths = await getSetting('retention.leads_months', trx);
  const visitMonths = await getSetting('retention.web_events_months', trx);
  const before = (months) => trx.raw('now() - make_interval(months => ?)', [months]);
  const leads = leadMonths ? await trx('leads').where({ stage: 'not_proceeding' }).whereNull('application_id').whereNull('erased_at').where('stage_changed_at', '<', before(leadMonths)).limit(500).pluck('id') : [];
  for (const id of leads) await eraseLead(trx, id);
  if (leads.length) await audit(trx, null, 'privacy.retention_applied', 'lead', null, { after: { erased: leads.length, months: leadMonths } });
  const visits = visitMonths ? await trx('web_events').where('occurred_at', '<', before(visitMonths)).del() : 0;
  return { leads: leads.length, visits };
});
