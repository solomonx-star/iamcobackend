// Shared by the careers module.
import { createHash, randomBytes } from 'crypto';
import { registerPersonalData } from '../services/privacy.service.js';
import HttpError from '../utils/httpError.js';

export const FINISHED = ['completed', 'graduated', 'alumni'];
export const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
export const newToken = () => randomBytes(24).toString('base64url');

// What someone is to the careers service: a current student, someone who finished, or both.
export const standing = async (conn, personId) => {
  const rows = await conn('enrolments as e').join('students as s', 's.id', 'e.student_id').where('s.person_id', personId).whereIn('e.status', ['admitted', 'active', 'deferred', ...FINISHED]).select('e.id', 'e.status', 'e.programme_id');
  return { enrolments: rows, student: rows.some((r) => !FINISHED.includes(r.status)), alumni: rows.some((r) => FINISHED.includes(r.status)) };
};
export const assertMember = async (conn, personId) => {
  const who = await standing(conn, personId);
  if (!who.student && !who.alumni) throw new HttpError(403, 'Only students and alumni can do this');
  return who;
};
export const assertAlumni = async (conn, personId) => {
  const who = await standing(conn, personId);
  if (!who.alumni) throw new HttpError(403, 'Only alumni can do this');
  return who;
};
export const reaches = (audience, who) => audience === 'all' || (audience === 'students' ? who.student : who.alumni);

registerPersonalData('opportunityApplications', (c, s) => s.personId && c('opportunity_applications as a').join('opportunities as o', 'o.id', 'a.opportunity_id').where('a.person_id', s.personId).select('o.title', 'a.statement', 'a.status', 'a.created_at'));
registerPersonalData('placements', (c, s) => s.studentId && c('placements as p').join('enrolments as e', 'e.id', 'p.enrolment_id').join('employers as m', 'm.id', 'p.employer_id').where('e.student_id', s.studentId).select('m.name as employer', 'p.role', 'p.starts_on', 'p.ends_on', 'p.status'));
registerPersonalData('alumniProfile', (c, s) => s.personId && c('alumni_profiles').where({ person_id: s.personId }));
registerPersonalData('graduateOutcomes', (c, s) => s.studentId && c('graduate_outcomes as g').join('enrolments as e', 'e.id', 'g.enrolment_id').where('e.student_id', s.studentId).select('g.outcome', 'g.employer_name', 'g.job_title', 'g.answers', 'g.recorded_at'));
registerPersonalData('careersSupport', (c, s) => s.personId && c('career_support_requests').where({ person_id: s.personId }).select('kind', 'details', 'response', 'created_at'));
registerPersonalData('gifts', (c, s) => s.personId && c('alumni_gifts').where({ person_id: s.personId }).select('gift_number', 'amount', 'purpose', 'received_on', 'status'));
registerPersonalData('qualificationChecks', (c, s) => s.studentId && c('verification_requests as v').join('enrolments as e', 'e.id', 'v.enrolment_id').where('e.student_id', s.studentId).select('v.organisation', 'v.purpose', 'v.consent', 'v.status', 'v.created_at'));

export const nameOf = async (conn, personId) => { const p = await conn('persons').where({ id: personId }).first('first_name', 'last_name'); return `${p.first_name} ${p.last_name}`; };
