import { Router } from 'express';
import * as t from '../controllers/teaching.controller.js';
import auth from '../middlewares/auth.js';
import { listChecks, requestCheck } from '../services/similarity.service.js';
import { h, waits } from '../utils/reply.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.post('/submit-assignment', v.submissionRules, t.submitAssignment);
router.get('/me', t.mySubmissions);
router.get('/assignment/:assignmentId', ids('assignmentId'), t.submissionsFor);
router.patch('/:submissionId/grade', ids('submissionId'), v.gradeRules, t.gradeSubmission);
router.patch('/:submissionId/resubmit', ids('submissionId'), v.resubmitRules, t.resubmit);
router.get('/:submissionId/similarity-checks', ids('submissionId'), h((r) => listChecks(r.user, r.params.submissionId)));
router.post('/:submissionId/similarity-checks', ids('submissionId'), waits((r) => requestCheck(r.user, r.params.submissionId)));

export default router;
