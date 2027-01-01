// Contracts and engagement letters. Pay is never written to approvals or the audit trail.
import db from '../config/db.js';
import { fullNameSql, lock, thisYear } from '../finance/common.js';
import { can, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify } from '../services/notification.service.js';
import { registerExpiry } from '../services/reminder.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { STAFF_SCOPE, enterToChange, loadStaff, scopeOfStaff, staffQuery } from './staff.js';

const contracts = (conn = db) => staffQuery(conn).join('staff_contracts as k', 'k.user_id', 'u.id').select('k.*', conn.raw(`${fullNameSql()} as staff_name, k.file_id IS NOT NULL as has_file`));
const clean = ({ file_id, ...c }) => c;

export const createContract = (actor, userId, b, file) => db.transaction(async (trx) => {
  const s = await enterToChange(trx, actor, userId);
  if (s.employment_status === 'left') throw new HttpError(409, 'This person has left. Start onboarding them again first');
  if ((b.payBasis === 'unpaid') !== (b.payAmount === undefined || b.payAmount === null)) throw new HttpError(400, 'Give payAmount, unless the work is unpaid');
  const [c] = await trx('staff_contracts').insert({
    ...pick(b, ['kind', 'position', 'employmentType', 'startsOn', 'endsOn', 'payBasis', 'payAmount', 'weeklyHours', 'terms']), user_id: userId, created_by: actor.id,
    contract_number: await nextNumber(trx, 'contract', thisYear()), file_id: file ? (await saveFile(trx, file, actor.id)).id : null,
  }).returning('*').catch(overlap);
  await requestApproval(trx, actor, { kind: 'staff.contract', entityType: 'staff_contract', entityId: c.id, payload: { number: c.contract_number }, reason: b.reason, scope: scopeOfStaff(s) });
  return clean(c);
});
const overlap = (err) => { throw err.code === '23P01' ? new HttpError(409, 'This person already has a contract for these dates. End it first, or use an engagement letter') : err; };
registerApproval('staff.contract', {
  permission: 'approve.contract',
  apply: async (trx, r, actor) => {
    const c = await lock(trx, 'staff_contracts', r.entity_id, 'Contract');
    if (c.user_id === actor.id) throw new HttpError(403, 'Someone else must approve your contract');
    await trx('staff_contracts').where({ id: c.id }).update({ status: 'approved', approval_id: r.id });
    await trx('staff_profiles').where({ user_id: c.user_id }).update({ employment_type: c.employment_type, position: trx.raw('coalesce(position, ?)', [c.position]), date_of_joining: trx.raw('coalesce(date_of_joining, ?::date)', [c.starts_on]) });
    await audit(trx, actor, 'staff_contract.approved', 'staff_contract', c.id);
    await notify(trx, c.user_id, 'contract_ready', 'Your contract is ready', `${c.contract_number} is ready. Sign in to read and accept it.`);
  },
  reject: (trx, r) => trx('staff_contracts').where({ id: r.entity_id }).update({ status: r.status === 'rejected' ? 'rejected' : 'cancelled' }),
});
export const acceptContract = (actor, id) => db.transaction(async (trx) => {
  const c = await lock(trx, 'staff_contracts', id, 'Contract');
  if (c.user_id !== actor.id) throw new HttpError(404, 'Contract not found');
  if (c.status !== 'approved' || c.accepted_at) throw new HttpError(409, c.accepted_at ? 'You have already accepted this' : `This contract is ${c.status.replace('_', ' ')}`);
  await trx('staff_contracts').where({ id }).update({ accepted_at: trx.fn.now() });
  await audit(trx, actor, 'staff_contract.accepted', 'staff_contract', id);
});
export const endContract = (actor, id, { endedOn, reason }) => db.transaction(async (trx) => {
  const c = await lock(trx, 'staff_contracts', id, 'Contract');
  await enterToChange(trx, actor, c.user_id);
  if (c.status !== 'approved') throw new HttpError(409, `This contract is ${c.status.replace('_', ' ')}`);
  if (endedOn < c.starts_on) throw new HttpError(400, 'A contract cannot end before it starts');
  await trx('staff_contracts').where({ id }).update({ status: 'ended', ended_on: endedOn, end_reason: reason });
  await audit(trx, actor, 'staff_contract.ended', 'staff_contract', id, { after: { endedOn } });
});

export const listContracts = async (actor, f) => {
  const q = scopeQuery(contracts(), actor, 'hr.read', STAFF_SCOPE);
  for (const [k, col] of Object.entries({ status: 'k.status', kind: 'k.kind', userId: 'k.user_id', campusId: 'sp.campus_id' })) if (f[k]) q.where(col, f[k]);
  const page = await paginate(q, f, [{ column: 'k.created_at', order: 'desc' }, 'k.id']);
  return { ...page, data: page.data.map(clean) };
};
export const myContracts = async (actor) => (await contracts().where('k.user_id', actor.id).whereIn('k.status', ['approved', 'ended']).orderBy('k.starts_on', 'desc')).map(clean);

// The approver must be able to read what they approve.
const openContract = async (actor, id, permissions) => {
  const c = await contracts().where('k.id', id).first();
  const scope = c && scopeOfStaff(await loadStaff(db, c.user_id));
  const own = c?.user_id === actor.id && ['approved', 'ended'].includes(c.status);
  if (!c || !(own || [...permissions, 'approve.contract'].some((p) => can(actor, p, scope)))) throw new HttpError(404, 'Contract not found');
  return c;
};
export const getContract = async (actor, id) => clean(await openContract(actor, id, ['hr.read']));
export const contractFile = async (actor, id) => {
  const c = await openContract(actor, id, ['hr.documents']);
  if (!c.file_id) throw new HttpError(404, 'No file was attached');
  await audit(db, actor, 'staff_contract.opened', 'staff_contract', id);
  return c.file_id;
};
registerExpiry('staff_contract', {
  permission: 'hr.manage', personMessage: 'contract with the College',
  rows: (conn, until) => staffQuery(conn).join('staff_contracts as x', 'x.user_id', 'u.id').where('x.status', 'approved').where('x.ends_on', '<=', until)
    // A later contract means this one is already taken care of.
    .whereNotExists(conn('staff_contracts as n').whereRaw("n.user_id = x.user_id AND n.kind = x.kind AND n.status = 'approved' AND n.starts_on > x.ends_on"))
    .select('x.id', 'x.ends_on as expires_on', 'sp.campus_id', 'sp.department_id', 'u.person_id', 'u.id as user_id', conn.raw(`'The contract ' || x.contract_number || ' of ' || ${fullNameSql()} as title`)),
});
