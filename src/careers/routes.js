// /api/v1/careers and /api/v1/public/careers. Every path is described in docs/CAREERS_AND_QUALITY.md.
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { body, query } from 'express-validator';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { done, file, h, made, pdf } from '../utils/reply.js';
import { bool, check, date, dateTime, ids, list, oneOf, optDate, optDateTime, optList, optText, optUuid, text, uuid } from '../validators/common.js';
import * as alumni from './alumni.js';
import * as emp from './employers.js';
import * as place from './placements.js';
import * as verify from './verification.js';

// A PATCH may leave any field out. A field that is sent must still be valid.
const maybe = (...rules) => rules.map((r) => r.optional());
const web = (f) => body(f).optional({ values: 'falsy' }).isURL({ protocols: ['https', 'http'], require_protocol: true }).withMessage(`${f} must be a web address`);
const mail = (f) => body(f).isEmail().withMessage(`${f} must be an email address`).bail().toLowerCase();
const optMail = (f) => mail(f).optional({ values: 'falsy' });
const int = (f, min, max) => body(f).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
const number = (f, min, max) => body(f).isFloat({ min, max }).withMessage(`${f} must be a number from ${min} to ${max}`).toFloat();
const notFuture = (f) => date(f).bail().custom((v) => v <= new Date().toISOString().slice(0, 10)).withMessage(`${f} cannot be in the future`);
const filters = check(...['employerId', 'programmeId', 'campusId', 'cohortId', 'enrolmentId'].map((f) => query(f).optional().isUUID().withMessage(`Invalid ${f}`)), query('year').optional().isInt({ min: 1900, max: 2200 }).withMessage('Invalid year'),
  ...['status', 'kind', 'search', 'isPartner', 'mentors'].map((f) => query(f).optional().isString().isLength({ max: 100 }).withMessage(`${f} must be text`)));
const reason = check(text('reason'));
// Multipart forms send true and false as words.
const words = (...keys) => (req, res, next) => { for (const k of keys) if (['true', 'false'].includes(req.body?.[k])) req.body[k] = req.body[k] === 'true'; next(); };

const AUDIENCE = ['students', 'alumni', 'all'];
const JOB_KINDS = ['internship', 'industrial_attachment', 'job', 'graduate_programme', 'volunteering'];
const EVENT_KINDS = ['career_fair', 'cv_workshop', 'employer_talk', 'entrepreneurship', 'alumni_event', 'other'];
const OUTCOMES = ['employed', 'self_employed', 'further_study', 'employed_and_studying', 'looking_for_work', 'not_looking'];
const employer = (isNew) => check(isNew ? text('name', 200) : text('name', 200).optional(), ...['industry', 'address', 'contactName', 'contactPhone', 'notes'].map((f) => optText(f)), web('website'), optMail('contactEmail'),
  bool('isPartner').optional(), optDate('agreementEndsOn'), oneOf('status', ['prospect', 'approved', 'suspended']).optional());
const jobFields = [oneOf('kind', JOB_KINDS), text('title', 200), text('description', 20_000), date('closesOn')];
const jobOptions = [optText('requirements', 10_000), optText('location', 200), optText('terms', 2000), int('positions', 1, 10_000).optional({ values: 'null' }), oneOf('audience', AUDIENCE).optional(), optList('programmeIds', 100), uuid('programmeIds.*'), web('applyUrl')];
const eventFields = [oneOf('kind', EVENT_KINDS), text('title', 200), text('description', 20_000), dateTime('startsAt'), dateTime('endsAt')];
const eventOptions = [optText('place', 300), web('meetingLink'), optUuid('campusId'), optUuid('employerId'), oneOf('audience', AUDIENCE).optional(), int('capacity', 1, 100_000).optional({ values: 'null' })];
const placementFields = [text('role', 200), text('learningObjectives', 10_000), text('supervisorName', 200), date('startsOn'), date('endsOn')];
const placementOptions = [optText('supervisorTitle', 200), optMail('supervisorEmail'), optText('supervisorPhone', 50), optUuid('collegeSupervisorId'), number('hoursExpected', 1, 10_000).optional({ values: 'null' }), optUuid('requirementId')];
const evaluation = [body('ratings').isObject().withMessage('ratings is required'), optText('comments', 5000), bool('wouldHostAgain').optional()];
const outcome = check(uuid('enrolmentId'), oneOf('outcome', OUTCOMES), optText('employerName', 200), optText('jobTitle', 200), bool('relatedToStudy').optional({ values: 'null' }), int('monthsToFirstJob', 0, 600).optional({ values: 'null' }), body('answers').optional().isObject().withMessage('answers must be an object'));

export const careersRouter = Router();
const r = careersRouter;
const read = need('careers.read');
const manage = global('careers.manage');
const id = ids('id');
r.use(auth);

// ---- Students and alumni ----
r.get('/my/applications', h((q) => emp.myApplications(q.user)));
r.get('/my/placements', h((q) => place.myPlacements(q.user)));
r.get('/my/support', h((q) => emp.mySupport(q.user)));
r.post('/my/support', upload.single('file'), check(oneOf('kind', ['cv_review', 'career_advice', 'interview_practice', 'entrepreneurship']), text('details', 10_000)), made((q) => emp.askForSupport(q.user, q.body, q.file)));
r.get('/my/alumni-profile', h((q) => alumni.myProfile(q.user)));
r.put('/my/alumni-profile', check(...['headline', 'employerName', 'jobTitle', 'industry', 'location'].map((f) => optText(f, 200)), web('linkedinUrl'), optText('bio', 5000), optText('mentorTopics', 2000), ...maybe(bool('inDirectory'), bool('isMentor'), bool('agreesToContact'))),
  done((q) => alumni.saveProfile(q.user, q.body)));
r.get('/my/mentorships', h((q) => alumni.myMentorships(q.user)));
r.get('/my/surveys', h((q) => alumni.mySurveys(q.user)));
r.post('/my/surveys/:id/answer', id, outcome, done((q) => alumni.answerSurvey(q.user, q.params.id, q.body)));
r.get('/my/gifts', h((q) => alumni.myGifts(q.user)));
r.get('/my/verifications', h((q) => verify.mine(q.user)));
r.post('/my/verifications/:id/consent', id, check(bool('agree')), done((q) => verify.giveConsent(q.user, q.params.id, q.body.agree)));

r.get('/job-board', filters, h((q) => emp.jobBoard(q.user, q.query)));
r.post('/job-board/:id/apply', id, upload.single('file'), check(text('statement', 10_000)), made((q) => emp.apply(q.user, q.params.id, q.body, q.file)));
r.get('/events/open', h((q) => emp.openEvents(q.user)));
r.post('/events/:id/booking', id, done((q) => emp.book(q.user, q.params.id, true)));
r.delete('/events/:id/booking', id, done((q) => emp.book(q.user, q.params.id, false)));
r.get('/directory', filters, h((q) => alumni.directory(q.user, q.query)));
r.post('/directory/:personId/mentorship', ids('personId'), check(text('goal', 2000)), made((q) => alumni.askMentor(q.user, q.params.personId, q.body.goal)));
r.post('/mentorships/:id/answer', id, check(bool('accept'), optText('reply')), done((q) => alumni.answerMentorship(q.user, q.params.id, q.body)));
r.post('/mentorships/:id/end', id, done((q) => alumni.endMentorship(q.user, q.params.id)));

// ---- Employers and opportunities ----
r.get('/employers', read, filters, h((q) => emp.listEmployers(q.query)));
r.post('/employers', manage, upload.single('file'), words('isPartner'), employer(true), made((q) => emp.saveEmployer(q.user, null, q.body, q.file)));
r.get('/employers/:id', read, id, h((q) => emp.getEmployer(q.params.id)));
r.patch('/employers/:id', manage, id, upload.single('file'), words('isPartner'), employer(false), h((q) => emp.saveEmployer(q.user, q.params.id, q.body ?? {}, q.file)));
r.get('/employers/:id/agreement', manage, id, file((q) => emp.agreementFile(q.params.id)));
r.get('/opportunities', read, filters, h((q) => emp.listOpportunities(q.query)));
r.post('/opportunities', manage, check(uuid('employerId'), ...jobFields, ...jobOptions), made((q) => emp.saveOpportunity(q.user, null, q.body)));
r.patch('/opportunities/:id', manage, id, check(optUuid('employerId'), ...maybe(...jobFields), ...jobOptions), h((q) => emp.saveOpportunity(q.user, q.params.id, q.body)));
r.post('/opportunities/:id/status', manage, id, check(oneOf('status', ['published', 'closed'])), done((q) => emp.setOpportunityStatus(q.user, q.params.id, q.body.status)));
r.get('/opportunities/:id/applications', manage, id, filters, h((q) => emp.listApplicants(q.params.id, q.query)));
r.get('/applications/:id', id, h((q) => emp.getApplication(q.user, q.params.id)));
r.get('/applications/:id/cv', id, file((q) => emp.cvFile(q.user, q.params.id)));
r.post('/applications/:id/status', id, check(oneOf('status', ['shortlisted', 'interview', 'offered', 'accepted', 'declined', 'rejected', 'withdrawn']), optDateTime('interviewAt'), optText('interviewPlace', 300), optText('note')), done((q) => emp.moveApplication(q.user, q.params.id, q.body)));

// ---- Events and support, for staff ----
r.get('/events', read, filters, h((q) => emp.listEvents(q.query)));
r.post('/events', manage, check(...eventFields, ...eventOptions), made((q) => emp.saveEvent(q.user, null, q.body)));
r.patch('/events/:id', manage, id, check(...maybe(...eventFields), ...eventOptions), h((q) => emp.saveEvent(q.user, q.params.id, q.body)));
r.post('/events/:id/publish', manage, id, done((q) => emp.publishEvent(q.user, q.params.id)));
r.post('/events/:id/cancel', manage, id, reason, done((q) => emp.cancelEvent(q.user, q.params.id, q.body.reason)));
r.get('/events/:id/attendees', manage, id, h((q) => emp.attendees(q.params.id)));
r.put('/events/:id/attendees', manage, id, check(list('people', 1000), uuid('people.*.personId'), bool('people.*.attended')), done((q) => emp.markAttendance(q.user, q.params.id, q.body.people)));
r.get('/support', manage, filters, h((q) => emp.listSupport(q.query)));
r.get('/support/:id/file', id, file((q) => emp.supportFile(q.user, q.params.id)));
r.post('/support/:id/answer', manage, id, check(text('response', 10_000)), done((q) => emp.answerSupport(q.user, q.params.id, q.body)));

// ---- Placements ----
r.get('/placements', filters, h((q) => place.listPlacements(q.user, q.query)));
r.post('/placements', need('placements.manage'), check(uuid('enrolmentId'), uuid('employerId'), optUuid('opportunityId'), ...placementFields, ...placementOptions), made((q) => place.createPlacement(q.user, q.body)));
r.get('/placements/:id', id, h((q) => place.getPlacement(q.user, q.params.id)));
r.patch('/placements/:id', need('placements.manage'), id, check(...maybe(...placementFields), ...placementOptions), h((q) => place.updatePlacement(q.user, q.params.id, q.body)));
r.post('/placements/:id/status', need('placements.manage'), id, check(oneOf('status', ['active', 'completed', 'ended_early', 'cancelled']), optText('note')), done((q) => place.moveStatus(q.user, q.params.id, q.body)));
r.put('/placements/:id/log', id, upload.single('file'), check(date('logDate'), oneOf('attendance', ['present', 'absent', 'excused']), number('hours', 0, 24).optional(), optText('activities', 5000), optText('learning', 5000),
  body('activities').if(body('attendance').equals('present')).notEmpty().withMessage('Say what you did')), h((q) => place.saveLog(q.user, q.params.id, q.body, q.file)));
r.get('/placements/:id/log/:logId/file', ids('id', 'logId'), file((q) => place.logFile(q.user, q.params.id, q.params.logId)));
r.post('/placements/:id/log/review', id, check(list('logIds', 400), uuid('logIds.*'), bool('approve'), optText('note')), done((q) => place.reviewLogs(q.user, q.params.id, q.body)));
r.post('/placements/:id/evaluations', id, check(oneOf('source', ['employer', 'college']).optional(), optText('givenBy', 200), ...evaluation), done((q) => place.addEvaluation(q.user, q.params.id, q.body)));
r.post('/placements/:id/evaluation-link', id, made((q) => place.sendEvaluationLink(q.user, q.params.id)));
r.post('/placements/:id/letter', need('placements.manage'), id, made((q) => place.issueLetter(q.user, q.params.id)));
r.get('/placements/:id/letter.pdf', id, pdf('placement-letter', (q) => place.letterPdf(q.user, q.params.id)));

// ---- Alumni, for staff ----
r.get('/alumni', read, filters, h((q) => alumni.listAlumni(q.query)));
r.get('/surveys', read, h(() => alumni.listSurveys()));
r.post('/surveys', manage, check(text('title', 200), ...['finishedFrom', 'finishedTo', 'opensOn', 'closesOn'].map(date), optList('questions', 30), body('questions.*.key').matches(/^\w{1,50}$/).withMessage('Each question needs a short key'), text('questions.*.label', 500)),
  made((q) => alumni.createSurvey(q.user, q.body)));
r.post('/surveys/:id/invite', manage, id, h((q) => alumni.inviteToSurvey(q.user, q.params.id)));
r.post('/surveys/:id/answers', manage, id, outcome, done((q) => alumni.answerSurvey(q.user, q.params.id, q.body, { staff: true })));
const gifts = (req, res, next) => (['careers.manage', 'ledger.read'].some((p) => req.user.grants.some((g) => g.permissions.includes(p))) ? next() : res.status(403).json({ message: 'Access denied' }));
r.get('/gifts', gifts, filters, h((q) => alumni.listGifts(q.query)));
r.post('/gifts', manage, check(optUuid('personId'), optText('donorName', 200), body().custom((b) => Boolean(b?.personId || b?.donorName)).withMessage('Give personId or donorName'), text('purpose', 500), number('amount', 0.01, 999_999_999_999),
  oneOf('method', ['cash', 'bank_transfer', 'card', 'mobile_money', 'cheque']), text('reference', 200), optUuid('bankAccountId'), notFuture('receivedOn'), bool('isAnonymous').optional()), made((q) => alumni.recordGift(q.user, q.body)));
r.post('/gifts/:id/verification', global('payments.verify'), id, check(bool('approve')), done((q) => alumni.verifyGift(q.user, q.params.id, q.body.approve)));

// ---- Qualification checks, for staff ----
const answers = need('verifications.manage');
r.get('/verifications', answers, filters, h((q) => verify.listRequests(q.query)));
r.get('/verifications/:id/candidates', answers, id, h((q) => verify.candidates(q.user, q.params.id)));
r.post('/verifications/:id/match', answers, id, check(uuid('enrolmentId')), done((q) => verify.matchGraduate(q.user, q.params.id, q.body)));
r.post('/verifications/:id/decision', answers, id, check(bool('confirm'), optText('note')), done((q) => verify.decide(q.user, q.params.id, q.body)));

// ---- Without an account: /api/v1/public/careers ----
export const publicCareersRouter = Router();
publicCareersRouter.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(process.env.PUBLIC_FORM_LIMIT_MAX || 20) * 3, message: { message: 'Too many requests. Please try again later' } }));
publicCareersRouter.post('/verifications', check(text('organisation', 200), text('contactName', 200), mail('contactEmail'), text('purpose', 1000), text('graduateName', 200), optText('documentSerial', 50), optText('programmeText', 200), int('finishedYear', 1900, 2200).optional({ values: 'null' })),
  made((q) => verify.ask(q.body)));
// The code travels in the body, so it does not end up in web server logs.
publicCareersRouter.post('/verifications/result', check(text('reference', 50), text('accessCode', 100)), h((q) => verify.look(q.body.reference, q.body.accessCode)));
publicCareersRouter.get('/placement-evaluations/:token', h((q) => place.evaluationForm(q.params.token)));
publicCareersRouter.post('/placement-evaluations/:token', check(text('givenBy', 200), ...evaluation), done((q) => place.answerByToken(q.params.token, q.body)));
