// Alumni profiles, consent, mentorship, graduate outcome surveys and gifts.
import db from '../config/db.js';
import { find, fullNameSql, lock, thisYear, today } from '../finance/common.js';
import { bankLedger, post } from '../finance/ledger.js';
import { audit } from '../services/audit.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertAlumni, assertMember, FINISHED, nameOf } from './common.js';

const PROFILE = ['headline', 'employerName', 'jobTitle', 'industry', 'location', 'linkedinUrl', 'bio', 'inDirectory', 'isMentor', 'mentorTopics'];
const consent = async (conn, personId) => Boolean((await conn('consent_records').where({ purpose: 'alumni_contact', person_id: personId }).orderBy('id', 'desc').first('granted'))?.granted);

// ---- Own profile ----

export const myProfile = async (actor) => {
  const who = await assertAlumni(db, actor.personId);
  return { ...((await db('alumni_profiles').where({ person_id: actor.personId }).first()) ?? { in_directory: false, is_mentor: false }), agrees_to_contact: await consent(db, actor.personId), enrolments: who.enrolments };
};
export const saveProfile = (actor, b) => db.transaction(async (trx) => {
  await assertAlumni(trx, actor.personId);
  const row = pick(b, PROFILE);
  if (Object.keys(row).length) await trx('alumni_profiles').insert({ person_id: actor.personId, ...row }).onConflict('person_id').merge(Object.keys(row));
  if (b.agreesToContact !== undefined && b.agreesToContact !== await consent(trx, actor.personId)) {
    await trx('consent_records').insert({ purpose: 'alumni_contact', person_id: actor.personId, granted: b.agreesToContact, source: 'alumni profile', recorded_by: actor.id });
  }
  await audit(trx, actor, 'alumni_profile.saved', 'person', actor.personId, { after: row });
});

// ---- Directory ----

const alumni = (conn = db) => conn('enrolments as e').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id').join('programmes as pr', 'pr.id', 'e.programme_id').leftJoin('alumni_profiles as a', 'a.person_id', 'p.id').whereIn('e.status', FINISHED);
const PUBLIC = ['p.id as person_id', 'pr.name as programme_name', 'e.ended_on', 'a.headline', 'a.employer_name', 'a.job_title', 'a.industry', 'a.location', 'a.linkedin_url', 'a.bio', 'a.is_mentor', 'a.mentor_topics'];
const search = (q, f) => {
  if (f.programmeId) q.where('e.programme_id', f.programmeId);
  if (f.year) q.whereRaw('extract(year FROM e.ended_on) = ?', [Number(f.year)]);
  if (f.mentors === 'true') q.where('a.is_mentor', true);
  if (f.search) q.where((w) => w.whereRaw(`${fullNameSql()} ILIKE ?`, [like(f.search)]).orWhereILike('a.employer_name', like(f.search)).orWhereILike('a.industry', like(f.search)).orWhereILike('a.mentor_topics', like(f.search)));
  return q;
};
// Only people who chose to appear, and no phone number or email address.
export const directory = async (actor, f) => {
  await assertMember(db, actor.personId);
  return paginate(search(alumni().where('a.in_directory', true), f).select(PUBLIC).select(db.raw(`${fullNameSql()} as name`)), f, ['p.last_name', 'p.first_name', 'e.id']);
};
export const listAlumni = (f) => {
  const q = search(alumni(), f).select(PUBLIC).select('a.in_directory', 's.student_number', db.raw(`${fullNameSql()} as name`),
    db.raw("coalesce((SELECT k.granted FROM consent_records k WHERE k.person_id = p.id AND k.purpose = 'alumni_contact' ORDER BY k.id DESC LIMIT 1), false) AS agrees_to_contact"));
  return paginate(q, f, ['p.last_name', 'p.first_name', 'e.id']);
};

// ---- Mentorship ----

export const askMentor = (actor, mentorId, goal) => db.transaction(async (trx) => {
  await assertMember(trx, actor.personId);
  if (mentorId === actor.personId) throw new HttpError(400, 'Choose someone else');
  if (!(await trx('alumni_profiles').where({ person_id: mentorId, is_mentor: true, in_directory: true }).first('person_id'))) throw new HttpError(404, 'This person is not offering mentorship');
  const added = await trx('mentorships').insert({ mentor_id: mentorId, mentee_id: actor.personId, goal }).onConflict(trx.raw("(mentor_id, mentee_id) WHERE status IN ('requested','active')")).ignore().returning('*');
  if (!added.length) throw new HttpError(409, 'You already have an open request with this mentor');
  await audit(trx, actor, 'mentorship.requested', 'mentorship', added[0].id);
  await notifyPerson(trx, mentorId, 'mentorship_requested', 'Someone asks for your mentorship', `${await nameOf(trx, actor.personId)} would like you as a mentor. Sign in to read the request and answer.`, { category: 'service' });
  return added[0];
});
// Each side sees the other's email address only while the mentorship is active.
export const myMentorships = (actor) => db('mentorships as m').join('persons as a', 'a.id', 'm.mentor_id').join('persons as b', 'b.id', 'm.mentee_id').leftJoin('users as ua', 'ua.person_id', 'a.id').leftJoin('users as ub', 'ub.person_id', 'b.id')
  .where((w) => w.where('m.mentor_id', actor.personId).orWhere('m.mentee_id', actor.personId)).orderBy('m.created_at', 'desc')
  .select('m.*', db.raw(`${fullNameSql('a')} as mentor_name, ${fullNameSql('b')} as mentee_name, CASE WHEN m.status <> 'active' THEN NULL WHEN m.mentor_id = ? THEN coalesce(ub.email, b.email) ELSE coalesce(ua.email, a.email) END AS contact_email`, [actor.personId]));
export const answerMentorship = (actor, id, { accept, reply }) => db.transaction(async (trx) => {
  const m = await lock(trx, 'mentorships', id, 'Request');
  if (m.mentor_id !== actor.personId) throw new HttpError(404, 'Request not found');
  if (m.status !== 'requested') throw new HttpError(409, `This request is already ${m.status}`);
  await trx('mentorships').where({ id }).update({ status: accept ? 'active' : 'declined', reply: reply ?? null, answered_at: trx.fn.now() });
  await audit(trx, actor, `mentorship.${accept ? 'accepted' : 'declined'}`, 'mentorship', id);
  await notifyPerson(trx, m.mentee_id, 'mentorship_answered', `Your mentorship request was ${accept ? 'accepted' : 'declined'}`, accept ? 'Sign in to see how to contact your mentor.' : 'You can ask another mentor in the alumni directory.', { category: 'service' });
});
export const endMentorship = (actor, id) => db.transaction(async (trx) => {
  const m = await lock(trx, 'mentorships', id, 'Mentorship');
  if (![m.mentor_id, m.mentee_id].includes(actor.personId)) throw new HttpError(404, 'Mentorship not found');
  if (!['requested', 'active'].includes(m.status)) throw new HttpError(409, `This mentorship is already ${m.status}`);
  await trx('mentorships').where({ id }).update({ status: 'ended', ended_at: trx.fn.now() });
  await audit(trx, actor, 'mentorship.ended', 'mentorship', id);
});

// ---- Graduate outcomes ----

const inSurvey = (conn, v) => alumni(conn).whereBetween('e.ended_on', [v.finished_from, v.finished_to]);
export const listSurveys = async () => {
  const rows = await db('outcome_surveys').orderBy('opens_on', 'desc');
  return Promise.all(rows.map(async (v) => ({
    ...v, graduates: (await inSurvey(db, v).count({ n: '*' }).first()).n, answers: (await db('graduate_outcomes').where({ survey_id: v.id }).count({ n: '*' }).first()).n,
  })));
};
export const createSurvey = (actor, b) => db.transaction(async (trx) => {
  const questions = b.questions ?? [];
  if (new Set(questions.map((q) => q.key)).size !== questions.length) throw new HttpError(400, 'Each question needs its own key');
  const [v] = await trx('outcome_surveys').insert({ ...pick(b, ['title', 'finishedFrom', 'finishedTo', 'opensOn', 'closesOn']), questions: JSON.stringify(questions.map(({ key, label }) => ({ key, label }))), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'outcome_survey.created', 'outcome_survey', v.id, { after: v });
  return v;
});
const isOpen = (v) => v.opens_on <= today() && v.closes_on >= today();
export const inviteToSurvey = (actor, id) => db.transaction(async (trx) => {
  const v = await lock(trx, 'outcome_surveys', id, 'Survey');
  if (!isOpen(v)) throw new HttpError(409, 'This survey is not open');
  const people = await inSurvey(trx, v).whereNotIn('e.id', trx('graduate_outcomes').where({ survey_id: id }).select('enrolment_id')).distinct('p.id').pluck('p.id');
  let sent = 0;
  for (const p of people) {
    if (!(await consent(trx, p))) continue;
    await notifyPerson(trx, p, 'outcome_survey', v.title, `Please tell us what you have done since you finished. Sign in before ${v.closes_on} to answer.`, { category: 'service' });
    sent += 1;
  }
  await trx('outcome_surveys').where({ id }).update({ invited_at: trx.fn.now() });
  await audit(trx, actor, 'outcome_survey.invited', 'outcome_survey', id, { after: { sent } });
  return { sent, withoutConsent: people.length - sent };
});
export const mySurveys = async (actor) => {
  const rows = await db('outcome_surveys').where('opens_on', '<=', today()).where('closes_on', '>=', today()).orderBy('closes_on');
  const list = await Promise.all(rows.map(async (v) => ({
    id: v.id, title: v.title, questions: v.questions, closes_on: v.closes_on,
    enrolments: await inSurvey(db, v).where('p.id', actor.personId).leftJoin('graduate_outcomes as g', (j) => j.on('g.enrolment_id', 'e.id').andOn('g.survey_id', db.raw('?', [v.id]))).select('e.id as enrolment_id', 'pr.name as programme_name', db.raw('g.id IS NOT NULL AS answered')),
  })));
  return list.filter((v) => v.enrolments.length);
};
// Staff may record an answer given by phone. The record says who entered it.
export const answerSurvey = (actor, id, b, { staff = false } = {}) => db.transaction(async (trx) => {
  const v = await find(trx, 'outcome_surveys', id, 'Survey');
  if (!isOpen(v)) throw new HttpError(409, 'This survey is not open');
  const e = await inSurvey(trx, v).where('e.id', b.enrolmentId).first('e.id', 'p.id as person_id');
  if (!e || (!staff && e.person_id !== actor.personId)) throw new HttpError(404, 'This survey does not cover that enrolment');
  const answers = Object.fromEntries(v.questions.filter((q) => typeof b.answers?.[q.key] === 'string').map((q) => [q.key, b.answers[q.key].slice(0, 2000)]));
  const row = { ...pick(b, ['outcome', 'employerName', 'jobTitle', 'relatedToStudy', 'monthsToFirstJob']), answers: JSON.stringify(answers), recorded_by: staff ? actor.id : null, recorded_at: trx.fn.now() };
  const [g] = await trx('graduate_outcomes').insert({ ...row, survey_id: id, enrolment_id: e.id }).onConflict(['survey_id', 'enrolment_id']).merge().returning('id');
  await audit(trx, actor, 'graduate_outcome.recorded', 'graduate_outcome', g.id);
});

// ---- Gifts ----

export const listGifts = (f) => {
  const q = db('alumni_gifts');
  if (f.status) q.where({ status: f.status });
  return paginate(q.select('*'), f, [{ column: 'received_on', order: 'desc' }, 'id']);
};
export const myGifts = (actor) => db('alumni_gifts').where({ person_id: actor.personId }).orderBy('received_on', 'desc').select('gift_number', 'purpose', 'amount', 'received_on', 'status');
export const recordGift = (actor, b) => db.transaction(async (trx) => {
  if (b.personId) await assertAlumni(trx, b.personId);
  const [g] = await trx('alumni_gifts').insert({
    ...pick(b, ['personId', 'purpose', 'amount', 'method', 'reference', 'bankAccountId', 'receivedOn', 'isAnonymous']), donor_name: b.donorName ?? await nameOf(trx, b.personId), gift_number: await nextNumber(trx, 'alumni_gift', thisYear()), recorded_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'alumni_gift.recorded', 'alumni_gift', g.id, { after: g });
  return g;
});
export const verifyGift = (actor, id, approve) => db.transaction(async (trx) => {
  const g = await lock(trx, 'alumni_gifts', id, 'Gift');
  if (g.status !== 'pending') throw new HttpError(409, `This gift is already ${g.status}`);
  if (g.recorded_by === actor.id) throw new HttpError(403, 'Someone else must verify a gift you recorded');
  const status = approve ? 'verified' : 'rejected';
  await trx('alumni_gifts').where({ id }).update({ status, verified_by: actor.id, verified_at: trx.fn.now() });
  if (approve) {
    await post(trx, actor, {
      description: `Gift ${g.gift_number}: ${g.purpose}`, sourceType: 'alumni_gift', sourceId: id,
      lines: [{ account: await bankLedger(trx, g.method, g.bank_account_id), debit: g.amount }, { account: '#other_income', credit: g.amount }],
    });
    if (g.person_id) await notifyPerson(trx, g.person_id, 'gift_received', 'Thank you for your gift', `We have received your gift ${g.gift_number}.`, { category: 'finance' });
  }
  await audit(trx, actor, `alumni_gift.${status}`, 'alumni_gift', id);
});
