import { Router } from 'express';
import * as t from '../controllers/teaching.controller.js';
import auth from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.post('/create-class', v.classRules, t.createClass);
router.post('/add-student', v.classStudentRules, t.addStudent);
router.post('/remove-student', v.classStudentRules, t.removeStudent);
router.patch('/assign-lecturer', v.classLecturerRules, t.assignClassLecturer);
router.get('/', t.listClasses);
router.get('/admin', t.listClasses);
router.get('/lecturer', t.lecturerClasses);
router.get('/student', t.myClasses);
router.get('/:id', ids('id'), t.getClass);
router.patch('/:id', ids('id'), v.classUpdateRules, t.updateClass);
router.get('/:classId/students', ids('classId'), t.classStudents);

export default router;
