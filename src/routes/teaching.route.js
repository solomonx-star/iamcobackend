import { Router } from 'express';
import auth, { requirePermission as need } from '../middlewares/auth.js';
import { closeAlert, listAlerts } from '../services/attendance.service.js';
import * as p from '../services/practical.service.js';
import * as t from '../services/teachingStaff.service.js';
import { handle } from '../utils/handle.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/teaching.validator.js';

const router = Router();
const created = { status: 201, notifies: true };
const staff = (req, res, next) => (req.user.grants.length ? next() : res.status(403).json({ message: 'Access denied' }));
router.use(auth);

router.get('/home', handle((u) => t.lecturerHome(u)));
router.get('/workload', need('teaching.read'), v.periodQuery, handle((u, r) => t.workload(u, r.query)));
router.get('/workload/me', v.periodQuery, handle((u, r) => t.workload(u, { ...r.query, lecturerId: u.id })));
router.get('/coverage', v.periodQuery, handle((u, r) => t.coverage(u, r.query)));

router.get('/offerings', staff, v.periodQuery, handle((u, r) => t.listOfferings(u, r.query)));
router.patch('/offerings/:id', ids('id'), v.offeringUpdate, handle((u, r) => t.updateOffering(u, r.params.id, r.body)));
router.put('/subjects/:id/offering', ids('id'), v.offeringLink, handle((u, r) => t.linkOffering(u, r.params.id, r.body.offeringId)));
router.get('/subjects/:id/allocations', ids('id'), handle((u, r) => t.allocations(u, r.params.id, r.query)));
router.post('/subjects/:id/allocations', ids('id'), v.allocation, handle((u, r) => t.allocate(u, r.params.id, r.body), created));
router.delete('/allocations/:id', ids('id'), handle((u, r) => t.endAllocation(u, r.params.id)));

router.get('/lecturers/:id/availability', ids('id'), handle((u, r) => t.getAvailability(u, r.params.id)));
router.put('/lecturers/:id/availability', ids('id'), v.availability, handle((u, r) => t.saveAvailability(u, r.params.id, r.body)));
router.post('/lecturers/:id/absences', ids('id'), v.absence, handle((u, r) => t.addAbsence(u, r.params.id, r.body), { status: 201 }));
router.delete('/lecturers/:id/absences/:absenceId', ids('id', 'absenceId'), handle((u, r) => t.removeAbsence(u, r.params.id, r.params.absenceId)));

router.get('/subjects/:id/lessons', ids('id'), handle((u, r) => t.listLessons(u, r.params.id)));
router.post('/subjects/:id/lessons', ids('id'), v.lesson, handle((u, r) => t.saveLesson(u, { subjectId: r.params.id }, r.body), { status: 201 }));
router.patch('/lessons/:id', ids('id'), v.lessonUpdate, handle((u, r) => t.saveLesson(u, { id: r.params.id }, r.body)));
router.delete('/lessons/:id', ids('id'), handle((u, r) => t.removeLesson(u, r.params.id)));

router.get('/subjects/:id/attendance-alerts', ids('id'), handle((u, r) => listAlerts(u, r.params.id, r.query)));
router.post('/attendance-alerts/:id/close', ids('id'), v.note, handle((u, r) => closeAlert(u, r.params.id, r.body.note)));

router.get('/subjects/:id/evaluations', ids('id'), handle((u, r) => t.listEvaluations(u, r.params.id)));
router.post('/subjects/:id/evaluations', ids('id'), v.evaluation, handle((u, r) => t.createEvaluation(u, r.params.id, r.body), created));
router.post('/evaluations/:id/answers', ids('id'), v.evaluationAnswer, handle((u, r) => t.answerEvaluation(u, r.params.id, r.body.answers), { status: 201 }));
router.get('/evaluations/:id/results', ids('id'), handle((u, r) => t.evaluationResults(u, r.params.id)));
router.get('/observations', v.periodQuery, handle((u, r) => t.listObservations(u, r.query)));
router.post('/subjects/:id/observations', ids('id'), v.observation, handle((u, r) => t.addObservation(u, r.params.id, r.body), created));
router.put('/observations/:id/response', ids('id'), v.response, handle((u, r) => t.respondToObservation(u, r.params.id, r.body.response)));

router.get('/curricula/:id/requirements', staff, ids('id'), handle((u, r) => p.listRequirements(r.params.id)));
router.put('/curricula/:id/requirements', ids('id'), v.requirements, handle((u, r) => p.setRequirements(u, r.params.id, r.body.requirements)));
router.get('/enrolments/:id/practical', ids('id'), handle((u, r) => p.practicalProgress(u, r.params.id)));
router.post('/enrolments/:id/practical', ids('id'), v.practical, handle((u, r) => p.recordPractical(u, r.params.id, r.body), { status: 201 }));
router.post('/practical/:id/void', ids('id'), v.reason, handle((u, r) => p.voidPractical(u, r.params.id, r.body.reason)));

export default router;
