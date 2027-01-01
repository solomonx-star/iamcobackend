import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { audit } from './audit.service.js';
import { assertCan, can, scopeQuery } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { findForm } from './catalogue.service.js';
import { saveFile } from './file.service.js';
import { notifyPerson } from './notification.service.js';
import { getSetting, nextNumber } from './settings.service.js';
import { sessionForCash } from '../finance/cashier.js';
import { receiptForApplicationFee } from '../finance/payments.js';
import { like, paginate } from '../utils/rows.js';

const MOVES = {
  draft: ['submitted', 'withdrawn'],
  submitted: ['under_review', 'withdrawn'],
  under_review: ['documents_pending', 'interview', 'waitlisted', 'deferred', 'offer_made', 'rejected', 'withdrawn'],
  documents_pending: ['under_review', 'withdrawn'],
  interview: ['under_review', 'withdrawn'],
  waitlisted: ['under_review', 'withdrawn'],
  deferred: ['under_review', 'withdrawn'],
  offer_made: ['offer_accepted', 'offer_declined', 'offer_expired', 'withdrawn'],
  offer_accepted: ['registered', 'withdrawn'],
};
const SEAT_TAKEN = ['offer_made', 'offer_accepted', 'registered'];
export const APPLICATION_SCOPE = { campusId: 'i.campus_id', departmentId: 'pr.department_id', programmeId: 'i.programme_id' };

const baseQuery = (conn = db) => conn('applications as a').join('intakes as i', 'i.id', 'a.intake_id').join('programmes as pr', 'pr.id', 'i.programme_id')
  .join('campuses as c', 'c.id', 'i.campus_id').join('persons as p', 'p.id', 'a.person_id')
  .select('a.*', 'i.code as intake_code', 'i.name as intake_name', 'i.campus_id', 'i.programme_id', 'pr.department_id', 'pr.name as programme_name',
    'c.name as campus_name', 'p.first_name', 'p.middle_name', 'p.last_name', 'p.email', 'p.phone');

export const scopeOfApplication = (a) => ({ campusId: a.campus_id, departmentId: a.department_id, programmeId: a.programme_id });

// Locks the application row, so two staff cannot move it at the same time.
export const lockApplication = async (trx, id) => {
  await trx('applications').where({ id }).forUpdate().first('id');
  const a = await baseQuery(trx).where('a.id', id).first();
  if (!a) throw new HttpError(404, 'Application not found');
  return a;
};
const lockOwn = async (trx, actor, id) => {
  const a = await lockApplication(trx, id);
  if (a.person_id !== actor.personId) throw new HttpError(404, 'Application not found');
  return a;
};
const lockAs = async (trx, actor, permission, id) => {
  const a = await lockApplication(trx, id);
  assertCan(actor, permission, scopeOfApplication(a));
  if (a.person_id === actor.personId) throw new HttpError(403, 'You cannot process your own application');
  return a;
};

export const move = async (trx, actor, a, to, note, patch = {}) => {
  if (!MOVES[a.status]?.includes(to)) {
    throw new HttpError(409, `An application that is ${a.status.replace(/_/g, ' ')} cannot become ${to.replace(/_/g, ' ')}`);
  }
  await trx('applications').where({ id: a.id }).update({ status: to, ...patch });
  await trx('application_status_history').insert({ application_id: a.id, from_status: a.status, to_status: to, note: note ?? null, changed_by: actor?.id ?? null });
  await audit(trx, actor, `application.${to}`, 'application', a.id, { before: { status: a.status }, after: { status: to, note } });
};

// ---- Applicant ----

export const startApplication = (actor, { intakeId, deliveryMode, admissionRoute }) => db.transaction(async (trx) => {
  const intake = await trx('intakes').where({ id: intakeId, status: 'open' }).first();
  const now = new Date();
  if (!intake || intake.applications_open_at > now || intake.applications_close_at < now) throw new HttpError(409, 'This intake is not open for applications');
  if (!intake.delivery_modes.includes(deliveryMode)) throw new HttpError(400, 'This intake does not offer that delivery mode');
  const form = await findForm(trx, intake);
  const [a] = await trx('applications').insert({
    reference: await nextNumber(trx, 'application_reference', now.getFullYear()),
    person_id: actor.personId, intake_id: intakeId, form_id: form.id, delivery_mode: deliveryMode, admission_route: admissionRoute ?? 'new',
    fee_amount: intake.application_fee, fee_status: Number(intake.application_fee) > 0 ? 'unpaid' : 'not_required',
  }).returning('id');
  await trx('application_status_history').insert({ application_id: a.id, to_status: 'draft', changed_by: actor.id });
  await audit(trx, actor, 'application.started', 'application', a.id, { after: { intakeId, deliveryMode } });
  return a.id;
});

const EDITABLE = ['draft', 'documents_pending'];

const checkAnswer = (f, v) => {
  if (v === undefined || v === null || v === '') return f.required ? 'is required' : null;
  if (f.type === 'number') return typeof v === 'number' && Number.isFinite(v) ? null : 'must be a number';
  if (f.type === 'boolean') return typeof v === 'boolean' ? null : 'must be true or false';
  if (typeof v !== 'string' || v.length > 5000) return 'must be text of at most 5000 characters';
  if (f.type === 'select') return f.options.includes(v) ? null : 'must be one of the listed options';
  if (f.type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? null : 'must be a date (YYYY-MM-DD)';
  if (f.type === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'must be an email address';
  if (f.type === 'phone') return /^\+?[\d\s-]{7,20}$/.test(v) ? null : 'must be a phone number';
  return null;
};

// Saving accepts a partly filled form. Required fields are enforced on submission.
export const saveAnswers = (actor, id, { answers, deliveryMode }) => db.transaction(async (trx) => {
  const a = await lockOwn(trx, actor, id);
  if (!EDITABLE.includes(a.status)) throw new HttpError(409, 'This application can no longer be edited');
  const form = await trx('application_forms').where({ id: a.form_id }).first();
  const fields = new Map(form.fields.map((f) => [f.key, f]));
  const errors = Object.entries(answers ?? {}).flatMap(([key, v]) => {
    const f = fields.get(key);
    const problem = f ? checkAnswer({ ...f, required: false }, v) : 'is not part of this form';
    return problem ? [{ field: key, message: `${f?.label ?? key} ${problem}` }] : [];
  });
  if (errors.length) throw new HttpError(400, 'Some answers need attention', errors);
  const patch = { answers: JSON.stringify({ ...a.answers, ...answers }) };
  if (deliveryMode) {
    const intake = await trx('intakes').where({ id: a.intake_id }).first();
    if (!intake.delivery_modes.includes(deliveryMode)) throw new HttpError(400, 'This intake does not offer that delivery mode');
    patch.delivery_mode = deliveryMode;
  }
  await trx('applications').where({ id }).update(patch);
  await audit(trx, actor, 'application.saved', 'application', id, { before: { answers: a.answers }, after: { answers: { ...a.answers, ...answers } } });
});

export const addDocument = (actor, id, docType, file) => db.transaction(async (trx) => {
  const a = await lockOwn(trx, actor, id);
  if (!EDITABLE.includes(a.status)) throw new HttpError(409, 'Documents can no longer be changed on this application');
  const form = await trx('application_forms').where({ id: a.form_id }).first();
  if (!form.documents.some((d) => d.key === docType)) throw new HttpError(400, 'This application does not ask for that document');
  const current = await trx('application_documents').where({ application_id: id, doc_type: docType }).whereIn('status', ['pending', 'accepted']).first();
  if (current?.status === 'accepted') throw new HttpError(409, 'This document has already been accepted');
  if (current) await trx('application_documents').where({ id: current.id }).update({ status: 'replaced' });
  const saved = await saveFile(trx, file, actor.id);
  const [doc] = await trx('application_documents').insert({ application_id: id, doc_type: docType, file_id: saved.id }).returning('*');
  await audit(trx, actor, 'application.document_uploaded', 'application', id, { after: { docType, documentId: doc.id } });
  return { ...doc, file_name: saved.file_name, size_bytes: saved.size_bytes };
});

const findDuplicates = async (trx, a) => {
  const p = await trx('persons').where({ id: a.person_id }).first();
  const others = await trx('persons').whereNot({ id: p.id }).whereNull('merged_into').where((q) => {
    q.where({ email: p.email });
    if (p.phone) q.orWhereRaw("regexp_replace(phone, '\\D', '', 'g') = regexp_replace(?, '\\D', '', 'g')", [p.phone]);
    if (p.national_id) q.orWhere({ national_id: p.national_id });
    q.orWhere((n) => {
      n.whereRaw('lower(first_name) = lower(?) AND lower(last_name) = lower(?)', [p.first_name, p.last_name]);
      if (p.date_of_birth) n.where((d) => d.whereNull('date_of_birth').orWhere('date_of_birth', p.date_of_birth));
    });
  }).limit(20);
  const phone = (s) => s?.replace(/\D/g, '');
  return others.map((o) => ({
    personId: o.id,
    matchedOn: [
      o.email && o.email.toLowerCase() === p.email?.toLowerCase() && 'email',
      o.phone && phone(o.phone) === phone(p.phone) && 'phone',
      o.national_id && o.national_id === p.national_id && 'national ID',
      o.first_name.toLowerCase() === p.first_name.toLowerCase() && o.last_name.toLowerCase() === p.last_name.toLowerCase() && 'name',
    ].filter(Boolean),
  }));
};

const problemsWith = async (trx, a) => {
  const form = await trx('application_forms').where({ id: a.form_id }).first();
  const docs = await trx('application_documents').where({ application_id: a.id }).whereIn('status', ['pending', 'accepted']).pluck('doc_type');
  return [
    ...form.fields.flatMap((f) => { const m = checkAnswer(f, a.answers[f.key]); return m ? [{ field: f.key, message: `${f.label} ${m}` }] : []; }),
    ...form.documents.filter((d) => d.required && !docs.includes(d.key)).map((d) => ({ field: d.key, message: `${d.label} must be uploaded` })),
  ];
};

export const submitApplication = (actor, id) => db.transaction(async (trx) => {
  const a = await lockOwn(trx, actor, id);
  if (!actor.emailVerified && !(a.phone && a.phone === actor.verifiedPhone)) throw new HttpError(403, 'Verify your email address or mobile number before submitting');
  const resubmitting = a.status === 'documents_pending';
  if (!resubmitting && a.status !== 'draft') throw new HttpError(409, 'This application has already been submitted');
  if (!resubmitting) {
    const intake = await trx('intakes').where({ id: a.intake_id }).first();
    if (intake.status !== 'open' || intake.applications_close_at < new Date()) throw new HttpError(409, 'The deadline for this intake has passed');
  }
  const errors = await problemsWith(trx, a);
  if (errors.length) throw new HttpError(400, 'The application is not complete', errors);
  await move(trx, actor, a, resubmitting ? 'under_review' : 'submitted', null, resubmitting ? {}
    : { submitted_at: trx.fn.now(), duplicate_flags: JSON.stringify(await findDuplicates(trx, a)) });
  await notifyPerson(trx, a.person_id, 'application_received', `Application ${a.reference} received`,
    `We have received your application for ${a.programme_name}. Your reference is ${a.reference}.`
    + (a.fee_status === 'unpaid' ? `\n\nAn application fee of SLE ${a.fee_amount.toFixed(2)} must be paid before review starts.` : ''));
});

export const withdrawApplication = (actor, id, reason) => db.transaction(async (trx) => {
  const a = await lockOwn(trx, actor, id);
  await trx('offers').where({ application_id: id }).whereIn('status', ['open', 'accepted']).update({ status: 'withdrawn' });
  await move(trx, actor, a, 'withdrawn', reason);
});

export const requestWaiver = (actor, id, reason) => db.transaction(async (trx) => {
  const a = await lockOwn(trx, actor, id);
  if (a.fee_status !== 'unpaid') throw new HttpError(409, 'There is no unpaid fee on this application');
  return requestApproval(trx, actor, { kind: 'application.fee_waiver', entityType: 'application', entityId: id, reason, scope: scopeOfApplication(a) });
});
registerApproval('application.fee_waiver', {
  permission: 'approve.fee_waiver',
  apply: async (trx, r, actor) => {
    const a = await lockApplication(trx, r.entity_id);
    if (a.fee_status !== 'unpaid') throw new HttpError(409, 'There is no unpaid fee on this application');
    await trx('applications').where({ id: a.id }).update({ fee_status: 'waived' });
    await audit(trx, actor, 'application.fee_waived', 'application', a.id, { before: { feeStatus: 'unpaid' }, after: { feeStatus: 'waived' } });
  },
});

// ---- Reading ----

export const listApplications = (actor, filters, permission = 'applications.read') => {
  const q = scopeQuery(baseQuery(), actor, permission, APPLICATION_SCOPE).whereNot('a.status', 'draft');
  const eq = { status: 'a.status', intakeId: 'a.intake_id', campusId: 'i.campus_id', programmeId: 'i.programme_id', assignedTo: 'a.assigned_to', feeStatus: 'a.fee_status' };
  for (const [k, col] of Object.entries(eq)) if (filters[k]) q.where(col, filters[k]);
  if (filters.search) {
    const s = like(filters.search);
    q.where((w) => w.whereILike('a.reference', s).orWhereILike('p.email', s).orWhereRaw("p.first_name || ' ' || p.last_name ILIKE ?", [s]));
  }
  return q;
};
export const pageApplications = (actor, filters) => paginate(listApplications(actor, filters), filters, [{ column: 'a.submitted_at', order: 'desc' }, 'a.id']);

export const myApplications = (actor) => baseQuery().where('a.person_id', actor.personId).orderBy('a.created_at', 'desc');

export const getApplication = async (actor, id) => {
  const a = await baseQuery().where('a.id', id).first();
  const own = a?.person_id === actor.personId;
  const staff = a && !own && can(actor, 'applications.read', scopeOfApplication(a));
  if (!a || (!own && !staff)) throw new HttpError(404, 'Application not found');
  const by = (table) => db(table).where({ application_id: id });
  const result = {
    application: a,
    form: await db('application_forms').where({ id: a.form_id }).first(),
    documents: await db('application_documents as d').join('files as f', 'f.id', 'd.file_id').where('d.application_id', id)
      .select('d.*', 'f.file_name', 'f.mime_type', 'f.size_bytes').orderBy('d.created_at'),
    history: await by('application_status_history').orderBy('id'),
    interviews: await by('application_interviews').orderBy('scheduled_at'),
    offers: await by('offers').orderBy('issued_at', 'desc'),
    payments: await by('application_fee_payments').orderBy('recorded_at'),
  };
  if (staff) {
    result.reviews = await by('application_reviews').orderBy('created_at');
  } else {
    delete a.duplicate_flags;
    delete a.assigned_to;
    result.history = result.history.map(({ note, changed_by, ...h }) => h);
    result.interviews = result.interviews.map(({ outcome, outcome_note, created_by, ...i }) => i);
  }
  return result;
};

export const documentForDownload = async (actor, id, documentId) => {
  const a = await baseQuery().where('a.id', id).first();
  const doc = a && await db('application_documents').where({ id: documentId, application_id: id }).first();
  const own = a?.person_id === actor.personId;
  if (!doc || (!own && !can(actor, 'applications.documents', scopeOfApplication(a)))) throw new HttpError(404, 'Document not found');
  await audit(db, actor, 'application.document_opened', 'application', id, { after: { documentId } });
  return doc.file_id;
};

export const admissionsStats = async (actor, filters) => {
  const rows = await listApplications(actor, filters).clearSelect().groupBy('a.status').select('a.status').count({ count: '*' });
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.count]));
  const sum = (...s) => s.reduce((n, k) => n + (byStatus[k] ?? 0), 0);
  const submitted = rows.reduce((n, r) => n + r.count, 0);
  const offers = sum('offer_made', 'offer_accepted', 'offer_declined', 'offer_expired', 'registered');
  const accepted = sum('offer_accepted', 'registered');
  const rate = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
  return {
    byStatus, submitted, offers, accepted, registered: sum('registered'),
    offerRate: rate(offers, submitted), acceptanceRate: rate(accepted, offers), generatedAt: new Date(),
  };
};

// ---- Staff ----

const FEE_CLEAR = ['not_required', 'paid', 'waived'];

export const assignApplication = (actor, id, userId) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  const assignee = await trx('user_roles as ur').join('role_permissions as rp', 'rp.role_code', 'ur.role_code')
    .where({ 'ur.user_id': userId, 'rp.permission_code': 'applications.review' }).whereNull('ur.revoked_at').first();
  if (!assignee) throw new HttpError(400, 'That person cannot review applications');
  await trx('applications').where({ id }).update({ assigned_to: userId });
  await audit(trx, actor, 'application.assigned', 'application', id, { before: { assignedTo: a.assigned_to }, after: { assignedTo: userId } });
});

export const startReview = (actor, id, note) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  if (!FEE_CLEAR.includes(a.fee_status)) throw new HttpError(409, 'The application fee must be paid or waived before review');
  await move(trx, actor, a, 'under_review', note, a.assigned_to ? {} : { assigned_to: actor.id });
});

export const checkDocument = (actor, id, documentId, { status, note }) => db.transaction(async (trx) => {
  await lockAs(trx, actor, 'applications.review', id);
  if (status === 'rejected' && !note) throw new HttpError(400, 'Tell the applicant why the document was rejected');
  const n = await trx('application_documents').where({ id: documentId, application_id: id, status: 'pending' })
    .update({ status, review_note: note ?? null, reviewed_by: actor.id, reviewed_at: trx.fn.now() });
  if (!n) throw new HttpError(409, 'This document is not waiting for a check');
  await audit(trx, actor, `application.document_${status}`, 'application', id, { after: { documentId, note } });
});

export const requestDocuments = (actor, id, message) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  await move(trx, actor, a, 'documents_pending', message);
  await notifyPerson(trx, a.person_id, 'documents_needed', `Application ${a.reference}: documents needed`, message);
});

export const scheduleInterview = (actor, id, body) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  if (new Date(body.scheduledAt) <= new Date()) throw new HttpError(400, 'Choose a future date and time');
  await move(trx, actor, a, 'interview');
  const [row] = await trx('application_interviews')
    .insert({ application_id: id, kind: body.kind ?? 'interview', scheduled_at: body.scheduledAt, location: body.location, created_by: actor.id }).returning('*');
  const when = new Date(body.scheduledAt).toLocaleString('en-GB', { timeZone: 'Africa/Freetown', dateStyle: 'full', timeStyle: 'short' });
  await notifyPerson(trx, a.person_id, 'interview_invitation', `Application ${a.reference}: ${row.kind} invitation`,
    `You are invited to an admission ${row.kind} on ${when} at ${row.location}.`);
  return row;
});

export const recordInterview = (actor, id, interviewId, { outcome, note }) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  const n = await trx('application_interviews').where({ id: interviewId, application_id: id }).whereNull('outcome').update({ outcome, outcome_note: note ?? null });
  if (!n) throw new HttpError(409, 'This interview already has an outcome');
  await move(trx, actor, a, 'under_review', `${outcome}${note ? `: ${note}` : ''}`);
});

export const addReview = (actor, id, body) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  if (a.status !== 'under_review') throw new HttpError(409, 'Only an application under review can be reviewed');
  const form = await trx('application_forms').where({ id: a.form_id }).first();
  const met = body.requirementsMet ?? {};
  const missing = form.requirements.filter((r) => typeof met[r.key] !== 'boolean');
  if (missing.length) throw new HttpError(400, 'Record whether each entry requirement is met', missing.map((r) => ({ field: r.key, message: r.label })));
  const [row] = await trx('application_reviews').insert({
    application_id: id, reviewer_id: actor.id, recommendation: body.recommendation, requirements_met: JSON.stringify(met), note: body.note ?? null,
  }).returning('*');
  await audit(trx, actor, 'application.reviewed', 'application', id, { after: { recommendation: body.recommendation } });
  return row;
});

const expireOffers = async (trx, intakeId) => {
  const due = await trx('offers as o').join('applications as a', 'a.id', 'o.application_id').where('o.status', 'open')
    .where('o.accept_by', '<', trx.fn.now()).modify((q) => { if (intakeId) q.where('a.intake_id', intakeId); }).select('o.id', 'o.application_id');
  for (const o of due) {
    const a = await lockApplication(trx, o.application_id);
    if (a.status !== 'offer_made') continue;
    await trx('offers').where({ id: o.id }).update({ status: 'expired' });
    await move(trx, null, a, 'offer_expired', 'The acceptance deadline passed');
  }
  return due.length;
};
export const expireAllOffers = () => db.transaction((trx) => expireOffers(trx));

const assertSeat = async (trx, intakeId) => {
  const intake = await trx('intakes').where({ id: intakeId }).forUpdate().first(); // one seat decision at a time
  if (!intake.capacity) return;
  await expireOffers(trx, intakeId);
  const { n } = await trx('applications').where({ intake_id: intakeId }).whereIn('status', SEAT_TAKEN).count({ n: '*' }).first();
  if (n >= intake.capacity) throw new HttpError(409, 'This intake is full. Waitlist the applicant or raise the capacity');
};

const DECISIONS = { offer: 'offer_made', conditional_offer: 'offer_made', reject: 'rejected', waitlist: 'waitlisted', defer: 'deferred' };

export const decide = (actor, id, body) => db.transaction(async (trx) => {
  const { intake_id: intakeId } = (await trx('applications').where({ id }).first('intake_id')) ?? {};
  const isOffer = DECISIONS[body.decision] === 'offer_made';
  if (intakeId && isOffer) await assertSeat(trx, intakeId);
  const a = await lockAs(trx, actor, 'applications.decide', id);
  if (a.intake_id !== intakeId) throw new HttpError(409, 'The application changed while you were deciding. Try again');
  const reviews = await trx('application_reviews').where({ application_id: id });
  if (!reviews.length) throw new HttpError(409, 'A review must be recorded before a decision');
  if ((await getSetting('admissions.separate_decider', trx)) && reviews.every((r) => r.reviewer_id === actor.id)) {
    throw new HttpError(403, 'Someone other than the reviewer must decide this application');
  }
  if (isOffer) {
    const form = await trx('application_forms').where({ id: a.form_id }).first();
    const accepted = await trx('application_documents').where({ application_id: id, status: 'accepted' }).pluck('doc_type');
    const unchecked = form.documents.filter((d) => d.required && !accepted.includes(d.key));
    if (unchecked.length && body.decision === 'offer') {
      throw new HttpError(409, 'Required documents have not been accepted. Check them or make a conditional offer',
        unchecked.map((d) => ({ field: d.key, message: d.label })));
    }
    const days = await getSetting('offer.accept_days', trx);
    const acceptBy = body.acceptBy ? new Date(body.acceptBy) : new Date(Date.now() + days * 86_400_000);
    if (acceptBy <= new Date()) throw new HttpError(400, 'The acceptance deadline must be in the future');
    await trx('offers').insert({
      application_id: id, letter_number: await nextNumber(trx, 'offer_letter', new Date().getFullYear()),
      type: body.decision === 'offer' ? 'unconditional' : 'conditional', conditions: body.conditions ?? null, accept_by: acceptBy, issued_by: actor.id,
    });
  }
  await move(trx, actor, a, DECISIONS[body.decision], body.note);
  const text = {
    offer: 'We are pleased to offer you a place. Sign in to read and accept your offer.',
    conditional_offer: `We are pleased to make you a conditional offer. Sign in to read and accept it.\n\nConditions: ${body.conditions}`,
    reject: 'We are unable to offer you a place on this occasion.',
    waitlist: 'You are on the waiting list. We will contact you if a place becomes available.',
    defer: 'Your application has been deferred. We will contact you about the next steps.',
  }[body.decision];
  await notifyPerson(trx, a.person_id, 'application_decision', `Application ${a.reference}: decision`, `${a.programme_name}\n\n${text}`);
});

export const respondToOffer = async (actor, id, accept) => {
  const expired = await db.transaction(async (trx) => {
    const a = await lockOwn(trx, actor, id);
    const offer = await trx('offers').where({ application_id: id, status: 'open' }).first();
    if (!offer) throw new HttpError(409, 'There is no open offer on this application');
    const late = offer.accept_by < new Date();
    const status = late ? 'expired' : accept ? 'accepted' : 'declined';
    await trx('offers').where({ id: offer.id }).update({ status, responded_at: late ? null : trx.fn.now() });
    await move(trx, late ? null : actor, a, `offer_${status}`);
    return late;
  });
  if (expired) throw new HttpError(409, 'The deadline to respond to this offer has passed');
};

export const confirmConditions = (actor, id, note) => db.transaction(async (trx) => {
  await lockAs(trx, actor, 'applications.decide', id);
  const n = await trx('offers').where({ application_id: id, type: 'conditional' }).whereIn('status', ['open', 'accepted']).whereNull('conditions_met_at')
    .update({ conditions_met_by: actor.id, conditions_met_at: trx.fn.now() });
  if (!n) throw new HttpError(409, 'There are no outstanding offer conditions');
  await audit(trx, actor, 'offer.conditions_met', 'application', id, { after: { note } });
});

export const offerLetter = async (actor, id) => {
  const { application: a, offers } = await getApplication(actor, id);
  const offer = offers.find((o) => ['open', 'accepted'].includes(o.status));
  if (!offer) throw new HttpError(404, 'There is no current offer');
  const intake = await db('intakes').where({ id: a.intake_id }).first();
  const institution = await db('institution').first('name', 'address', 'phone_number', 'email', 'website', 'logo', 'target_line');
  return {
    letterNumber: offer.letter_number, issuedAt: offer.issued_at, type: offer.type, conditions: offer.conditions, conditionsMet: Boolean(offer.conditions_met_at), acceptBy: offer.accept_by,
    applicant: [a.first_name, a.middle_name, a.last_name].filter(Boolean).join(' '), reference: a.reference, programme: a.programme_name,
    campus: a.campus_name, intake: a.intake_name, startsOn: intake.starts_on, deliveryMode: a.delivery_mode, institution,
  };
};

// ---- Application fees ----

export const recordPayment = (actor, id, body) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'application_fees.record', id);
  if (a.fee_status !== 'unpaid') throw new HttpError(409, 'There is no unpaid fee on this application');
  if (Number(body.amount) !== Number(a.fee_amount)) throw new HttpError(400, `The application fee is SLE ${a.fee_amount.toFixed(2)}`);
  const [row] = await trx('application_fee_payments')
    .insert({ application_id: id, amount: body.amount, method: body.method, external_reference: body.reference, note: body.note ?? null, recorded_by: actor.id,
      cashier_session_id: body.method === 'cash' ? (await sessionForCash(trx, actor, a.campus_id)).id : null }).returning('*');
  await audit(trx, actor, 'application_fee.recorded', 'application', id, { after: row });
  return row;
});

export const verifyPayment = (actor, id, paymentId, { approve, note }) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'application_fees.verify', id);
  const pay = await trx('application_fee_payments').where({ id: paymentId, application_id: id }).first();
  if (!pay) throw new HttpError(404, 'Payment not found');
  if (pay.status !== 'pending') throw new HttpError(409, `This payment is already ${pay.status}`);
  if (pay.recorded_by === actor.id) throw new HttpError(403, 'Someone else must verify a payment you recorded');
  if (approve && a.fee_status !== 'unpaid') throw new HttpError(409, 'The fee on this application is already settled');
  const status = approve ? 'verified' : 'rejected';
  await trx('application_fee_payments').where({ id: paymentId }).update({ status, verified_by: actor.id, verified_at: trx.fn.now(), note: note ?? pay.note });
  if (approve) await receiptForApplicationFee(trx, actor, pay); // also marks the fee as paid
  await audit(trx, actor, `application_fee.${status}`, 'application', id, { before: { status: 'pending' }, after: { status, paymentId, note } });
});

// ---- Moving to another intake (programme, campus or start date change before registration) ----

export const requestIntakeChange = (actor, id, { intakeId, reason }) => db.transaction(async (trx) => {
  const a = await lockAs(trx, actor, 'applications.review', id);
  await checkTarget(trx, a, intakeId);
  return requestApproval(trx, actor, {
    kind: 'application.intake_change', entityType: 'application', entityId: id, payload: { intakeId }, reason, scope: scopeOfApplication(a),
  });
});
const checkTarget = async (trx, a, intakeId) => {
  if (!['submitted', 'under_review', 'waitlisted', 'deferred'].includes(a.status)) throw new HttpError(409, 'This application cannot change intake at its current stage');
  const intake = await trx('intakes').where({ id: intakeId, status: 'open' }).first();
  if (!intake || intake.id === a.intake_id) throw new HttpError(409, 'Choose a different intake that is open');
  return intake;
};
registerApproval('application.intake_change', {
  permission: 'approve.intake_change',
  apply: async (trx, r, actor) => {
    const a = await lockApplication(trx, r.entity_id);
    const intake = await checkTarget(trx, a, r.payload.intakeId);
    const delivery_mode = intake.delivery_modes.includes(a.delivery_mode) ? a.delivery_mode : intake.delivery_modes[0];
    await trx('applications').where({ id: a.id }).update({ intake_id: intake.id, delivery_mode });
    await audit(trx, actor, 'application.intake_changed', 'application', a.id,
      { before: { intakeId: a.intake_id, deliveryMode: a.delivery_mode }, after: { intakeId: intake.id, deliveryMode: delivery_mode } });
  },
});
