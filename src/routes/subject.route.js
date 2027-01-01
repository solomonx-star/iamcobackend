import { Router } from 'express';
import * as t from '../controllers/teaching.controller.js';
import auth from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.post('/create-subject', v.subjectRules, t.createSubject);
router.patch('/assign-lecturer', v.subjectLecturerRules, t.assignSubjectLecturer);
router.get('/', t.listSubjects);
router.get('/lecturer', t.lecturerSubjects);
router.get('/student', t.studentSubjects);
router.get('/:id', ids('id'), t.getSubject);

export default router;
