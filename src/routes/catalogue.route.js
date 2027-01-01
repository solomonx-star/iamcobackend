import { Router } from 'express';
import { body } from 'express-validator';
import * as c from '../controllers/catalogue.controller.js';
import auth, { requirePermission as need } from '../middlewares/auth.js';
import { check, date, dateTime, ids, list, oneOf, optDate, optList, optText, optUuid, text, uuid } from '../validators/common.js';

const router = Router();
const MODES = ['in_person', 'online', 'blended', 'practical'];
const staff = (req, res, next) => (req.user.grants.length ? next() : res.status(403).json({ message: 'Access denied' }));
const num = (f) => body(f).optional({ values: 'null' }).isFloat({ min: 0 }).withMessage(`${f} must be a number, zero or more`);
const count = (f) => body(f).optional({ values: 'null' }).isInt({ min: 1 }).withMessage(`${f} must be a whole number above zero`);

router.get('/open-intakes', c.openIntakes);

const simple = (path, type, table, order, permission, rules) => {
  router.get(path, auth, staff, c.list(table, order));
  router.post(path, auth, need(permission), check(...rules), c.create(type));
  router.patch(`${path}/:id`, auth, need(permission), ids('id'), c.update(type));
};
simple('/campuses', 'campus', 'campuses', 'name', 'config.manage', [text('code', 20), text('name', 200)]);
simple('/departments', 'department', 'departments', 'name', 'config.manage', [text('code', 20), text('name', 200)]);
simple('/programmes', 'programme', 'programmes', 'name', 'catalogue.manage', [text('code', 30), text('name', 200), optUuid('departmentId'),
  oneOf('awardLevel', ['degree', 'diploma', 'certificate', 'professional', 'short_course', 'workshop'])]);
simple('/courses', 'course', 'courses', 'code', 'catalogue.manage', [text('code', 30), text('title', 200), num('credits'), num('contactHours')]);
simple('/academic-years', 'academic_year', 'academic_years', 'starts_on', 'calendar.manage', [text('name', 50), date('startsOn'), date('endsOn')]);

router.get('/programmes/:id/curricula', auth, staff, ids('id'), c.listCurricula);
router.post('/programmes/:id/curricula', auth, need('catalogue.manage'), ids('id'), check(optDate('effectiveFrom'), optList('courses'),
  body('courses.*.courseId').isUUID().withMessage('Each course needs a valid courseId')), c.createCurriculum);
router.get('/curricula/:id', auth, staff, ids('id'), c.getCurriculum);
router.patch('/curricula/:id', auth, need('catalogue.manage'), ids('id'), check(optDate('effectiveFrom'), optList('courses'),
  body('courses.*.courseId').isUUID().withMessage('Each course needs a valid courseId')), c.updateCurriculum);
router.post('/curricula/:id/submit', auth, need('catalogue.manage'), ids('id'), check(text('reason')), c.submitCurriculum);
router.post('/curricula/:id/retire', auth, need('catalogue.manage'), ids('id'), check(text('reason')), c.retireCurriculum);
router.post('/programmes/:id/activation-requests', auth, need('catalogue.manage'), ids('id'), check(text('reason')), c.requestActivation);

router.get('/terms', auth, c.listTerms);
router.post('/terms', auth, need('calendar.manage'), check(uuid('academicYearId'), text('name', 50), date('startsOn'), date('endsOn'),
  dateTime('registrationOpensAt'), dateTime('registrationClosesAt'), dateTime('addDropClosesAt')), c.create('academic_term'));
router.patch('/terms/:id', auth, need('calendar.manage'), ids('id'), c.update('academic_term'));

router.get('/intakes', auth, staff, c.listIntakes);
router.post('/intakes', auth, need('intakes.manage'), check(text('code', 40), text('name', 200), uuid('programmeId'), uuid('campusId'), uuid('curriculumVersionId'),
  optUuid('academicYearId'), list('deliveryModes', 4), body('deliveryModes.*').isIn(MODES).withMessage('Unknown delivery mode'),
  dateTime('applicationsOpenAt'), dateTime('applicationsCloseAt'), date('startsOn'), count('capacity'), num('applicationFee')), c.createIntake);
router.patch('/intakes/:id', auth, need('intakes.manage'), ids('id'), check(count('capacity'), num('applicationFee')), c.updateIntake);
router.get('/intakes/:id/cohorts', auth, staff, ids('id'), c.listCohorts);
router.post('/intakes/:id/cohorts', auth, need('intakes.manage'), ids('id'), check(text('code', 40), text('name', 200), count('capacity')), c.createCohort);

router.get('/application-forms', auth, staff, c.listForms);
router.post('/application-forms', auth, need('intakes.manage'), check(text('name', 200), optUuid('intakeId'), optUuid('programmeId'),
  optList('fields', 200), optList('documents', 50), optList('requirements', 50)), c.saveForm);

router.post('/course-offerings', auth, need('offerings.manage'), check(uuid('courseId'), uuid('termId'), uuid('campusId'), optUuid('cohortId'), count('capacity'),
  optText('section', 10), body('deliveryMode').optional().isIn(MODES),
  body('studyPattern').optional({ values: 'null' }).isIn(['morning', 'afternoon', 'evening', 'weekend', 'intensive', 'mixed']).withMessage('Unknown study pattern'), optList('meetings', 20), body('meetings.*.weekday').isInt({ min: 1, max: 7 }),
  body(['meetings.*.startsAt', 'meetings.*.endsAt']).matches(/^([01]\d|2[0-3]):[0-5]\d$/).withMessage('Times must be HH:MM')), c.createOffering);

export default router;
