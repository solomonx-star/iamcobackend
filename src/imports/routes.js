// Imports of old records. Student records have their own, older endpoints under /students/imports.
import { Router } from 'express';
import { body, query } from 'express-validator';
import auth from '../middlewares/auth.js';
import { sendBuffer } from '../utils/reply.js';
import { csv, done, made, ok, waits } from '../utils/routeKit.js';
import { bool, check, ids, list, optText, text } from '../validators/common.js';
import * as e from './engine.js';
import './fees.js';
import * as grades from './grades.js';
import './attendance.js';
import './staff.js';

const plain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const flat = (v) => plain(v) && Object.values(v).every((x) => typeof x === 'string');
const mapping = body('mapping').optional({ values: 'null' }).custom((m) => plain(m) && Object.keys(m).every((k) => ['columns', 'values'].includes(k)) && (m.columns === undefined || flat(m.columns))
  && (m.values === undefined || (plain(m.values) && Object.values(m.values).every(flat)))).withMessage('mapping must be { columns: { theirs: ours }, values: { column: { theirs: ours } } }');
const control = body('controlTotals').optional({ values: 'null' }).custom((t) => plain(t) && Object.values(t).every((v) => typeof v === 'number')).withMessage('controlTotals must hold numbers');

const r = Router();
r.use(auth);
const id = ids('id');
const reason = check(text('reason'));

r.get('/', ok((u) => e.listKinds(u)));
r.get('/prior-results', check(...['studentId', 'batchId'].map((n) => query(n).optional().isUUID().withMessage(`Invalid ${n}`))), ok((u, q) => grades.listPriorResults(u, q.query)));
r.post('/prior-results/:id/withdrawal', id, reason, waits((u, q) => grades.requestWithdrawal(u, q.params.id, q.body.reason)));

r.get('/:kind/columns', ok((u, q) => e.describe(u, q.params.kind)));
r.get('/:kind/template', csv('import-template', (u, q) => e.template(u, q.params.kind)));
r.get('/:kind', ok((u, q) => e.list(u, q.params.kind, q.query)));
r.post('/:kind', check(text('fileName', 255), text('source', 500), list('rows', 20_000), body('rows').notEmpty().withMessage('rows cannot be empty'), body('rows').custom((v) => v.every(plain)).withMessage('Each row must be an object'), mapping, control),
  made((u, q) => e.preview(u, q.params.kind, q.body)));
r.get('/:kind/:id', id, ok((u, q) => e.get(u, q.params.kind, q.params.id)));
r.get('/:kind/:id/rows', id, check(query('only').optional().isIn(['errors', 'warnings']).withMessage('only must be errors or warnings')), ok((u, q) => e.rows(u, q.params.kind, q.params.id, q.query)));
r.get('/:kind/:id/errors.csv', id, async (req, res) => sendBuffer(res, 'import-problems.csv', 'text/csv; charset=utf-8', await e.errorReport(req.user, req.params.kind, req.params.id)));
r.post('/:kind/:id/submit', id, check(text('reason'), bool('skipErrors').optional(), optText('differenceReason')), waits((u, q) => e.submit(u, q.params.kind, q.params.id, q.body)));
r.post('/:kind/:id/rollback', id, reason, waits((u, q) => e.requestRollback(u, q.params.kind, q.params.id, q.body.reason)));
r.post('/:kind/:id/discard', id, done((u, q) => e.discard(u, q.params.kind, q.params.id)));

export default r;
