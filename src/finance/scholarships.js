// Sponsors, scholarship schemes, applications, panel scoring and awards.
import db from '../config/db.js';
import { can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { ownStudentId } from '../services/student.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { addCredit, spread } from './adjustments.js';
import { cents, find, fullNameSql, lock, lockStudent, money, sle, thisYear, total } from './common.js';
import { bankLedger, post } from './ledger.js';

// ---- Sponsors ----

export const listSponsors = async () => (await db.raw(`SELECT s.*,
    (SELECT coalesce(sum(c.amount), 0) FROM student_credits c JOIN scholarship_awards w ON w.id = c.award_id JOIN scholarship_schemes h ON h.id = w.scheme_id WHERE h.sponsor_id = s.id) AS applied,
    (SELECT coalesce(sum(p.amount), 0) FROM sponsor_payments p WHERE p.sponsor_id = s.id AND p.status = 'verified') AS received,
    (SELECT coalesce(sum(h.funding_limit), 0) FROM scholarship_schemes h WHERE h.sponsor_id = s.id) AS committed
  FROM sponsors s ORDER BY s.name`)).rows.map((s) => ({ ...s, owed: money(cents(s.applied) - cents(s.received)) }));
export const saveSponsor = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'sponsors', id, 'Sponsor');
  const row = pick(b, ['name', 'contactName', 'email', 'phone', 'address', 'reportingObligations', 'isActive']);
  const [s] = id ? await trx('sponsors').where({ id }).update(row).returning('*') : await trx('sponsors').insert(row).returning('*');
  await audit(trx, actor, `sponsor.${id ? 'updated' : 'created'}`, 'sponsor', s.id, { before, after: s });
  return s;
});
export const listSponsorPayments = (sponsorId) => db('sponsor_payments').where({ sponsor_id: sponsorId }).orderBy('recorded_at', 'desc');
export const recordSponsorPayment = (actor, sponsorId, b) => db.transaction(async (trx) => {
  await find(trx, 'sponsors', sponsorId, 'Sponsor');
  const [p] = await trx('sponsor_payments').insert({ ...pick(b, ['schemeId', 'amount', 'method', 'reference', 'bankAccountId', 'receivedOn']), sponsor_id: sponsorId, recorded_by: actor.id }).returning('*');
  await audit(trx, actor, 'sponsor_payment.recorded', 'sponsor_payment', p.id, { after: p });
  return p;
});
export const verifySponsorPayment = (actor, id, approve) => db.transaction(async (trx) => {
  const p = await lock(trx, 'sponsor_payments', id, 'Payment');
  if (p.status !== 'pending') throw new HttpError(409, `This payment is already ${p.status}`);
  if (p.recorded_by === actor.id) throw new HttpError(403, 'Someone else must verify a payment you recorded');
  const [after] = await trx('sponsor_payments').where({ id }).update({ status: approve ? 'verified' : 'rejected', verified_by: actor.id, verified_at: trx.fn.now() }).returning('*');
  if (approve) {
    await post(trx, actor, {
      description: `Sponsor payment ${p.reference}`, sourceType: 'sponsor_payment', sourceId: id,
      lines: [{ account: await bankLedger(trx, p.method, p.bank_account_id), debit: p.amount }, { account: '#sponsor_receivables', credit: p.amount }],
    });
  }
  await audit(trx, actor, `sponsor_payment.${after.status}`, 'sponsor_payment', id, { before: p, after });
  return after;
});

// ---- Schemes ----

const SCHEME = ['name', 'sponsorId', 'awardType', 'awardValue', 'coveredFeeTypes', 'canCombine', 'academicYearId', 'programmeIds', 'eligibility', 'panelSize', 'fundingLimit', 'maxAwards', 'renewalConditions', 'opensAt', 'closesAt'];
// The brief asks that every public message says this.
const NOTICE = 'Awards depend on eligibility, verification, approval and available funding.';
const publicScheme = ({ funding_limit, max_awards, panel_size, created_by, ...s }) => ({ ...s, notice: NOTICE });

export const openSchemes = async () => (await db('scholarship_schemes').where({ status: 'open' }).where('opens_at', '<=', db.fn.now()).where('closes_at', '>', db.fn.now()).orderBy('closes_at')).map(publicScheme);
export const listSchemes = async () => (await db.raw(`SELECT s.*, sp.name AS sponsor_name,
    (SELECT count(*) FROM scholarship_applications a WHERE a.scheme_id = s.id AND a.status <> 'draft') AS applications,
    (SELECT count(*) FROM scholarship_awards w WHERE w.scheme_id = s.id AND w.status = 'active') AS awards,
    (SELECT coalesce(sum(c.amount), 0) FROM student_credits c JOIN scholarship_awards w ON w.id = c.award_id WHERE w.scheme_id = s.id) AS applied_amount
  FROM scholarship_schemes s LEFT JOIN sponsors sp ON sp.id = s.sponsor_id ORDER BY s.created_at DESC`)).rows;
export const saveScheme = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'scholarship_schemes', id, 'Scheme');
  const row = pick(b, SCHEME);
  for (const k of ['documents', 'rubric']) if (b[k]) row[k] = JSON.stringify(b[k]);
  if (b.coveredFeeTypes?.length) {
    const known = await trx('fee_types').whereIn('code', b.coveredFeeTypes).pluck('code');
    if (known.length !== new Set(b.coveredFeeTypes).size) throw new HttpError(400, 'Unknown fee type');
  }
  const [s] = id ? await trx('scholarship_schemes').where({ id }).update(row).returning('*') : await trx('scholarship_schemes').insert({ ...row, created_by: actor.id }).returning('*');
  await audit(trx, actor, `scholarship_scheme.${id ? 'updated' : 'created'}`, 'scholarship_scheme', s.id, { before, after: s });
  return s;
});
export const setSchemeStatus = (actor, id, status) => db.transaction(async (trx) => {
  const s = await lock(trx, 'scholarship_schemes', id, 'Scheme');
  if (!({ draft: ['open'], open: ['closed'], closed: ['open'] }[s.status]).includes(status)) throw new HttpError(409, `A scheme that is ${s.status} cannot become ${status}`);
  if (status === 'open' && !s.rubric.length) throw new HttpError(409, 'Add a scoring rubric before opening the scheme');
  await trx('scholarship_schemes').where({ id }).update({ status });
  await audit(trx, actor, `scholarship_scheme.${status}`, 'scholarship_scheme', id, { before: { status: s.status }, after: { status } });
});

// ---- Applications ----

export const saveApplication = (actor, schemeId, b) => db.transaction(async (trx) => {
  const studentId = await ownStudentId(actor);
  await lockStudent(trx, studentId);
  const s = await find(trx, 'scholarship_schemes', schemeId, 'Scheme');
  if (s.status !== 'open' || s.opens_at > new Date() || s.closes_at < new Date()) throw new HttpError(409, 'This scheme is not open for applications');
  if (s.programme_ids.length && !(await trx('enrolments').where({ student_id: studentId }).whereIn('status', ['admitted', 'active']).whereIn('programme_id', s.programme_ids).first('id'))) {
    throw new HttpError(409, 'This scheme is not for your programme');
  }
  const row = { scheme_id: schemeId, student_id: studentId, ...pick(b, ['statement', 'circumstances']) };
  const old = await trx('scholarship_applications').where({ scheme_id: schemeId, student_id: studentId }).first();
  if (old && old.status !== 'draft') throw new HttpError(409, 'This application has already been submitted');
  const [a] = old ? await trx('scholarship_applications').where({ id: old.id }).update(row).returning('*') : await trx('scholarship_applications').insert(row).returning('*');
  await audit(trx, actor, 'scholarship_application.saved', 'scholarship_application', a.id);
  return a;
});
const ownApplication = async (trx, actor, id) => {
  const a = await lock(trx, 'scholarship_applications', id, 'Application');
  if (!(await trx('students').where({ id: a.student_id, person_id: actor.personId }).first('id'))) throw new HttpError(404, 'Application not found');
  return a;
};
export const addDocument = (actor, id, type, file) => db.transaction(async (trx) => {
  const a = await ownApplication(trx, actor, id);
  if (a.status !== 'draft') throw new HttpError(409, 'This application has already been submitted');
  const s = await find(trx, 'scholarship_schemes', a.scheme_id, 'Scheme');
  if (!s.documents.some((d) => d.key === type)) throw new HttpError(400, 'This scheme does not ask for that document');
  const saved = await saveFile(trx, file, actor.id);
  const [d] = await trx('scholarship_documents').insert({ application_id: id, doc_type: type, file_id: saved.id }).onConflict(['application_id', 'doc_type']).merge(['file_id']).returning('*');
  await audit(trx, actor, 'scholarship_application.document_added', 'scholarship_application', id, { after: { type } });
  return d;
});
export const submitApplication = (actor, id) => db.transaction(async (trx) => {
  const a = await ownApplication(trx, actor, id);
  if (a.status !== 'draft') throw new HttpError(409, 'This application has already been submitted');
  const s = await find(trx, 'scholarship_schemes', a.scheme_id, 'Scheme');
  if (s.status !== 'open' || s.closes_at < new Date()) throw new HttpError(409, 'The deadline for this scheme has passed');
  const have = await trx('scholarship_documents').where({ application_id: id }).pluck('doc_type');
  const missing = s.documents.filter((d) => d.required && !have.includes(d.key));
  if (missing.length) throw new HttpError(400, 'The application is not complete', missing.map((d) => ({ field: d.key, message: `${d.label} must be uploaded` })));
  await trx('scholarship_applications').where({ id }).update({ status: 'submitted', submitted_at: trx.fn.now() });
  await notifyPerson(trx, actor.personId, 'scholarship_received', `${s.name}: application received`, `We have received your application. ${NOTICE}`, { category: 'finance' });
  await audit(trx, actor, 'scholarship_application.submitted', 'scholarship_application', id);
});
export const withdrawApplication = (actor, id) => db.transaction(async (trx) => {
  const a = await ownApplication(trx, actor, id);
  if (!['draft', 'submitted', 'shortlisted'].includes(a.status)) throw new HttpError(409, 'This application can no longer be withdrawn');
  await trx('scholarship_applications').where({ id }).update({ status: 'withdrawn' });
  await audit(trx, actor, 'scholarship_application.withdrawn', 'scholarship_application', id);
});

const applications = () => db('scholarship_applications as a').join('scholarship_schemes as h', 'h.id', 'a.scheme_id').join('students as s', 's.id', 'a.student_id').join('persons as p', 'p.id', 's.person_id')
  .select('a.id', 'a.scheme_id', 'a.student_id', 'a.status', 'a.submitted_at', 'a.decision_note', 'h.name as scheme_name', 's.student_number', db.raw(`${fullNameSql()} as student_name`))
  .select(db.raw('(SELECT round(avg(total), 2) FROM scholarship_scores x WHERE x.application_id = a.id) AS average_score, (SELECT count(*) FROM scholarship_scores x WHERE x.application_id = a.id) AS reviews'));
export const myApplications = async (actor) => (await applications().where('s.person_id', actor.personId).orderBy('a.created_at', 'desc')).map(({ average_score, reviews, ...a }) => a);
export const listApplications = (f) => {
  const q = applications().whereNot('a.status', 'draft');
  if (f.schemeId) q.where('a.scheme_id', f.schemeId);
  if (f.status) q.where('a.status', f.status);
  return paginate(q, f, [{ column: 'average_score', order: 'desc', nulls: 'last' }, 'a.submitted_at', 'a.id']);
};
// Statements of hardship are sensitive, so only the panel and the applicant see them and each reading is logged.
export const getApplication = async (actor, id) => {
  const a = await applications().where('a.id', id).select('a.statement', 'a.circumstances', 's.person_id').first();
  const own = a?.person_id === actor.personId;
  if (!a || (!own && (!can(actor, 'scholarships.review') || a.status === 'draft'))) throw new HttpError(404, 'Application not found');
  if (!own) await audit(db, actor, 'scholarship_application.opened', 'scholarship_application', id);
  const documents = await db('scholarship_documents as d').join('files as f', 'f.id', 'd.file_id').where('d.application_id', id).select('d.id', 'd.doc_type', 'f.file_name', 'f.size_bytes');
  if (own) return { ...Object.fromEntries(Object.entries(a).filter(([k]) => !['average_score', 'reviews'].includes(k))), documents };
  return { ...a, documents, scores: await db('scholarship_scores').where({ application_id: id }) };
};
export const documentFile = async (actor, id, documentId) => {
  await getApplication(actor, id);
  const d = await db('scholarship_documents').where({ id: documentId, application_id: id }).first('file_id');
  if (!d) throw new HttpError(404, 'Document not found');
  return d.file_id;
};

export const score = (actor, id, { scores, note }) => db.transaction(async (trx) => {
  const a = await lock(trx, 'scholarship_applications', id, 'Application');
  if (!['submitted', 'shortlisted'].includes(a.status)) throw new HttpError(409, 'This application is not open for scoring');
  if (await trx('students').where({ id: a.student_id, person_id: actor.personId }).first('id')) throw new HttpError(403, 'You cannot score your own application');
  const { rubric } = await find(trx, 'scholarship_schemes', a.scheme_id, 'Scheme');
  const list = rubric.map((r) => {
    const s = scores.find((x) => x.key === r.key)?.score;
    if (typeof s !== 'number' || s < 0 || s > r.max) throw new HttpError(400, `${r.label} needs a score from 0 to ${r.max}`);
    return { key: r.key, score: s };
  });
  await trx('scholarship_scores').insert({ application_id: id, reviewer_id: actor.id, scores: JSON.stringify(list), total: total(list, (s) => s.score), note: note ?? null })
    .onConflict(['application_id', 'reviewer_id']).merge();
  await audit(trx, actor, 'scholarship_application.scored', 'scholarship_application', id, { after: { scores: list } });
});

export const shortlist = (actor, id, { eligible, note }) => db.transaction(async (trx) => {
  const a = await lock(trx, 'scholarship_applications', id, 'Application');
  if (!['submitted', 'shortlisted'].includes(a.status)) throw new HttpError(409, `This application is ${a.status}`);
  if (!eligible && !note) throw new HttpError(400, 'Give a reason');
  await trx('scholarship_applications').where({ id }).update({ status: eligible ? 'shortlisted' : 'declined', eligibility_confirmed_by: actor.id, decision_note: note ?? null });
  if (!eligible) await tell(trx, a, 'We are unable to offer you an award on this occasion.');
  await audit(trx, actor, `scholarship_application.${eligible ? 'shortlisted' : 'declined'}`, 'scholarship_application', id, { after: { note } });
});
const tell = async (trx, a, text) => {
  const { person_id: personId } = await trx('students').where({ id: a.student_id }).first('person_id');
  const { name } = await trx('scholarship_schemes').where({ id: a.scheme_id }).first('name');
  await notifyPerson(trx, personId, 'scholarship_decision', `${name}: decision`, text, { category: 'finance' });
};

// ---- Awards ----

const awardsQuery = (conn = db) => conn('scholarship_awards as w').join('scholarship_schemes as h', 'h.id', 'w.scheme_id').join('students as s', 's.id', 'w.student_id').join('persons as p', 'p.id', 's.person_id')
  .leftJoin('sponsors as sp', 'sp.id', 'h.sponsor_id').leftJoin('academic_years as y', 'y.id', 'w.academic_year_id')
  .select('w.*', 'h.name as scheme_name', 'h.covered_fee_types', 'h.renewal_conditions', 'h.sponsor_id', 'sp.name as sponsor_name', 'y.name as academic_year_name', 's.student_number', 's.person_id', conn.raw(`${fullNameSql()} as student_name`))
  .select(conn.raw('(SELECT coalesce(sum(c.amount), 0) FROM student_credits c WHERE c.award_id = w.id) AS applied'));
const withLeft = (w) => ({ ...w, remaining: w.award_type === 'fixed' ? money(cents(w.award_value) - cents(w.applied)) : null });
export const listAwards = async (f) => {
  const q = awardsQuery();
  for (const [k, col] of Object.entries({ status: 'w.status', schemeId: 'w.scheme_id', studentId: 'w.student_id', sponsorId: 'h.sponsor_id' })) if (f[k]) q.where(col, f[k]);
  const page = await paginate(q, f, [{ column: 'w.created_at', order: 'desc' }, 'w.id']);
  return { ...page, data: page.data.map(withLeft) };
};
export const myAwards = async (actor) => (await awardsQuery().where('s.person_id', actor.personId).whereIn('w.status', ['active', 'ended'])).map(withLeft);

const schemeUsed = async (trx, schemeId) => (await trx('student_credits as c').join('scholarship_awards as w', 'w.id', 'c.award_id').where('w.scheme_id', schemeId).sum({ n: 'c.amount' }).first()).n ?? 0;
// A renewal takes the place of the award it renews.
const checkPlaces = async (trx, s, except) => {
  const { n } = await trx('scholarship_awards').where({ scheme_id: s.id }).whereIn('status', ['proposed', 'active']).modify((q) => { q.whereNotIn('id', except.filter(Boolean)); }).count({ n: '*' }).first();
  if (s.max_awards && n >= s.max_awards) throw new HttpError(409, 'Every award in this scheme has been given');
  if (s.funding_limit && await schemeUsed(trx, s.id) >= s.funding_limit) throw new HttpError(409, 'The funding for this scheme is used up');
};

const propose = async (trx, actor, { scheme, studentId, applicationId = null, renewsId = null, value, academicYearId, reason }) => {
  await checkPlaces(trx, scheme, [renewsId]);
  const awardValue = value ?? scheme.award_value;
  if (awardValue > scheme.award_value) throw new HttpError(400, 'An award cannot be larger than its scheme allows');
  const [w] = await trx('scholarship_awards').insert({
    scheme_id: scheme.id, application_id: applicationId, student_id: studentId, renews_id: renewsId, award_type: scheme.award_type, award_value: awardValue,
    academic_year_id: academicYearId ?? scheme.academic_year_id, proposed_by: actor.id,
  }).returning('*');
  await requestApproval(trx, actor, { kind: 'scholarship.award', entityType: 'scholarship_award', entityId: w.id, reason, payload: { scheme: scheme.name, type: w.award_type, value: awardValue, studentId } });
  return w;
};
export const proposeAward = (actor, applicationId, { value, academicYearId, reason }) => db.transaction(async (trx) => {
  const a = await lock(trx, 'scholarship_applications', applicationId, 'Application');
  if (a.status !== 'shortlisted') throw new HttpError(409, 'Confirm eligibility and shortlist the application first');
  const scheme = await lock(trx, 'scholarship_schemes', a.scheme_id, 'Scheme');
  const { n } = await trx('scholarship_scores').where({ application_id: applicationId }).count({ n: '*' }).first();
  if (n < scheme.panel_size) throw new HttpError(409, `This scheme needs scores from ${scheme.panel_size} panel members. It has ${n}`);
  const w = await propose(trx, actor, { scheme, studentId: a.student_id, applicationId, value, academicYearId, reason });
  await trx('scholarship_applications').where({ id: applicationId }).update({ status: 'proposed' });
  return w;
});
export const proposeRenewal = (actor, awardId, { academicYearId, conditionsMet, reason }) => db.transaction(async (trx) => {
  const old = await lock(trx, 'scholarship_awards', awardId, 'Award');
  if (!['active', 'ended'].includes(old.status)) throw new HttpError(409, 'Only an award that was given can be renewed');
  if (!conditionsMet) throw new HttpError(400, 'Confirm that the renewal conditions are met');
  if (old.academic_year_id === academicYearId) throw new HttpError(409, 'Choose a different academic year');
  const scheme = await lock(trx, 'scholarship_schemes', old.scheme_id, 'Scheme');
  return propose(trx, actor, { scheme, studentId: old.student_id, renewsId: old.id, value: old.award_value, academicYearId, reason });
});
registerApproval('scholarship.award', {
  permission: 'approve.scholarship',
  apply: async (trx, r, actor) => {
    const w = await find(trx, 'scholarship_awards', r.entity_id, 'Award');
    if (await trx('students').where({ id: w.student_id, person_id: actor.personId }).first('id')) throw new HttpError(403, 'You cannot approve your own award');
    await lockStudent(trx, w.student_id);
    const scheme = await lock(trx, 'scholarship_schemes', w.scheme_id, 'Scheme');
    await checkPlaces(trx, scheme, [w.id, w.renews_id]);
    await trx('scholarship_awards').where({ id: w.id }).update({ status: 'active', approval_id: r.id, letter_number: await nextNumber(trx, 'award_letter', thisYear()) });
    if (w.application_id) await trx('scholarship_applications').where({ id: w.application_id }).update({ status: 'awarded' });
    await audit(trx, actor, 'scholarship.awarded', 'scholarship_award', w.id, { after: r.payload });
    await tell(trx, w, `You have been given an award of ${w.award_type === 'percentage' ? `${w.award_value}% of the covered fees` : sle(w.award_value)}. Sign in to read your award letter.`);
    // Fees already billed for the year get the award too.
    const invoices = await trx('student_invoices as i').join('invoice_balances as b', 'b.invoice_id', 'i.id').where({ 'i.student_id': w.student_id, 'i.kind': 'fees' }).where('b.balance', '>', 0).select('i.*').orderBy('i.created_at');
    for (const i of invoices) await applyAwards(trx, actor, i);
  },
  reject: async (trx, r) => {
    const [w] = await trx('scholarship_awards').where({ id: r.entity_id }).update({ status: 'rejected' }).returning('*');
    if (w.application_id) await trx('scholarship_applications').where({ id: w.application_id }).update({ status: 'shortlisted' });
  },
});

export const endAward = (actor, id, reason) => db.transaction(async (trx) => {
  const w = await lock(trx, 'scholarship_awards', id, 'Award');
  if (w.status !== 'active') throw new HttpError(409, `This award is ${w.status}`);
  await trx('scholarship_awards').where({ id }).update({ status: 'ended', end_reason: reason });
  await audit(trx, actor, 'scholarship.ended', 'scholarship_award', id, { after: { reason } });
});

// Puts the student's active awards against one invoice. Runs when an invoice is issued and when an award is approved.
export const applyAwards = async (trx, actor, invoice) => {
  const awards = await trx('scholarship_awards').where({ student_id: invoice.student_id, status: 'active' }).orderBy('created_at');
  for (const w of awards) {
    if (w.academic_year_id && w.academic_year_id !== invoice.academic_year_id) continue;
    if (await trx('student_credits').where({ award_id: w.id, invoice_id: invoice.id }).first('id')) continue;
    const scheme = await lock(trx, 'scholarship_schemes', w.scheme_id, 'Scheme');
    const others = await trx('student_credits as c').leftJoin('scholarship_awards as x', 'x.id', 'c.award_id').leftJoin('scholarship_schemes as h', 'h.id', 'x.scheme_id').where('c.invoice_id', invoice.id)
      .whereIn('c.kind', ['scholarship', 'discount', 'waiver']).groupBy('c.kind', 'h.can_combine').having(trx.raw('sum(c.amount) > 0')).select('h.can_combine');
    if (others.length && (!scheme.can_combine || others.some((o) => o.can_combine === false))) continue;
    const covers = (l) => !scheme.covered_fee_types.length || scheme.covered_fee_types.includes(l.feeType);
    const covered = cents(total(invoice.lines.filter(covers)));
    const used = (await trx('student_credits').where({ award_id: w.id }).sum({ n: 'amount' }).first()).n ?? 0;
    let amount = w.award_type === 'percentage' ? Math.round((covered * w.award_value) / 100) : Math.min(covered, cents(w.award_value) - cents(used));
    if (scheme.funding_limit) amount = Math.min(amount, cents(scheme.funding_limit) - cents(await schemeUsed(trx, scheme.id)));
    if (amount <= 0) continue;
    const breakdown = await spread(trx, invoice, money(amount), covers);
    if (!breakdown.length) continue;
    await addCredit(trx, actor, {
      invoice, kind: 'scholarship', breakdown, reason: scheme.name, approvalId: w.approval_id, awardId: w.id, debitAccount: scheme.sponsor_id ? '#sponsor_receivables' : '#scholarships',
    });
  }
};

export const awardLetter = async (actor, id) => {
  const w = await awardsQuery().where('w.id', id).first();
  if (!w || !w.letter_number || (w.person_id !== actor.personId && !can(actor, 'scholarships.manage') && !can(actor, 'scholarships.review'))) throw new HttpError(404, 'Award letter not found');
  const { decided_at: awardedAt } = await db('approval_requests').where({ id: w.approval_id }).first('decided_at');
  return { ...withLeft(w), awarded_at: awardedAt, institution: await db('institution').first(), notice: NOTICE };
};
