// Grade scales, pass marks, rounding, resit and progression rules. All are data, so management can set them without code.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, pick } from '../utils/rows.js';
import { assertCan } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';

const scopeOf = async (conn, programmeId) => {
  if (!programmeId) return {};
  const p = await conn('programmes').where({ id: programmeId }).first('id', 'department_id');
  if (!p) throw new HttpError(404, 'Programme not found');
  return { departmentId: p.department_id, programmeId: p.id };
};

const num = (v, min, max) => typeof v === 'number' && v >= min && v <= max;
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const RULES = {
  averageBasis: [(v) => ['gpa', 'percent'].includes(v), '"gpa" or "percent"'],
  attemptUsed: [(v) => ['best', 'latest'].includes(v), '"best" or "latest"'],
  probationBelow: [(v) => v === null || num(v, 0, 100), 'a number or null'],
  maxFailedForResit: [(v) => whole(v, 0, 50), 'a whole number'],
  maxFailedToProceed: [(v) => whole(v, 0, 50), 'a whole number'],
  resitMaxAttempts: [(v) => whole(v, 1, 20), 'a whole number of attempts in total, including the first'],
  resitMarkCap: [(v) => v === null || num(v, 0, 100), 'a percentage or null'],
  appealDays: [(v) => whole(v, 0, 365), 'a whole number of days'],
  classifications: [(v) => descending(v) && v.every((c) => typeof c.name === 'string' && c.name.trim()), 'a list of { min, name }, highest first, ending at 0'],
};
const descending = (v) => Array.isArray(v) && v.length > 0 && v.at(-1).min === 0
  && v.every((b, i) => num(b?.min, 0, 100) && (i === 0 || b.min < v[i - 1].min));

const check = (p) => {
  const errors = [];
  if (!descending(p.bands) || p.bands.some((b) => typeof b.grade !== 'string' || !b.grade.trim() || !(b.point === undefined || b.point === null || num(b.point, 0, 99)))) {
    errors.push({ field: 'bands', message: 'bands must be a list of { min, grade, point }, highest first, ending at 0' });
  }
  for (const [key, [ok, message]] of Object.entries(RULES)) if (!ok(p.rules?.[key])) errors.push({ field: `rules.${key}`, message: `rules.${key} must be ${message}` });
  const unknown = Object.keys(p.rules ?? {}).filter((k) => !RULES[k]);
  if (unknown.length) errors.push({ field: 'rules', message: `Unknown rules: ${unknown.join(', ')}` });
  if (!errors.length && p.rules.averageBasis === 'gpa' && p.bands.some((b) => b.point === undefined || b.point === null)) {
    errors.push({ field: 'bands', message: 'Every band needs a point when averages use GPA' });
  }
  if (errors.length) throw new HttpError(400, errors[0].message, errors);
};

const toRow = (b) => {
  const row = pick(b, ['name', 'programmeId', 'passMark', 'decimals', 'rounding']);
  if (b.bands) row.bands = JSON.stringify(b.bands);
  if (b.rules) row.rules = JSON.stringify(b.rules);
  return row;
};
// Provisional means it is in use but no one with authority has approved it yet.
const view = (p) => ({ ...out(p), provisional: p.status === 'active' && !p.approval_id });

export const listPolicies = async ({ status, programmeId }) => (await db('grading_policies')
  .modify((q) => { if (status) q.where({ status }); if (programmeId) q.where({ programme_id: programmeId }); })
  .orderByRaw("status = 'active' DESC, created_at DESC")).map(view);

export const createPolicy = (actor, body) => db.transaction(async (trx) => {
  assertCan(actor, 'grading_policy.manage', await scopeOf(trx, body.programmeId));
  check(body);
  const [p] = await trx('grading_policies').insert({ ...toRow(body), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'grading_policy.created', 'grading_policy', p.id, { after: p });
  return view(p);
});

const lockDraft = async (trx, actor, id) => {
  const p = await trx('grading_policies').where({ id }).forUpdate().first();
  if (!p) throw new HttpError(404, 'Grading policy not found');
  const scope = await scopeOf(trx, p.programme_id);
  assertCan(actor, 'grading_policy.manage', scope);
  if (p.status !== 'draft') throw new HttpError(409, 'Only a draft grading policy can be changed. Create a new one instead');
  return { p, scope };
};
export const updatePolicy = (actor, id, body) => db.transaction(async (trx) => {
  const { p } = await lockDraft(trx, actor, id);
  const { programmeId, ...rest } = body; // the programme is fixed at creation
  check({ bands: rest.bands ?? p.bands, rules: rest.rules ?? p.rules });
  const row = toRow(rest);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [after] = await trx('grading_policies').where({ id }).update(row).returning('*');
  await audit(trx, actor, 'grading_policy.updated', 'grading_policy', id, { before: p, after });
  return view(after);
});
export const submitPolicy = (actor, id, reason) => db.transaction(async (trx) => {
  const { scope } = await lockDraft(trx, actor, id);
  await trx('grading_policies').where({ id }).update({ status: 'submitted' });
  return requestApproval(trx, actor, { kind: 'grading_policy.approve', entityType: 'grading_policy', entityId: id, reason, scope });
});
registerApproval('grading_policy.approve', {
  permission: 'approve.grading_policy',
  apply: async (trx, r, actor) => {
    const p = await trx('grading_policies').where({ id: r.entity_id }).first();
    await trx('grading_policies').where({ status: 'active' }).whereRaw('programme_id IS NOT DISTINCT FROM ?::uuid', [p.programme_id]).update({ status: 'retired' });
    await trx('grading_policies').where({ id: p.id }).update({ status: 'active', approval_id: r.id });
    // Gradebooks still being filled in move to the new policy. Submitted ones keep the one they were marked under.
    await onPolicyActivated.run(trx, p);
    await audit(trx, actor, 'grading_policy.activated', 'grading_policy', p.id);
  },
  reject: (trx, r) => trx('grading_policies').where({ id: r.entity_id }).update({ status: 'draft' }),
});
// Filled in by gradebook.service.js, which already imports this file.
export const onPolicyActivated = { run: async () => {} };

export const policyFor = async (conn, programmeId) => conn('grading_policies').where({ status: 'active' })
  .where((q) => { q.whereNull('programme_id'); if (programmeId) q.orWhere('programme_id', programmeId); })
  .orderByRaw('programme_id IS NULL').first();

// The tiny allowance stops 69.995 held as 69.99499… in binary from rounding the wrong way.
export const roundTo = (x, decimals, mode = 'half_up') => {
  const f = 10 ** decimals;
  return (mode === 'down' ? Math.floor(x * f + 1e-7) : Math.round(x * f + 1e-7)) / f;
};
export const grade = (policy, percent, { failedComponent = false } = {}) => {
  const passed = percent >= policy.pass_mark && !failedComponent;
  // Failing a component that must be passed cannot show a passing grade.
  const band = policy.bands.find((b) => percent >= b.min && (passed || b.min < policy.pass_mark)) ?? policy.bands.at(-1);
  return { grade: band.grade, grade_point: band.point ?? null, passed };
};
