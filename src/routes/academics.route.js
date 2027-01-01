// Grading policies, gradebooks, exams, boards, cases and academic documents. Everything sits under /api/v1/academics.
// Services check each record's campus, department, programme and cohort; the checks here only turn away callers early.
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { body, param, query } from 'express-validator';
import * as c from '../controllers/academics.controller.js';
import auth, { requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import examPaperRoutes from './examPaper.route.js';
import { bool, check, date, dateTime, ids, list, oneOf, optDate, optDateTime, optList, optText, optUuid, text, uuid } from '../validators/common.js';

const router = Router();
const number = (f, { min = 0, max = 1000 } = {}) => body(f).isFloat({ min, max }).withMessage(`${f} must be a number from ${min} to ${max}`).toFloat();
const optNumber = (f, range) => number(f, range).optional({ values: 'null' });
const optInt = (f, min, max) => body(f).optional({ values: 'null' }).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
const queryIds = (...names) => check(...names.map((n) => query(n).optional().isUUID().withMessage(`Invalid ${n}`)));
const filled = (f) => body(f).notEmpty().withMessage(`${f} cannot be empty`);
const reason = check(text('reason'));

// Public: the QR code on a transcript or certificate opens this.
router.get('/verify/:token', rateLimit({ windowMs: 60_000, limit: 60 }), check(param('token').isLength({ min: 10, max: 64 }).withMessage('Invalid token')), c.verify);

router.use(auth);
router.use(examPaperRoutes);

// ---- Grading policies ----
const policyFields = [optInt('decimals', 0, 2), body('rounding').optional().isIn(['half_up', 'down']).withMessage('rounding must be half_up or down')];
router.get('/policies', queryIds('programmeId'), c.listPolicies);
router.post('/policies', need('grading_policy.manage'), check(text('name', 200), optUuid('programmeId'), list('bands', 30), number('passMark', { max: 100 }), body('rules').isObject().withMessage('rules is required'), ...policyFields), c.createPolicy);
router.patch('/policies/:id', need('grading_policy.manage'), ids('id'), check(optText('name', 200), optList('bands', 30), optNumber('passMark', { max: 100 }), body('rules').optional().isObject(), ...policyFields), c.updatePolicy);
router.post('/policies/:id/submit', need('grading_policy.manage'), ids('id'), reason, c.submitPolicy);

// ---- Gradebooks ----
const KINDS = ['quiz', 'assignment', 'practical', 'project', 'midterm', 'final_exam', 'presentation', 'attendance', 'other'];
const component = [optUuid('components.*.id'), text('components.*.title', 200), oneOf('components.*.kind', KINDS), number('components.*.weight', { min: 0.01, max: 100 }), optNumber('components.*.maxMarks', { min: 0.01 }),
  optNumber('components.*.minPercent', { max: 100 }), optInt('components.*.bestOf', 1, 100), optList('components.*.sources', 100), body('components.*.sources.*.type').isString().withMessage('A source needs a type'), uuid('components.*.sources.*.id')];
const score = (f) => [oneOf(`${f}.*.state`, ['marked', 'absent', 'excused']).optional(), optNumber(`${f}.*.score`), optText(`${f}.*.note`, 500), uuid(`${f}.*.componentId`)];
// Multipart forms carry text only, so a list arrives as JSON.
const parseMarks = (req, res, next) => {
  if (typeof req.body?.marks === 'string') { try { req.body.marks = JSON.parse(req.body.marks); } catch { /* the rule below reports it */ } }
  next();
};
router.get('/gradebooks', queryIds('classId', 'subjectId', 'termId'), c.listGradebooks);
router.post('/gradebooks', check(uuid('subjectId'), optUuid('termId'), optUuid('copyFromId'), optList('components', 50), ...component), c.createGradebook);
router.post('/gradebooks/release', need('results.publish'), check(list('gradebookIds', 200), filled('gradebookIds'), uuid('gradebookIds.*')), c.releaseGradebooks);
router.get('/gradebooks/:id', ids('id'), c.getGradebook);
router.put('/gradebooks/:id/plan', ids('id'), check(list('components', 50), ...component), c.savePlan);
router.put('/gradebooks/:id/marker', need('assessments.manage'), ids('id'), check(uuid('markerId')), c.setMarker);
router.put('/gradebooks/:id/marks', ids('id'), check(list('marks', 5000), filled('marks'), uuid('marks.*.studentId'), ...score('marks')), c.enterMarks);
router.post('/gradebooks/:id/sync', ids('id'), c.syncMarks);
router.post('/gradebooks/:id/submit', ids('id'), check(optText('note')), c.submitGradebook);
router.post('/gradebooks/:id/moderation', need('results.moderate'), ids('id'), check(bool('accept'), text('note')), c.moderateGradebook);
router.post('/gradebooks/:id/approval', need('results.approve'), ids('id'), check(bool('approve'), optText('note')), c.approveGradebook);
router.post('/gradebooks/:id/change-requests', ids('id'), upload.single('file'), parseMarks, check(uuid('studentId'), text('reason'), optText('evidence'), list('marks', 50), filled('marks'), ...score('marks')), c.requestMarkChange);
router.get('/change-requests/:approvalId/evidence', ids('approvalId'), c.changeEvidence);
router.post('/gradebooks/:id/resits', need('assessments.manage'), ids('id'), check(optList('studentIds', 1000), uuid('studentIds.*'), optList('components', 50), ...component), c.createResit);
router.post('/results/:id/withhold', need('results.withhold'), ids('id'), reason, c.withholdResult);
router.post('/results/:id/restore', need('results.withhold'), ids('id'), reason, c.restoreResult);

// ---- Exams ----
const staff = (req, res, next) => (req.user.grants.length ? next() : res.status(403).json({ message: 'Access denied' }));
router.get('/exam-periods', staff, c.listPeriods);
router.post('/exam-periods', need('exams.manage'), check(text('name', 200), optUuid('termId'), optUuid('campusId')), c.createPeriod);
router.get('/exam-periods/:id', staff, ids('id'), c.getPeriod);
router.post('/exam-periods/:id/publish', need('exams.manage'), ids('id'), c.publishPeriod);
router.post('/exam-periods/:id/exams', need('exams.manage'), ids('id'), check(uuid('gradebookId'), optUuid('componentId'), optText('title', 200), dateTime('startsAt'), dateTime('endsAt'), optText('instructions', 5000)), c.createExam);
router.get('/exams/mine', c.myExams);
router.get('/exams/invigilating', c.myInvigilation);
router.get('/exams/:id', ids('id'), c.getExam);
router.patch('/exams/:id', need('exams.manage'), ids('id'), check(optUuid('componentId'), optText('title', 200), optDateTime('startsAt'), optDateTime('endsAt'), optText('instructions', 5000)), c.updateExam);
router.post('/exams/:id/cancel', need('exams.manage'), ids('id'), reason, c.cancelExam);
router.put('/exams/:id/sittings', need('exams.manage'), ids('id'), check(list('sittings', 50), uuid('sittings.*.roomId'), optInt('sittings.*.capacity', 1, 5000), optList('sittings.*.invigilators', 30), uuid('sittings.*.invigilators.*.userId'),
  bool('sittings.*.invigilators.*.lead').optional()), c.setSittings);
router.post('/exams/:id/candidates/refresh', need('exams.manage'), ids('id'), c.refreshCandidates);
router.patch('/exams/:id/candidates/:studentId', need('exams.manage'), ids('id', 'studentId'), check(optText('arrangements'), body('extraMinutes').optional().isInt({ min: 0, max: 240 }).withMessage('extraMinutes must be from 0 to 240').toInt(),
  bool('eligible').optional(), optText('eligibilityNote', 500), body('sittingId').optional().isUUID().withMessage('Invalid sittingId'), body('seat').if(body('sittingId').exists()).isInt({ min: 1 }).withMessage('Give a seat number').toInt()), c.updateCandidate);
router.post('/exams/:id/seating', need('exams.manage'), ids('id'), c.assignSeats);
router.post('/exams/:id/attendance', ids('id'), check(list('records', 2000), filled('records'), uuid('records.*.studentId'), oneOf('records.*.attendance', ['present', 'late', 'absent'])), c.examAttendance);
router.get('/exams/:id/incidents', ids('id'), c.listIncidents);
router.post('/exams/:id/incidents', ids('id'), check(oneOf('kind', ['misconduct', 'illness', 'disruption', 'late_arrival', 'paper_error', 'other']), text('description', 5000), optUuid('studentId'), optDateTime('occurredAt')), c.reportIncident);

// ---- Boards and progression ----
const DECISIONS = ['proceed', 'proceed_with_carry', 'probation', 'resit', 'repeat', 'pending', 'withdraw', 'complete'];
const members = [optList('members', 50), text('members.*.name', 200), optText('members.*.role', 200)];
router.get('/boards', need('boards.read'), queryIds('programmeId', 'termId'), c.listBoards);
router.post('/boards', need('boards.manage'), check(text('title', 200), uuid('programmeId'), optUuid('campusId'), optUuid('cohortId'), optUuid('termId'), optDate('heldOn'), bool('endsStage').optional(), ...members), c.createBoard);
router.get('/boards/:id', ids('id'), c.getBoard);
router.patch('/boards/:id', need('boards.manage'), ids('id'), check(body('title').optional().isString().trim().notEmpty().withMessage('title cannot be empty'), date('heldOn').optional(), optText('minutes', 50000), ...members), c.updateBoard);
router.post('/boards/:id/refresh', need('boards.manage'), ids('id'), c.refreshBoard);
router.put('/boards/:id/decisions/:enrolmentId', need('boards.manage'), ids('id', 'enrolmentId'), check(oneOf('decision', DECISIONS), optText('reason')), c.decide);
router.post('/boards/:id/confirm', need('boards.confirm'), ids('id'), c.confirmBoard);
router.get('/progress/mine', c.myProgress);
router.get('/progress/:studentId', staff, ids('studentId'), c.studentProgress);

// ---- Appeals, misconduct, special consideration ----
const OUTCOMES = ['upheld', 'partly_upheld', 'rejected', 'proven', 'not_proven', 'granted', 'refused'];
router.get('/cases', staff, c.listCases);
router.post('/cases', upload.single('file'), check(oneOf('kind', ['appeal', 'misconduct', 'special_consideration']), text('grounds', 10000), ...['resultId', 'gradebookId', 'studentId', 'incidentId'].map(optUuid),
  body('gradebookId').if(body('kind').equals('special_consideration')).isUUID().withMessage('gradebookId is required'), body('resultId').if(body('kind').equals('appeal')).isUUID().withMessage('resultId is required'),
  body('studentId').if((v, { req }) => req.body.kind === 'misconduct' && !req.body.incidentId).isUUID().withMessage('studentId or incidentId is required')), c.openCase);
router.get('/cases/mine', c.myCases);
router.get('/cases/:id', ids('id'), c.getCase);
router.put('/cases/:id/assignee', need('academic_cases.manage'), ids('id'), check(uuid('userId')), c.assignCase);
router.post('/cases/:id/notes', ids('id'), upload.single('file'), check(text('body', 10000)), c.addNote);
router.get('/cases/:id/notes/:eventId/file', ids('id', 'eventId'), c.caseFile);
router.post('/cases/:id/withdraw', ids('id'), c.withdrawCase);
router.post('/cases/:id/decision', need('academic_cases.decide'), ids('id'), check(oneOf('outcome', OUTCOMES), text('decisionNote', 10000), optText('remedy')), c.decideCase);

// ---- Transcripts and certificates ----
router.get('/documents', need('academic_documents.read'), queryIds('enrolmentId'), c.listDocuments);
router.get('/documents/mine', c.myDocuments);
router.post('/documents/transcripts', need('academic_documents.issue'), check(uuid('enrolmentId'), optUuid('replacesId'), optText('reason')), c.issueTranscript);
router.post('/documents/certificates', need('academic_documents.issue'), check(uuid('enrolmentId'), optUuid('replacesId'), text('reason')), c.requestCertificate);
router.get('/documents/:id', ids('id'), c.getDocument);
router.get('/documents/:id/pdf', ids('id'), c.documentFile);
router.post('/documents/:id/revoke', need('academic_documents.issue'), ids('id'), reason, c.revokeDocument);

export default router;
