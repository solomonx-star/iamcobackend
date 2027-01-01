// Employers, opportunities and applications to them, careers events and careers support.
import db from '../config/db.js';
import { find, fullNameSql, lock, today } from '../finance/common.js';
import { can } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notifyPerson } from '../services/notification.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertMember, reaches } from './common.js';

const CAREERS = { category: 'announcement' };
const save = async (trx, actor, table, type, id, row, before) => {
  if (id && !Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [r] = id ? await trx(table).where({ id }).update(row).returning('*') : await trx(table).insert({ ...row, created_by: actor.id }).returning('*');
  await audit(trx, actor, `${type}.${id ? 'updated' : 'created'}`, type, r.id, { before, after: r });
  return r;
};

// ---- Employers ----

const EMPLOYER = ['name', 'industry', 'website', 'address', 'contactName', 'contactEmail', 'contactPhone', 'isPartner', 'agreementEndsOn', 'notes', 'status'];
export const listEmployers = (f) => {
  const q = db('employers as m').select('m.*', db.raw(`(SELECT count(*) FROM placements p WHERE p.employer_id = m.id AND p.status <> 'cancelled') AS placements,
    (SELECT count(*) FROM opportunities o WHERE o.employer_id = m.id AND o.status = 'published' AND o.closes_on >= current_date) AS open_opportunities`));
  if (f.status) q.where('m.status', f.status);
  if (f.isPartner) q.where('m.is_partner', f.isPartner === 'true');
  if (f.search) q.where((w) => w.whereILike('m.name', like(f.search)).orWhereILike('m.industry', like(f.search)));
  return paginate(q, f, ['m.name', 'm.id']);
};
export const getEmployer = async (id) => ({
  ...(await find(db, 'employers', id, 'Employer')),
  opportunities: await db('opportunities').where({ employer_id: id }).orderBy('created_at', 'desc').select('id', 'title', 'kind', 'status', 'closes_on'),
  evaluations: await db('placement_evaluations as v').join('placements as p', 'p.id', 'v.placement_id').where({ 'p.employer_id': id, 'v.source': 'student' }).avg({ average: 'v.average' }).count({ count: '*' }).first(),
});
export const saveEmployer = (actor, id, b, file) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'employers', id, 'Employer');
  const row = pick(b, EMPLOYER);
  if (file) row.agreement_file_id = (await saveFile(trx, file, actor.id)).id;
  return save(trx, actor, 'employers', 'employer', id, row, before);
});
export const agreementFile = async (id) => {
  const m = await find(db, 'employers', id, 'Employer');
  if (!m.agreement_file_id) throw new HttpError(404, 'File not found');
  return m.agreement_file_id;
};

// ---- Opportunities ----

const OPPORTUNITY = ['employerId', 'kind', 'title', 'description', 'requirements', 'location', 'terms', 'positions', 'audience', 'programmeIds', 'applyUrl', 'closesOn'];
const opportunities = (conn = db) => conn('opportunities as o').join('employers as m', 'm.id', 'o.employer_id').select('o.*', 'm.name as employer_name', 'm.status as employer_status');
const openNow = (q) => q.where('o.status', 'published').where('o.closes_on', '>=', today()).where('m.status', 'approved');

export const listOpportunities = (f) => {
  const q = opportunities().select(db.raw('(SELECT count(*) FROM opportunity_applications a WHERE a.opportunity_id = o.id) AS applications'));
  for (const [k, col] of Object.entries({ status: 'o.status', kind: 'o.kind', employerId: 'o.employer_id' })) if (f[k]) q.where(col, f[k]);
  return paginate(q, f, [{ column: 'o.closes_on', order: 'desc' }, 'o.id']);
};
export const saveOpportunity = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'opportunities', id, 'Opportunity');
  if (before && b.employerId && b.employerId !== before.employer_id) throw new HttpError(409, 'The employer cannot be changed. Create a new opportunity');
  if (b.employerId) await find(trx, 'employers', b.employerId, 'Employer');
  if (b.programmeIds?.length && (await trx('programmes').whereIn('id', b.programmeIds).pluck('id')).length !== new Set(b.programmeIds).size) throw new HttpError(400, 'Unknown programme');
  return save(trx, actor, 'opportunities', 'opportunity', id, pick(b, OPPORTUNITY), before);
});
export const setOpportunityStatus = (actor, id, status) => db.transaction(async (trx) => {
  const o = await lock(trx, 'opportunities', id, 'Opportunity');
  if (o.status === status) throw new HttpError(409, `This opportunity is already ${status}`);
  if (status === 'published') {
    if ((await find(trx, 'employers', o.employer_id, 'Employer')).status !== 'approved') throw new HttpError(409, 'Approve the employer before publishing its opportunities');
    if (o.closes_on < today()) throw new HttpError(409, 'The closing date has passed');
  }
  await trx('opportunities').where({ id }).update({ status, ...(status === 'published' ? { published_at: trx.fn.now() } : {}) });
  await audit(trx, actor, `opportunity.${status}`, 'opportunity', id, { before: { status: o.status }, after: { status } });
});

// The job board: what this student or graduate may apply for.
export const jobBoard = async (actor, f) => {
  const who = await assertMember(db, actor.personId);
  const q = openNow(opportunities()).where((w) => { for (const a of ['students', 'alumni']) if (reaches(a, who)) w.orWhere('o.audience', a); w.orWhere('o.audience', 'all'); })
    .whereRaw('(cardinality(o.programme_ids) = 0 OR o.programme_ids && ?::uuid[])', [who.enrolments.map((e) => e.programme_id)]);
  if (f.kind) q.where('o.kind', f.kind);
  if (f.search) q.where((w) => w.whereILike('o.title', like(f.search)).orWhereILike('m.name', like(f.search)).orWhereILike('o.location', like(f.search)));
  q.select(db.raw('(SELECT a.status FROM opportunity_applications a WHERE a.opportunity_id = o.id AND a.person_id = ?) AS my_application', [actor.personId]));
  const page = await paginate(q, f, ['o.closes_on', 'o.id']);
  return { ...page, data: page.data.map(({ created_by, employer_status, status, ...o }) => o) };
};
const event = (trx, id, actor, status, note) => trx('opportunity_application_events').insert({ application_id: id, status, note: note ?? null, by_user: actor.id });
export const apply = (actor, opportunityId, b, file) => db.transaction(async (trx) => {
  const who = await assertMember(trx, actor.personId);
  const o = await openNow(opportunities(trx)).where('o.id', opportunityId).first();
  const fits = o && reaches(o.audience, who) && (!o.programme_ids.length || who.enrolments.some((e) => o.programme_ids.includes(e.programme_id)));
  if (!fits) throw new HttpError(404, 'This opportunity is not open to you');
  if (o.apply_url) throw new HttpError(409, 'Apply on the employer\'s own page for this one');
  const cv = file ? (await saveFile(trx, file, actor.id)).id : null;
  const added = await trx('opportunity_applications').insert({ opportunity_id: opportunityId, person_id: actor.personId, statement: b.statement, cv_file_id: cv }).onConflict(['opportunity_id', 'person_id']).ignore().returning('*');
  if (!added.length) throw new HttpError(409, 'You have already applied');
  await event(trx, added[0].id, actor, 'submitted');
  await audit(trx, actor, 'opportunity_application.submitted', 'opportunity_application', added[0].id);
  return added[0];
});
const applications = (conn = db) => conn('opportunity_applications as a').join('opportunities as o', 'o.id', 'a.opportunity_id').join('employers as m', 'm.id', 'o.employer_id').join('persons as p', 'p.id', 'a.person_id')
  .select('a.*', 'o.title as opportunity_title', 'o.kind', 'm.name as employer_name', conn.raw(`${fullNameSql()} as applicant_name`), 'p.email as applicant_email', 'p.phone as applicant_phone');
export const listApplicants = (opportunityId, f) => {
  const q = applications().where('a.opportunity_id', opportunityId);
  if (f.status) q.where('a.status', f.status);
  return paginate(q, f, ['a.created_at', 'a.id']);
};
export const myApplications = async (actor) => (await applications().where('a.person_id', actor.personId).orderBy('a.created_at', 'desc')).map(({ applicant_email, applicant_phone, ...a }) => a);
export const getApplication = async (actor, id) => {
  const a = await applications().where('a.id', id).first();
  const own = a?.person_id === actor.personId;
  if (!a || (!own && !can(actor, 'careers.manage'))) throw new HttpError(404, 'Application not found');
  const events = await db('opportunity_application_events').where({ application_id: id }).orderBy('id').select('status', 'at', ...(own ? [] : ['note']));
  return { ...a, events };
};
export const cvFile = async (actor, id) => {
  const a = await getApplication(actor, id);
  if (!a.cv_file_id) throw new HttpError(404, 'File not found');
  await audit(db, actor, 'opportunity_application.cv_opened', 'opportunity_application', id);
  return a.cv_file_id;
};
const MOVES = {
  submitted: ['shortlisted', 'interview', 'offered', 'rejected'], shortlisted: ['interview', 'offered', 'rejected'], interview: ['interview', 'offered', 'rejected'], offered: ['rejected'],
};
const OWN_MOVES = { submitted: ['withdrawn'], shortlisted: ['withdrawn'], interview: ['withdrawn'], offered: ['accepted', 'declined'] };
export const moveApplication = (actor, id, b) => db.transaction(async (trx) => {
  await lock(trx, 'opportunity_applications', id, 'Application');
  const a = await applications(trx).where('a.id', id).first();
  const own = a.person_id === actor.personId;
  if (!own && !can(actor, 'careers.manage')) throw new HttpError(404, 'Application not found');
  if (!((own ? OWN_MOVES : MOVES)[a.status] ?? []).includes(b.status)) throw new HttpError(409, `An application that is ${a.status} cannot become ${b.status}`);
  if (b.status === 'interview' && !b.interviewAt) throw new HttpError(400, 'Give the interview date and time');
  await trx('opportunity_applications').where({ id }).update({ status: b.status, ...pick(b, ['interviewAt', 'interviewPlace']) });
  await event(trx, id, actor, b.status, b.note);
  await audit(trx, actor, `opportunity_application.${b.status}`, 'opportunity_application', id, { before: { status: a.status }, after: { status: b.status } });
  if (!own) await notifyPerson(trx, a.person_id, 'opportunity_update', `${a.opportunity_title}: your application`, `Your application to ${a.employer_name} is now: ${b.status}. Sign in to see the details.`, CAREERS);
});

// ---- Events ----

const EVENT = ['kind', 'title', 'description', 'startsAt', 'endsAt', 'place', 'meetingLink', 'campusId', 'employerId', 'audience', 'capacity'];
const events = (conn = db) => conn('career_events as v').leftJoin('employers as m', 'm.id', 'v.employer_id').leftJoin('campuses as c', 'c.id', 'v.campus_id')
  .select('v.*', 'm.name as employer_name', 'c.name as campus_name', conn.raw('(SELECT count(*) FROM career_event_bookings b WHERE b.event_id = v.id) AS booked'));
export const listEvents = (f) => {
  const q = events();
  if (f.status) q.where('v.status', f.status);
  if (f.kind) q.where('v.kind', f.kind);
  return paginate(q, f, [{ column: 'v.starts_at', order: 'desc' }, 'v.id']);
};
export const saveEvent = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'career_events', id, 'Event');
  if (before?.status === 'cancelled') throw new HttpError(409, 'This event was cancelled');
  return save(trx, actor, 'career_events', 'career_event', id, pick(b, EVENT), before);
});
const bookedPeople = (trx, id) => trx('career_event_bookings').where({ event_id: id }).pluck('person_id');
export const publishEvent = (actor, id) => db.transaction(async (trx) => {
  const v = await lock(trx, 'career_events', id, 'Event');
  if (v.status !== 'draft') throw new HttpError(409, `This event is already ${v.status}`);
  if (v.starts_at < new Date()) throw new HttpError(409, 'This event is in the past');
  await trx('career_events').where({ id }).update({ status: 'published' });
  await audit(trx, actor, 'career_event.published', 'career_event', id);
});
export const cancelEvent = (actor, id, reason) => db.transaction(async (trx) => {
  const v = await lock(trx, 'career_events', id, 'Event');
  if (v.status === 'cancelled') throw new HttpError(409, 'This event is already cancelled');
  await trx('career_events').where({ id }).update({ status: 'cancelled', cancel_reason: reason });
  await audit(trx, actor, 'career_event.cancelled', 'career_event', id, { after: { reason } });
  for (const p of await bookedPeople(trx, id)) await notifyPerson(trx, p, 'career_event_cancelled', `Cancelled: ${v.title}`, `${v.title} will not take place. ${reason}`, { category: 'service' });
});
export const openEvents = async (actor) => {
  const who = await assertMember(db, actor.personId);
  const mine = await db('career_event_bookings').where({ person_id: actor.personId }).pluck('event_id');
  return (await events().where('v.status', 'published').where('v.ends_at', '>', db.fn.now()).orderBy('v.starts_at')).filter((v) => reaches(v.audience, who))
    .map(({ created_by, meeting_link: link, ...v }) => ({ ...v, full: v.capacity !== null && v.booked >= v.capacity, i_am_booked: mine.includes(v.id), meeting_link: mine.includes(v.id) ? link : null }));
};
export const book = (actor, id, going) => db.transaction(async (trx) => {
  const who = await assertMember(trx, actor.personId);
  const v = await lock(trx, 'career_events', id, 'Event'); // the lock keeps the last place from being given twice
  if (v.status !== 'published' || v.ends_at < new Date() || !reaches(v.audience, who)) throw new HttpError(409, 'This event is not open to you');
  if (!going) { await trx('career_event_bookings').where({ event_id: id, person_id: actor.personId }).whereNull('attended').del(); return; }
  const people = await bookedPeople(trx, id);
  if (people.includes(actor.personId)) return;
  if (v.capacity !== null && people.length >= v.capacity) throw new HttpError(409, 'This event is full');
  await trx('career_event_bookings').insert({ event_id: id, person_id: actor.personId });
});
export const attendees = (id) => db('career_event_bookings as b').join('persons as p', 'p.id', 'b.person_id').where('b.event_id', id).orderBy('p.last_name').select('b.person_id', 'b.booked_at', 'b.attended', db.raw(`${fullNameSql()} as name`));
export const markAttendance = (actor, id, list) => db.transaction(async (trx) => {
  const v = await lock(trx, 'career_events', id, 'Event');
  if (v.starts_at > new Date()) throw new HttpError(409, 'This event has not started');
  for (const a of list) {
    if (!(await trx('career_event_bookings').where({ event_id: id, person_id: a.personId }).update({ attended: a.attended }))) throw new HttpError(404, 'Someone on the list did not book');
  }
  await audit(trx, actor, 'career_event.attendance', 'career_event', id, { after: { marked: list.length } });
});

// ---- One-to-one support, such as CV reviews and business ideas ----

export const askForSupport = (actor, b, file) => db.transaction(async (trx) => {
  await assertMember(trx, actor.personId);
  const [r] = await trx('career_support_requests').insert({ person_id: actor.personId, kind: b.kind, details: b.details, file_id: file ? (await saveFile(trx, file, actor.id, { office: true })).id : null }).returning('*');
  await audit(trx, actor, 'career_support.asked', 'career_support_request', r.id, { after: { kind: r.kind } });
  return r;
});
export const mySupport = (actor) => db('career_support_requests').where({ person_id: actor.personId }).orderBy('created_at', 'desc');
export const listSupport = (f) => {
  const q = db('career_support_requests as r').join('persons as p', 'p.id', 'r.person_id').select('r.*', db.raw(`${fullNameSql()} as name`));
  if (f.status) q.where('r.status', f.status);
  if (f.kind) q.where('r.kind', f.kind);
  return paginate(q, f, ['r.created_at', 'r.id']);
};
export const answerSupport = (actor, id, b) => db.transaction(async (trx) => {
  const r = await lock(trx, 'career_support_requests', id, 'Request');
  if (r.status === 'closed') throw new HttpError(409, 'This request is closed');
  if (r.person_id === actor.personId) throw new HttpError(403, 'Someone else must answer your request');
  await trx('career_support_requests').where({ id }).update({ status: 'answered', response: b.response, advisor_id: actor.id, answered_at: trx.fn.now() });
  await audit(trx, actor, 'career_support.answered', 'career_support_request', id);
  await notifyPerson(trx, r.person_id, 'career_support_answered', 'The careers office has answered you', 'Sign in to read the answer to your request.', { category: 'service' });
});
export const supportFile = async (actor, id) => {
  const r = await find(db, 'career_support_requests', id, 'Request');
  if (!r.file_id || (r.person_id !== actor.personId && !can(actor, 'careers.manage'))) throw new HttpError(404, 'File not found');
  return r.file_id;
};
