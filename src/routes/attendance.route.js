import { Router } from 'express';
import * as people from '../controllers/people.controller.js';
import * as t from '../controllers/teaching.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.post('/mark-attendance', v.attendanceRules, t.markAttendance);
router.patch('/registers/:registerId', ids('registerId'), v.correctionRules, t.correctAttendance);
router.get('/get-attendance', t.myAttendance);
router.get('/summary/me', t.myAttendanceSummary);
router.get('/get-student-attendance/:studentId', ids('studentId'), t.studentAttendance);
router.get('/subject', v.classQuery, t.registers);
router.get('/eligibility/:id', ids('id'), t.eligibility); // a class or a subject
router.get('/analytics/subject/:subjectId', ids('subjectId'), t.attendanceAnalytics);
router.get('/analytics/class/:classId', ids('classId'), t.attendanceAnalytics);
router.get('/summary/subject/:subjectId', ids('subjectId'), t.attendanceAnalytics);
router.get('/report/class', v.reportQuery, t.classReport);

router.post('/employee/mark-employee-attendance', global('staff.manage'), v.staffAttendanceRules, people.markStaffAttendance);
router.get('/employee/get-employee-attendance', v.staffAttendanceQuery, people.staffAttendance);
router.get('/employee/summary/:lecturerId', ids('lecturerId'), people.staffAttendanceSummary);

export default router;
