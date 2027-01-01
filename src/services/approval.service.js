import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { audit } from './audit.service.js';
import { assertCan, can } from './access.service.js';
import { notify } from './notification.service.js';

// kind -> { permission, apply(trx, request, actor), reject?(trx, request, actor) }
const handlers = {};
export const registerApproval = (kind, handler) => { handlers[kind] = handler; };

const scopeOf = (r) => ({ campusId: r.campus_id, departmentId: r.department_id, programmeId: r.programme_id, cohortId: r.cohort_id });

export const requestApproval = async (trx, actor, { kind, entityType, entityId, payload = {}, reason, scope = {} }) => {
  const [row] = await trx('approval_requests').insert({
    kind,
    entity_type: entityType,
    entity_id: entityId,
    payload: JSON.stringify(payload),
    reason,
    campus_id: scope.campusId ?? null,
    department_id: scope.departmentId ?? null,
    programme_id: scope.programmeId ?? null,
    cohort_id: scope.cohortId ?? null,
    requested_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'approval.requested', 'approval_request', row.id, { after: { kind, entityId, payload, reason } });
  return row;
};

export const visibleApprovals = async (actor, { status, kind }) => {
  const rows = await db('approval_requests as a').join('users as u', 'u.id', 'a.requested_by').join('persons as p', 'p.id', 'u.person_id')
    .modify((q) => { if (status) q.where('a.status', status); if (kind) q.where('a.kind', kind); })
    .select('a.*', db.raw("p.first_name || ' ' || p.last_name as requested_by_name")).orderBy('a.requested_at', 'desc').limit(500);
  return rows
    .map((r) => ({ ...r, can_decide: r.status === 'pending' && r.requested_by !== actor.id && can(actor, handlers[r.kind]?.permission, scopeOf(r)) }))
    .filter((r) => r.requested_by === actor.id || can(actor, handlers[r.kind]?.permission, scopeOf(r)));
};

export const decideApproval = (actor, id, { approve, note }) => db.transaction(async (trx) => {
  const r = await trx('approval_requests').where({ id }).forUpdate().first();
  if (!r) throw new HttpError(404, 'Approval request not found');
  const handler = handlers[r.kind];
  assertCan(actor, handler.permission, scopeOf(r));
  if (r.status !== 'pending') throw new HttpError(409, `This request is already ${r.status}`);
  if (r.requested_by === actor.id) throw new HttpError(403, 'Someone else must decide a request you made');
  if (!approve && !note) throw new HttpError(400, 'Give a reason for the rejection');

  const status = approve ? 'approved' : 'rejected';
  const [done] = await trx('approval_requests').where({ id })
    .update({ status, decided_by: actor.id, decided_at: trx.fn.now(), decision_note: note ?? null }).returning('*');
  if (approve) await handler.apply(trx, done, actor);
  else await handler.reject?.(trx, done, actor);
  await audit(trx, actor, `approval.${status}`, 'approval_request', id, { after: { kind: r.kind, entityId: r.entity_id, note } });
  await notify(trx, r.requested_by, 'approval_decided', `Your request was ${status}`,
    `Your request (${r.kind.replace(/[._]/g, ' ')}) was ${status}.${note ? `\n\nNote: ${note}` : ''}`);
  return done;
});

export const cancelApproval = (actor, id) => db.transaction(async (trx) => {
  const r = await trx('approval_requests').where({ id }).forUpdate().first();
  if (!r || r.requested_by !== actor.id) throw new HttpError(404, 'Approval request not found');
  if (r.status !== 'pending') throw new HttpError(409, `This request is already ${r.status}`);
  await trx('approval_requests').where({ id }).update({ status: 'cancelled', decided_by: actor.id, decided_at: trx.fn.now() });
  await handlers[r.kind].reject?.(trx, r, actor);
  await audit(trx, actor, 'approval.cancelled', 'approval_request', id);
});
