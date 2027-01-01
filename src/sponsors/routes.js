// Mounted at /api/v1/sponsor-access.
import { Router } from 'express';
import { body } from 'express-validator';
import { filters } from '../finance/rules.js';
import * as pdf from '../finance/pdf.js';
import auth, { requirePermission as need } from '../middlewares/auth.js';
import { credentialLimiter } from '../routes/auth.route.js';
import { pdf as sendPdf } from '../utils/reply.js';
import { done, made, ok } from '../utils/routeKit.js';
import { password } from '../validators/auth.validator.js';
import { check, ids, oneOf, optDate, optText, text } from '../validators/common.js';
import * as s from './service.js';

const router = Router();
const visitor = (req) => ({ id: null, ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) });
const shares = (chain) => chain.isArray({ min: 1, max: 3 }).withMessage('Choose at least one thing to share').bail()
  .custom((v) => v.every((x) => s.SHARES.includes(x))).withMessage(`shares must be from: ${s.SHARES.join(', ')}`);

router.post('/accept', credentialLimiter, check(text('code', 60), text('firstName', 100), text('lastName', 100), optText('phone', 30), password()), made(async (u, q) => { await s.accept(visitor(q), q.body); return { done: true }; }));
router.use(auth);

router.get('/given', ok((u, q) => s.given(u)));
router.post('/given', check(text('name', 200), body('email').isEmail().withMessage('Valid email required'), oneOf('relationship', ['parent', 'guardian', 'sponsor', 'other']), shares(body('shares')), optDate('expiresOn')), made((u, q) => s.invite(u, q.body)));
router.patch('/given/:id', ids('id'), check(shares(body('shares').optional()), optDate('expiresOn')), ok((u, q) => s.change(u, q.params.id, q.body)));
router.post('/given/:id/end', ids('id'), ok((u, q) => s.end(u, q.params.id)));

router.post('/claim', credentialLimiter, check(text('code', 60)), done((u, q) => s.claim(u, q.body.code)));
router.get('/students', ok((u, q) => s.myStudents(u)));
const one = ids('studentId');
router.get('/students/:studentId/account', one, ok((u, q) => s.account(u, q.params.studentId)));
router.get('/students/:studentId/statement', one, filters, ok((u, q) => s.statement(u, q.params.studentId, q.query)));
router.get('/students/:studentId/statement.pdf', one, filters, sendPdf('statement', async (q) => pdf.statementPdf(await s.statement(q.user, q.params.studentId, q.query))));
router.get('/students/:studentId/results', one, ok((u, q) => s.results(u, q.params.studentId)));
router.get('/students/:studentId/attendance', one, ok((u, q) => s.attendance(u, q.params.studentId)));

router.get('/of-student/:studentId', need('students.read'), one, ok((u, q) => s.ofStudent(u, q.params.studentId)));

export default router;
