// Online exams, under /api/v1/academics. Students start, save and hand in through /api/v1/learning.
import { Router } from 'express';
import { body, query } from 'express-validator';
import db from '../config/db.js';
import { sendFile } from '../services/file.service.js';
import * as p from '../services/examPaper.service.js';
import { handle } from '../utils/handle.js';
import { bool, check, ids, list, oneOf, optDateTime, optText, text, uuid } from '../validators/common.js';
import * as v from '../validators/teaching.validator.js';

const router = Router();
const id = ids('id');
const created = { status: 201 };
const tells = { notifies: true };
const int = (f, min, max) => body(f).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
const settings = check(optText('instructions', 10_000), int('timeLimitMinutes', 1, 1440).optional({ values: 'null' }), int('questionsPerAttempt', 1, 500).optional({ values: 'null' }),
  ...['shuffleQuestions', 'shuffleOptions', 'needsOriginality', 'attendanceRequired'].map((f) => bool(f).optional()));
const people = (f) => [list(f, 50), uuid(`${f}.*`)];

router.get('/exam-banks', check(query('subjectId').optional().isUUID().withMessage('Invalid subjectId')), handle((u, r) => p.listExamBanks(u, r.query)));
router.post('/exam-banks', check(uuid('subjectId'), text('title', 200), ...people('setterIds')), handle((u, r) => p.createExamBank(u, r.body), { ...created, ...tells }));
router.put('/exam-banks/:id/setters', id, check(...people('userIds')), handle((u, r) => p.setSetters(u, r.params.id, r.body.userIds), tells));
router.get('/exam-banks/:id/questions', id, handle((u, r) => p.listExamQuestions(u, r.params.id, r.query)));
router.post('/exam-banks/:id/questions', id, v.questions, handle((u, r) => p.addExamQuestions(u, r.params.id, r.body.questions), created));
router.post('/exam-banks/:id/open-to-class', id, handle((u, r) => p.openToClass(u, r.params.id)));
router.patch('/exam-questions/:id', id, v.questionUpdate, handle((u, r) => p.updateExamQuestion(u, r.params.id, r.body)));
router.get('/exam-questions/:id/history', id, handle((u, r) => p.examQuestionHistory(u, r.params.id)));
router.delete('/exam-questions/:id', id, handle((u, r) => p.retireExamQuestion(u, r.params.id)));

router.post('/exams/:id/paper', id, settings, handle((u, r) => p.createPaper(u, r.params.id, r.body), created));
router.get('/exam-papers/:id', id, handle((u, r) => p.getPaper(u, r.params.id)));
router.patch('/exam-papers/:id', id, settings, handle((u, r) => p.updatePaper(u, r.params.id, r.body)));
router.put('/exam-papers/:id/questions', id, v.quizQuestions, handle((u, r) => p.setPaperQuestions(u, r.params.id, r.body.questions)));
router.post('/exam-papers/:id/submit', id, handle((u, r) => p.submitPaper(u, r.params.id)));
router.post('/exam-papers/:id/moderation', id, check(bool('accept'), text('note')), handle((u, r) => p.moderatePaper(u, r.params.id, r.body), tells));
router.post('/exam-papers/:id/withdraw', id, check(text('reason')), handle((u, r) => p.withdrawPaper(u, r.params.id, r.body.reason)));
router.post('/exam-papers/:id/extra-time', id, check(int('minutes', 1, 240), text('reason'), body('studentIds').optional().isArray({ min: 1, max: 1000 }).withMessage('studentIds must be a list'), uuid('studentIds.*'), bool('reopen').optional()),
  handle((u, r) => p.giveTime(u, r.params.id, r.body)));
router.get('/exam-papers/:id/scripts', id, handle((u, r) => p.listScripts(u, r.params.id)));

router.get('/exam-scripts/:id', id, handle((u, r) => p.getScript(u, r.params.id)));
router.put('/exam-scripts/:id/marks', id, v.attemptMarks, handle((u, r) => p.markScript(u, r.params.id, r.body)));
router.get('/exam-scripts/:id/log', id, handle((u, r) => p.scriptLog(u, r.params.id)));
router.get('/exam-scripts/:id/files/:fileId', ids('id', 'fileId'), async (req, res) => sendFile(db, res, await p.scriptFile(req.user, req.params.id, req.params.fileId)));
router.post('/exam-scripts/:id/events', id, check(list('events', 50), oneOf('events.*.event', ['left_page', 'returned', 'connection_lost', 'connection_restored']), optDateTime('events.*.at')),
  handle((u, r) => p.reportEvents(u, r.params.id, r.body.events)));

export default router;
