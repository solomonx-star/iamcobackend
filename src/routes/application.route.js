import { Router } from 'express';
import { body } from 'express-validator';
import * as c from '../controllers/application.controller.js';
import { registerStudent, linkPerson } from '../controllers/student.controller.js';
import auth, { requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { BULK_ACTIONS } from '../services/applicationBulk.service.js';
import { needAny } from '../utils/routeKit.js';
import { bool, check, dateTime, ids, oneOf, optDate, optDateTime, optText, optUuid, text, uuid } from '../validators/common.js';

const router = Router();
router.use(auth);
const id = ids('id');
const review = need('applications.review');

// Staff lists
router.get('/', need('applications.read'), c.list);
router.get('/stats', need('applications.read'), c.stats);
router.get('/export', need('applications.export'), c.exportCsv);

const when = (...actions) => (v, { req }) => actions.includes(req.body.action);
router.post('/bulk', needAny('applications.review', 'applications.decide'), check(oneOf('action', Object.keys(BULK_ACTIONS)),
  body('applicationIds').isArray({ min: 1, max: 100 }).withMessage('Choose 1 to 100 applications'), body('applicationIds.*').isUUID().withMessage('applicationIds must be valid ids'),
  body('userId').if(when('assign')).isUUID().withMessage('userId must be a valid id'),
  body('message').if(when('request_documents')).isString().trim().notEmpty().isLength({ max: 2000 }).withMessage('Say which documents are needed'),
  // A conditional offer states its own conditions, so it is made one at a time.
  body('decision').if(when('decision')).isIn(['offer', 'reject', 'waitlist', 'defer']).withMessage('decision must be one of: offer, reject, waitlist, defer'),
  optText('note'), optDateTime('acceptBy')), c.bulk);

// Applicant
router.get('/mine', c.mine);
router.post('/', check(uuid('intakeId'), oneOf('deliveryMode', ['in_person', 'online', 'blended', 'practical']),
  body('admissionRoute').optional().isIn(['new', 'transfer', 'readmission'])), c.start);
router.get('/:id', id, c.get);
router.patch('/:id', id, check(body('answers').optional().isObject().withMessage('answers must be an object'), optText('deliveryMode', 20)), c.save);
router.post('/:id/documents', id, upload.single('file'), check(text('type', 100)), c.upload);
router.get('/:id/documents/:documentId', ids('id', 'documentId'), c.download);
router.post('/:id/submit', id, c.submit);
router.post('/:id/withdraw', id, check(text('reason')), c.withdraw);
router.post('/:id/fee-waiver', id, check(text('reason')), c.waiver);
router.post('/:id/offer/response', id, check(bool('accept')), c.respond);
router.get('/:id/offer/letter', id, c.letter);
router.get('/:id/offer/letter.pdf', id, c.letterPdf);

// Admissions staff
router.put('/:id/assignee', review, id, check(uuid('userId')), c.assign);
router.post('/:id/start-review', review, id, c.startReview);
router.post('/:id/documents/:documentId/check', review, ids('id', 'documentId'), check(oneOf('status', ['accepted', 'rejected']), optText('note')), c.checkDocument);
router.post('/:id/request-documents', review, id, check(text('message')), c.requestDocuments);
router.post('/:id/interviews', review, id, check(dateTime('scheduledAt'), text('location', 300), body('kind').optional().isIn(['interview', 'test'])), c.interview);
router.post('/:id/interviews/:interviewId/outcome', review, ids('id', 'interviewId'), check(oneOf('outcome', ['passed', 'failed', 'no_show']), optText('note')), c.interviewOutcome);
router.post('/:id/reviews', review, id, check(oneOf('recommendation', ['offer', 'conditional_offer', 'reject', 'waitlist', 'defer']),
  body('requirementsMet').optional().isObject(), optText('note')), c.review);
router.post('/:id/change-intake', review, id, check(uuid('intakeId'), text('reason')), c.changeIntake);
router.post('/:id/decision', need('applications.decide'), id, check(oneOf('decision', ['offer', 'conditional_offer', 'reject', 'waitlist', 'defer']), optText('note'),
  optDateTime('acceptBy'), body('conditions').if(body('decision').equals('conditional_offer')).isString().trim().notEmpty().withMessage('State the conditions')), c.decide);
router.post('/:id/offer/conditions-met', need('applications.decide'), id, check(text('note')), c.conditionsMet);

// Application fee
router.post('/:id/payments', need('application_fees.record'), id, check(body('amount').isFloat({ gt: 0 }).withMessage('amount must be above zero'),
  oneOf('method', ['cash', 'bank_transfer', 'mobile_money', 'cheque']), text('reference', 100), optText('note')), c.recordPayment);
router.post('/:id/payments/:paymentId/verification', need('application_fees.verify'), ids('id', 'paymentId'), check(bool('approve'), optText('note')), c.verifyPayment);

// Registry
router.post('/:id/register', need('enrolments.register'), id, check(optUuid('cohortId'), optDate('startedOn')), registerStudent);
router.post('/:id/link-person', need('students.update'), id, check(uuid('personId')), linkPerson);

export default router;
