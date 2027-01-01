// /api/v1/reporting. Described in docs/REPORTING.md, with every KPI in docs/KPIS.md.
import { Router } from 'express';
import { query } from 'express-validator';
import db from '../config/db.js';
import auth from '../middlewares/auth.js';
import { has } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { h, sendBuffer } from '../utils/reply.js';
import { check } from '../validators/common.js';
import { breakdown, catalogue, dashboard, GROUPS, overview } from './engine.js';
import { exportAs, groupTable, kpiTable } from './exports.js';
import { AREAS } from './kpis.js';
import { openRegister, registerList } from './registers.js';

const filters = check(
  ...['from', 'to'].map((f) => query(f).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${f} must be a date (YYYY-MM-DD)`)),
  ...['campusId', 'departmentId', 'programmeId', 'intakeId', 'cohortId'].map((f) => query(f).optional().isUUID().withMessage(`Invalid ${f}`)),
  ...['deliveryMode', 'paymentMethod', 'status'].map((f) => query(f).optional().isString().bail().matches(/^\w{1,40}$/).withMessage(`Invalid ${f}`)),
  query('groupBy').optional().isIn(Object.keys(GROUPS)).withMessage(`groupBy must be one of: ${Object.keys(GROUPS).join(', ')}`),
  query('compare').optional().isIn(['true', 'false']).withMessage('compare must be true or false'),
  query('format').optional().isIn(['json', 'csv', 'xlsx', 'pdf']).withMessage('format must be json, csv, xlsx or pdf'),
);
// table(result) turns the answer into { title, columns, rows } for a file.
const report = (name, fn, table) => async (req, res) => {
  const { format = 'json' } = req.query;
  const file = format !== 'json';
  if (file && !has(req.user, 'reports.export')) throw new HttpError(403, 'Access denied');
  const result = await fn(req);
  res.set('Cache-Control', 'private, no-store');
  if (!file) return res.json({ data: result });
  const t = table(result);
  const { type, buffer } = await exportAs(format, { details: [['Period', result.from && `${result.from} to ${result.to}`], ['Worked out', result.generatedAt.toISOString().slice(0, 16).replace('T', ' ')]], ...t });
  const id = name(req);
  await audit(db, req.user, 'report.exported', 'report', id, { after: { format, filters: req.query, rows: t.rows.length } });
  return sendBuffer(res, `${id.replace(/[^\w-]/g, '-')}.${format}`, type, buffer);
};

const r = Router();
r.use(auth);
const anyDashboard = (req, res, next) => { if (!Object.keys(AREAS).some((a) => has(req.user, `dashboards.${a}`))) throw new HttpError(403, 'Access denied'); next(); };
r.get('/catalogue', anyDashboard, h((q) => catalogue(q.user)));
r.get('/overview', anyDashboard, filters, report(() => 'overview', (q) => overview(q.user, q.query), (o) => { const t = kpiTable([]); return { title: 'Management overview', columns: [{ label: 'Area', key: 'area', width: 2, type: 'text' }, ...t.columns], rows: o.areas.flatMap((a) => kpiTable(a.kpis).rows.map((x) => ({ area: a.name, ...x }))) }; }));
r.get('/dashboards/:area', filters, report((q) => `${q.params.area}-dashboard`, (q) => dashboard(q.user, q.params.area, q.query), (d) => ({ title: `${d.name} dashboard`, ...kpiTable(d.kpis) })));
r.get('/kpis/:code', filters, report((q) => q.params.code, (q) => breakdown(q.user, q.params.code, q.query), (k) => ({ title: k.name, notes: [k.formula], ...(k.groups ? groupTable(k) : kpiTable([k])) })));
r.get('/registers', h((q) => registerList(q.user)));
r.get('/registers/:name', filters, report((q) => q.params.name, (q) => openRegister(q.user, q.params.name, q.query), (x) => x));
export default r;
