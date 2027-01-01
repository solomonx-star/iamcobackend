import { Router } from 'express';
import { body } from 'express-validator';
import * as c from '../controllers/student.controller.js';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { check, date, ids, list, oneOf, optDate, optList, optText, optUuid, text, uuid } from '../validators/common.js';

const router = Router();
const profile = check(...['firstName', 'lastName'].map((f) => body(f).optional().isString().trim().notEmpty().withMessage(`${f} cannot be empty`)),
  ...['middleName', 'gender', 'nationality', 'nationalId', 'phone', 'address'].map((f) => optText(f, 500)), optDate('dateOfBirth'),
  body('email').optional({ values: 'null' }).isEmail().withMessage('Valid email required'), optList('emergencyContacts', 10), optList('educationHistory', 30),
  body(['emergencyContacts.*.name', 'emergencyContacts.*.phone', 'educationHistory.*.institution']).isString().trim().notEmpty().withMessage('A required detail is missing'));

// Public: the QR code on a student card opens this.
router.get('/verify-card/:token', c.verifyCard);

router.use(auth);

router.get('/me', c.me);
router.patch('/me', profile, c.updateMe);

const imports = global('imports.manage');
router.get('/imports', imports, c.listImports);
router.get('/imports/template', imports, c.importTemplate);
router.post('/imports', imports, check(text('fileName', 255), list('rows', 5000), body('rows').notEmpty(), body('rows.*').isObject()), c.previewImport);
router.get('/imports/:id', imports, ids('id'), c.getImport);
router.post('/imports/:id/commit', imports, ids('id'), check(body('skipErrors').optional().isBoolean({ strict: true })), c.commitImport);
router.post('/imports/:id/rollback', imports, ids('id'), check(text('reason')), c.rollbackImport);

// Services decide whether the caller is the student or staff with access to this enrolment.
router.post('/enrolments/:enrolmentId/change-requests', ids('enrolmentId'), check(oneOf('change', ['status', 'transfer']), text('reason'),
  body('status').if(body('change').equals('status')).isString().notEmpty(), body('intakeId').if(body('change').equals('transfer')).isUUID(),
  optUuid('cohortId'), optDate('effectiveOn')), c.requestChange);
router.get('/enrolments/:enrolmentId/offerings/:termId', ids('enrolmentId', 'termId'), c.offerings);
router.post('/enrolments/:enrolmentId/courses', ids('enrolmentId'), check(uuid('offeringId'), optText('overrideReason')), c.registerCourse);
router.post('/enrolments/:enrolmentId/courses/:registrationId/drop', ids('enrolmentId', 'registrationId'), c.dropCourse);
router.post('/enrolments/:enrolmentId/id-card', need('id_cards.issue'), ids('enrolmentId'), check(date('validUntil')), c.issueCard);

router.get('/', need('students.read'), c.list);
router.get('/:id', need('students.read'), ids('id'), c.get);
router.patch('/:id', need('students.update'), ids('id'), profile, c.update);
router.put('/:id/photo', need('students.update'), ids('id'), upload.single('file'), c.setPhoto);
router.get('/:id/photo', ids('id'), c.getPhoto);

export default router;
