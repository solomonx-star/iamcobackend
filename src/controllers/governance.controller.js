import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, paginate } from '../utils/rows.js';
import * as approvals from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { deliver } from './auth.controller.js';

export const listApprovals = async (req, res) => res.json({ data: outAll(await approvals.visibleApprovals(req.user, req.query)) });
export const decideApproval = async (req, res) => {
  const row = await approvals.decideApproval(req.user, req.params.id, req.body);
  res.json({ message: `Request ${row.status}`, data: out(row) });
  deliver();
};
export const cancelApproval = async (req, res) => {
  await approvals.cancelApproval(req.user, req.params.id);
  res.json({ message: 'Request cancelled' });
};

const auditQuery = () => db('audit_events as a').leftJoin('users as u', 'u.id', 'a.actor_id').leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('a.id', 'a.actor_id as user', db.raw("coalesce(p.first_name || ' ' || p.last_name, 'System') as user_full_name"),
    db.raw("coalesce(u.email::text, '') as user_email"), 'u.portal_role as role', 'a.action', 'a.entity_type as entity', 'a.entity_id',
    'a.before', 'a.after', 'a.ip as ip_address', 'a.user_agent', 'a.occurred_at as created_at');
export const listAudit = async (req, res) => {
  const q = auditQuery();
  const f = { ...req.query, userId: req.params.userId ?? req.query.userId };
  if (f.userId) q.where('a.actor_id', f.userId);
  if (f.action) q.where('a.action', f.action);
  if (f.entity) q.where('a.entity_type', f.entity);
  if (f.entityId) q.where('a.entity_id', f.entityId);
  if (f.from) q.where('a.occurred_at', '>=', f.from);
  if (f.to) q.where('a.occurred_at', '<=', f.to);
  const page = await paginate(q, f, [{ column: 'a.id', order: 'desc' }]);
  res.json({ ...page, data: outAll(page.data) });
};

export const getInstitution = async (req, res) => res.json({ data: out(await db('institution').first()) });
export const updateInstitution = async (req, res) => {
  const keys = { name: 'name', address: 'address', phoneNumber: 'phone_number', email: 'email', website: 'website', country: 'country', targetLine: 'target_line', logo: 'logo' };
  const patch = Object.fromEntries(Object.entries(keys).filter(([k]) => typeof req.body[k] === 'string').map(([k, col]) => [col, req.body[k]]));
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const row = await db.transaction(async (trx) => {
    const before = await trx('institution').forUpdate().first();
    const [after] = await trx('institution').where({ id: before.id }).update(patch).returning('*');
    await audit(trx, req.user, 'institution.updated', 'institution', before.id, { before, after });
    return after;
  });
  res.json({ data: out(row) });
};

export const listSettings = async (req, res) => res.json({ data: outAll(await db('settings').orderBy('key')) });

const numberOrNull = (v) => v === null || (typeof v === 'number' && v > 0);
const monthsOrNull = (v) => v === null || (Number.isInteger(v) && v >= 1 && v <= 1200);
// Other modules add rules for their own settings with Object.assign.
export const SETTING_RULES = {
  'privacy.response_days': (v) => Number.isInteger(v) && v > 0 && v <= 365,
  'retention.leads_months': monthsOrNull,
  'retention.web_events_months': monthsOrNull,
  'placements.max_daily_hours': (v) => typeof v === 'number' && v > 0 && v <= 24,
  'placements.log_within_days': (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 365),
  'placements.evaluation_link_days': (v) => Number.isInteger(v) && v >= 1 && v <= 180,
  'placements.evaluation_criteria': (v) => Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every((c) => /^\w{1,50}$/.test(c?.key) && typeof c.label === 'string' && c.label.trim()) && new Set(v.map((c) => c.key)).size === v.length,
  'verifications.student_consent_days': (v) => Number.isInteger(v) && v >= 1 && v <= 180,
  'quality.remind_days': (v) => Number.isInteger(v) && v >= 1 && v <= 180,
  'reporting.minimum_group': (v) => Number.isInteger(v) && v >= 1 && v <= 50,
  'reporting.room_hours': (v) => v?.hoursPerDay > 0 && v.hoursPerDay <= 24 && Array.isArray(v.weekdays) && v.weekdays.length > 0 && v.weekdays.every((d) => Number.isInteger(d) && d >= 1 && d <= 7) && new Set(v.weekdays).size === v.weekdays.length,
  'offer.accept_days': (v) => Number.isInteger(v) && v > 0,
  'admissions.separate_decider': (v) => typeof v === 'boolean',
  'registration.max_credits': numberOrNull,
  'fees.student_categories': (v) => Array.isArray(v) && v.includes('standard') && v.every((c) => typeof c === 'string' && c.trim()),
  'fees.invoice_due_days': (v) => Number.isInteger(v) && v >= 0 && v <= 365,
  'fees.reminder_days_before': (v) => Number.isInteger(v) && v >= 0 && v <= 60,
  'fees.late_penalty': (v) => v === null || (['fixed', 'percent'].includes(v?.type) && v.value > 0 && (v.type === 'fixed' || v.value <= 100) && Number.isInteger(v.graceDays) && v.graceDays >= 0),
  'fees.hold_policy': (v) => v === null || (Array.isArray(v?.services) && v.services.length > 0 && v.services.every((s) => typeof s === 'string' && s)),
  'payments.expire_minutes': (v) => Number.isInteger(v) && v >= 5,
  'budgets.control': (v) => ['off', 'warn', 'block'].includes(v),
  'accounting.source_of_truth': (v) => ['undecided', 'portal', 'external'].includes(v),
  'accounting.xero_tax_rate': (v) => typeof v === 'string' && v.length > 0,
  'attendance.exam_threshold': (v) => typeof v === 'number' && v >= 0 && v <= 100,
  'results.separate_approver': (v) => typeof v === 'boolean',
  'documents.signatories': (v) => Array.isArray(v) && v.length <= 6 && v.every((p) => typeof p?.name === 'string' && p.name.trim() && typeof p.title === 'string' && p.title.trim()),
  'documents.verify_url': (v) => v === '' || (typeof v === 'string' && /^https:\/\/\S+$/.test(v)),
};
const formatRule = (v) => typeof v === 'string' && /\{SEQ:[1-9]\}/.test(v) && v.includes('{YYYY}') && v.length <= 60;
export const updateSetting = async (req, res) => {
  const { key } = req.params;
  const rule = SETTING_RULES[key] ?? (key.endsWith('.format') ? formatRule : () => true);
  if (req.body.value === undefined || !rule(req.body.value)) throw new HttpError(400, 'That value is not valid for this setting');
  await db.transaction(async (trx) => {
    const before = await trx('settings').where({ key }).forUpdate().first();
    if (!before) throw new HttpError(404, 'Setting not found');
    await trx('settings').where({ key }).update({ value: JSON.stringify(req.body.value), updated_by: req.user.id, updated_at: trx.fn.now() });
    await audit(trx, req.user, 'setting.updated', 'setting', key, { before: { value: before.value }, after: { value: req.body.value } });
  });
  res.json({ message: 'Setting saved' });
};
