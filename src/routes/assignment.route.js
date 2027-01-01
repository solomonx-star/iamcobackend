import { Router } from 'express';
import * as t from '../controllers/teaching.controller.js';
import auth from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.post('/create-assignment', v.assignmentRules, t.createAssignment);
router.get('/me', t.myAssignments);
router.get('/subject/:subjectId', ids('subjectId'), t.subjectAssignments);
router.get('/class/:classId', ids('classId'), t.classAssignments);
router.get('/:id', ids('id'), t.getAssignment);

export default router;
