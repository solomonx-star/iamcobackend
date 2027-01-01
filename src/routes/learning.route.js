import { Router, raw } from 'express';
import auth from '../middlewares/auth.js';
import * as a from '../services/assignment.service.js';
import '../services/courseworkMarks.service.js';
import * as c from '../services/coursePage.service.js';
import * as d from '../services/discussion.service.js';
import * as f from '../services/learningFile.service.js';
import * as p from '../services/progress.service.js';
import * as q from '../services/quiz.service.js';
import { handle } from '../utils/handle.js';
import { ids } from '../validators/common.js';
import { assignmentUpdateRules } from '../validators/template.validator.js';
import * as v from '../validators/teaching.validator.js';

const router = Router();
const created = { status: 201 };
const tells = { notifies: true };
const id = ids('id');
router.use(auth);

router.get('/home', handle((u) => p.learnerHome(u)));

// Course pages
router.get('/subjects/:id/page', id, handle((u, r) => c.coursePage(u, r.params.id)));
router.post('/subjects/:id/modules', id, v.courseModule, handle((u, r) => c.saveModule(u, { subjectId: r.params.id }, r.body), created));
router.patch('/modules/:id', id, v.moduleUpdate, handle((u, r) => c.saveModule(u, { id: r.params.id }, r.body)));
router.delete('/modules/:id', id, handle((u, r) => c.removeModule(u, r.params.id)));
router.post('/modules/:id/materials', id, v.material, handle((u, r) => c.saveMaterial(u, { moduleId: r.params.id }, r.body), created));
router.get('/materials/:id', id, handle((u, r) => c.openMaterial(u, r.params.id)));
router.patch('/materials/:id', id, v.materialUpdate, handle((u, r) => c.saveMaterial(u, { id: r.params.id }, r.body)));
router.delete('/materials/:id', id, handle((u, r) => c.removeMaterial(u, r.params.id)));
router.put('/materials/:id/completion', id, v.completion, handle((u, r) => c.completeMaterial(u, r.params.id, r.body?.completed)));

// Files
router.post('/uploads', v.fileStart, handle((u, r) => f.startUpload(u, r.body), created));
router.get('/uploads/:id', id, handle((u, r) => f.getUpload(u, r.params.id)));
router.put('/uploads/:id/chunks/:position', v.chunkParams, raw({ type: 'application/octet-stream', limit: f.CHUNK }), handle((u, r) => f.putChunk(u, r.params.id, Number(r.params.position), r.body)));
router.post('/uploads/:id/finish', id, handle((u, r) => f.finishUpload(u, r.params.id)));
router.get('/files/:fileId', ids('fileId'), (req, res) => f.sendLearningFile(req.user, req, res));

// Assignments. Setting, handing in and grading use /assignment and /submission.
router.patch('/assignments/:id', id, assignmentUpdateRules, handle((u, r) => a.updateAssignment(u, r.params.id, r.body), tells));
router.post('/assignments/:id/cancel', id, v.reason, handle((u, r) => a.cancelAssignment(u, r.params.id, r.body.reason), tells));
router.get('/assignments/:id/status', id, handle((u, r) => a.submissionStatus(u, r.params.id)));
router.post('/assignments/:id/extensions', id, v.extension, handle((u, r) => a.grantExtension(u, { assignmentId: r.params.id }, r.body), { ...created, ...tells }));
router.post('/assignments/:id/release-marks', id, handle((u, r) => a.releaseMarks(u, r.params.id), tells));
router.post('/assignments/:id/peer-reviews', id, v.peerAllocation, handle((u, r) => a.allocatePeerReviews(u, r.params.id, r.body), { ...created, ...tells }));
router.get('/submissions/:id/history', id, handle((u, r) => a.submissionHistory(u, r.params.id)));
router.post('/submissions/:id/return', id, v.returnWork, handle((u, r) => a.returnSubmission(u, r.params.id, r.body), tells));
router.get('/submissions/:id/peer-reviews', id, handle((u, r) => a.reviewsOfSubmission(u, r.params.id)));
router.get('/peer-reviews/me', handle((u) => a.myPeerReviews(u)));
router.put('/peer-reviews/:id', id, v.peerReview, handle((u, r) => a.savePeerReview(u, r.params.id, r.body)));
router.patch('/peer-reviews/:id', id, v.hidden, handle((u, r) => a.hidePeerReview(u, r.params.id, r.body.hidden)));
router.get('/subjects/:id/groups', id, handle((u, r) => a.listGroups(u, r.params.id)));
router.put('/subjects/:id/groups', id, v.groups, handle((u, r) => a.saveGroups(u, r.params.id, r.body.groups)));
router.get('/subjects/:id/integrity-flags', id, handle((u, r) => a.listFlags(u, r.params.id)));
router.post('/integrity-flags', v.flag, handle((u, r) => a.raiseFlag(u, r.body), created));
router.post('/integrity-flags/:id/close', id, v.flagClose, handle((u, r) => a.closeFlag(u, r.params.id, r.body)));

// Question banks and quizzes
router.get('/subjects/:id/question-banks', id, handle((u, r) => q.listBanks(u, r.params.id)));
router.post('/subjects/:id/question-banks', id, v.bank, handle((u, r) => q.createBank(u, r.params.id, r.body), created));
router.get('/question-banks/:id/questions', id, handle((u, r) => q.listQuestions(u, r.params.id, r.query)));
router.post('/question-banks/:id/questions', id, v.questions, handle((u, r) => q.addQuestions(u, r.params.id, r.body.questions), created));
router.patch('/questions/:id', id, v.questionUpdate, handle((u, r) => q.updateQuestion(u, r.params.id, r.body)));
router.get('/questions/:id/history', id, handle((u, r) => q.questionHistory(u, r.params.id)));
router.delete('/questions/:id', id, handle((u, r) => q.retireQuestion(u, r.params.id)));
router.get('/subjects/:id/quizzes', id, handle((u, r) => q.listQuizzes(u, r.params.id)));
router.post('/subjects/:id/quizzes', id, v.quiz, handle((u, r) => q.saveQuiz(u, { subjectId: r.params.id }, r.body), created));
router.get('/quizzes/:id', id, handle((u, r) => q.getQuiz(u, r.params.id)));
router.patch('/quizzes/:id', id, v.quizUpdate, handle((u, r) => q.saveQuiz(u, { id: r.params.id }, r.body), tells));
router.put('/quizzes/:id/questions', id, v.quizQuestions, handle((u, r) => q.setQuizQuestions(u, r.params.id, r.body.questions)));
router.post('/quizzes/:id/publish', id, handle((u, r) => q.publishQuiz(u, r.params.id), tells));
router.post('/quizzes/:id/cancel', id, v.reason, handle((u, r) => q.cancelQuiz(u, r.params.id, r.body.reason), tells));
router.post('/quizzes/:id/extensions', id, v.extension, handle((u, r) => a.grantExtension(u, { quizId: r.params.id }, r.body), { ...created, ...tells }));
router.get('/quizzes/:id/attempts', id, handle((u, r) => q.listAttempts(u, r.params.id)));
router.post('/quizzes/:id/attempts', id, v.start, handle((u, r) => q.startAttempt(u, r.params.id, r.body), created));
router.get('/attempts/:id', id, handle((u, r) => q.getAttempt(u, r.params.id)));
router.put('/attempts/:id/answers', id, v.answers, handle((u, r) => q.saveAnswers(u, r.params.id, r.body.answers)));
router.post('/attempts/:id/submit', id, handle((u, r) => q.submitAttempt(u, r.params.id)));
router.put('/attempts/:id/marks', id, v.attemptMarks, handle((u, r) => q.markAttempt(u, r.params.id, r.body), tells));

// Announcements, discussions, questions and polls
router.get('/subjects/:id/topics', id, handle((u, r) => d.listTopics(u, r.params.id, r.query)));
router.post('/subjects/:id/topics', id, v.topic, handle((u, r) => d.createTopic(u, r.params.id, r.body), { ...created, ...tells }));
router.get('/topics/:id', id, handle((u, r) => d.getTopic(u, r.params.id, r.query)));
router.patch('/topics/:id', id, v.topicUpdate, handle((u, r) => d.moderateTopic(u, r.params.id, r.body)));
router.post('/topics/:id/posts', id, v.post, handle((u, r) => d.createPost(u, r.params.id, r.body), { ...created, ...tells }));
router.patch('/posts/:id', id, v.postEdit, handle((u, r) => d.editPost(u, r.params.id, r.body)));
router.put('/posts/:id/moderation', id, v.postModeration, handle((u, r) => d.moderatePost(u, r.params.id, r.body)));
router.post('/posts/:id/reports', id, v.reason, handle((u, r) => d.reportPost(u, r.params.id, r.body.reason), { ...created, ...tells }));
router.post('/posts/:id/mark-answer', id, handle((u, r) => d.markAnswer(u, r.params.id)));
router.get('/subjects/:id/polls', id, handle((u, r) => d.listPolls(u, r.params.id)));
router.post('/subjects/:id/polls', id, v.poll, handle((u, r) => d.createPoll(u, r.params.id, r.body), created));
router.put('/polls/:id/vote', id, v.pollVote, handle((u, r) => d.vote(u, r.params.id, r.body.choices)));
router.post('/polls/:id/close', id, handle((u, r) => d.closePoll(u, r.params.id)));

// Progress
router.get('/subjects/:id/progress', id, handle((u, r) => p.classProgress(u, r.params.id, r.query)));
router.get('/subjects/:id/progress/me', id, handle((u, r) => p.myProgress(u, r.params.id)));
router.get('/subjects/:id/marks', id, handle((u, r) => p.courseworkMarks(u, r.params.id)));

export default router;
