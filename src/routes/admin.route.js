// The template's /admin paths, kept so the front end's admin screens keep working.
import { Router } from 'express';
import * as fees from '../controllers/fee.controller.js';
import { getInstitution, updateInstitution } from '../controllers/governance.controller.js';
import * as people from '../controllers/people.controller.js';
import * as r from '../controllers/result.controller.js';
import * as t from '../controllers/teaching.controller.js';
import { requestAccess, sendReset } from '../controllers/user.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { accessRequestRules } from '../validators/auth.validator.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.post('/admin-request', accessRequestRules, requestAccess);
router.use(auth);

router.get('/my-institute', getInstitution);
router.post('/create-institute', global('config.manage'), updateInstitution);
router.put('/my-institute/update', global('config.manage'), updateInstitution);
// Sends the person a code. Nobody else ever sets or sees their password.
router.patch('/reset-password/:id', global('users.manage'), ids('id'), sendReset);

router.post('/create-student', global('students.update'), v.studentRules, people.createStudent);
router.get('/students', global('students.read'), people.listStudents);
router.get('/students/:studentId', global('students.read'), ids('studentId'), people.getStudent);
router.get('/students/:studentId/classes', global('students.read'), ids('studentId'), t.studentClasses);
router.post('/create-lecturer', global('staff.manage'), v.lecturerRules, people.createLecturer);
router.get('/lecturers', global('classes.read'), people.listLecturers);
router.get('/lecturers/:lecturerId', global('staff.manage'), ids('lecturerId'), people.getLecturer);
router.patch('/lecturers/:lecturerId', global('staff.manage'), ids('lecturerId'), v.lecturerUpdateRules, people.updateLecturer);
router.get('/lecturers/:lecturerId/classes', global('classes.read'), ids('lecturerId'), t.lecturerClasses);

// The teaching services check access to each class.
router.get('/classes', t.listClasses);
router.get('/class/class-with-subjects', t.classesWithSubjects);
router.get('/classes/:id', ids('id'), t.getClass);
router.get('/classes/:classId/students', ids('classId'), t.classStudents);
router.get('/assignments', t.allAssignments);

router.post('/result/assign-marks', v.marksRules, r.assignMarks);
router.get('/results/class/:classId', ids('classId'), v.classQuery, r.results);
router.get('/results/subject/:subjectId', ids('subjectId'), v.classQuery, r.results);
router.get('/results/publish-status', v.publishQuery, r.publishStatus);
router.patch('/results/publish', v.publishRules, r.publishResults);
router.post('/results/:id/change-requests', ids('id'), v.resultChangeRules, r.requestResultChange);

router.get('/fees', global('fees.read'), fees.listFeeItems);
router.post('/fees/create', global('fees.manage'), v.feeItemRules, fees.createFeeItems);
router.post('/fees/assign', global('fees.manage'), v.billStudentRules, fees.assignToStudent);
router.post('/fees/assign/class', global('fees.manage'), v.billClassRules, fees.assignToClass);
router.get('/fees/students', global('fees.read'), fees.allInvoices);
router.get('/fees/student/:studentId', global('fees.read'), ids('studentId'), fees.studentInvoices);
router.get('/fees/student/:studentId/payments', global('fees.read'), ids('studentId'), fees.studentPayments);
router.post('/fees/student/:studentId/payment', global('fees.record_payment'), ids('studentId'), v.paymentRules, fees.recordPayment);
router.get('/fees/payment/:paymentId/receipt', global('fees.read'), ids('paymentId'), fees.receipt);
router.post('/fees/payment/:paymentId/reversal', global('fees.record_payment'), ids('paymentId'), v.reasonRules, fees.requestReversal);

export default router;
