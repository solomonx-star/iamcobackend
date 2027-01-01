// Maintenance requests, work orders, planned work and incident reports.
import db from '../config/db.js';
import { addDays, cents, find, fullNameSql, lock, thisYear, today } from '../finance/common.js';
import { registerClearance } from '../hr/lifecycle.js';
import { assertCan, can, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify } from '../services/notification.service.js';
import { tellHolders } from '../services/reminder.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { record } from './assets.js';
import { assertActiveStaff, assertAt, assertPlace, isStaff, words } from './common.js';

const assertReporter = (actor) => { if (!isStaff(actor) && actor.role !== 'student') throw new HttpError(403, 'Only staff and students can report this'); };

// ---- Requests ----

export const openRequest = async (trx, actor, b, file) => {
  const target = (await getSetting('maintenance.target_days', trx))[b.priority ?? 'normal'];
  const [r] = await trx('maintenance_requests').insert({
    ...pick(b, ['campusId', 'roomId', 'place', 'assetId', 'kind', 'title', 'description', 'priority']), request_number: await nextNumber(trx, 'maintenance', thisYear()), due_on: addDays(today(), target),
    file_id: file ? (await saveFile(trx, file, actor.id)).id : null, reported_by: actor.id,
  }).returning('*');
  if (b.assetId) await record(trx, actor, b.assetId, 'fault_reported', { requestId: r.id, title: r.title });
  await audit(trx, actor, 'maintenance.reported', 'maintenance_request', r.id, { after: { title: r.title, priority: r.priority } });
  await tellHolders(trx, 'maintenance.manage', { campusId: r.campus_id }, actor.id, 'maintenance_reported', `${r.request_number}: ${r.title}`, `${words(r.priority)} priority, ${words(r.kind)}. ${r.description}`);
  return r;
};
export const report = (actor, b, file) => db.transaction(async (trx) => {
  assertReporter(actor);
  await assertPlace(trx, b);
  if (b.assetId && !(await trx('assets').where({ id: b.assetId, campus_id: b.campusId }).whereNot('status', 'disposed').first('id'))) throw new HttpError(404, 'Asset not found at this campus');
  if (b.priority === 'urgent' && !isStaff(actor)) throw new HttpError(403, 'Staff decide what is urgent. Describe the danger in the description');
  return hideFile(await openRequest(trx, actor, b, file));
});
const hideFile = ({ file_id, ...r }) => ({ ...r, has_file: Boolean(file_id) });
const requests = (conn = db) => conn('maintenance_requests as m').join('campuses as c', 'c.id', 'm.campus_id').leftJoin('rooms as r', 'r.id', 'm.room_id').leftJoin('assets as a', 'a.id', 'm.asset_id').join('users as u', 'u.id', 'm.reported_by').join('persons as p', 'p.id', 'u.person_id')
  .select('m.*', 'c.name as campus_name', 'r.name as room_name', 'a.asset_tag', 'a.name as asset_name', conn.raw(`${fullNameSql()} as reported_by_name, (m.status IN ('reported','accepted') AND m.due_on < ?::date) as overdue`, [today()]));
export const listRequests = async (actor, f) => {
  const q = scopeQuery(requests(), actor, 'maintenance.read', { campusId: 'm.campus_id' });
  for (const [k, col] of Object.entries({ campusId: 'm.campus_id', status: 'm.status', priority: 'm.priority', kind: 'm.kind', assetId: 'm.asset_id' })) if (f[k]) q.where(col, f[k]);
  if (f.overdue === 'true') q.whereIn('m.status', ['reported', 'accepted']).where('m.due_on', '<', today());
  const page = await paginate(q, f, [{ column: 'm.created_at', order: 'desc' }, 'm.id']);
  return { ...page, data: page.data.map(hideFile) };
};
export const myRequests = async (actor) => (await requests().where('m.reported_by', actor.id).orderBy('m.created_at', 'desc').limit(100)).map(hideFile);
const openable = async (actor, id) => {
  const r = await requests().where('m.id', id).first();
  if (!r) throw new HttpError(404, 'Request not found');
  if (r.reported_by !== actor.id) assertAt(actor, 'maintenance.read', r, 'Request');
  return r;
};
export const getRequest = async (actor, id) => {
  const r = await openable(actor, id);
  const list = await orders().where('w.request_id', id).orderBy('w.created_at');
  return { ...hideFile(r), work_orders: can(actor, 'maintenance.read', { campusId: r.campus_id }) ? list : list.map((w) => only(w, ['id', 'order_number', 'status', 'due_on', 'completion_note'])) };
};
const only = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
export const requestFile = async (actor, id) => {
  const r = await openable(actor, id);
  if (!r.file_id) throw new HttpError(404, 'No file was attached');
  return r.file_id;
};
const lockRequest = async (trx, actor, id) => {
  const r = await lock(trx, 'maintenance_requests', id, 'Request');
  assertAt(actor, 'maintenance.manage', r, 'Request');
  if (!['reported', 'accepted'].includes(r.status)) throw new HttpError(409, `This request is already ${r.status}`);
  return r;
};
export const triage = (actor, id, b) => db.transaction(async (trx) => {
  const r = await lockRequest(trx, actor, id);
  if (b.status === 'declined' && !b.note) throw new HttpError(400, 'Say why this is declined');
  if (b.status === 'declined' && await trx('work_orders').where({ request_id: id }).whereIn('status', ['open', 'in_progress', 'completed']).first('id')) throw new HttpError(409, 'Cancel its work orders first');
  const row = { ...pick(b, ['status', 'priority', 'dueOn']), ...(b.note ? { decision_note: b.note } : {}) };
  if (b.priority && !b.dueOn) row.due_on = addDays(r.created_at.toISOString().slice(0, 10), (await getSetting('maintenance.target_days', trx))[b.priority]);
  if (b.status === 'declined') row.closed_at = trx.fn.now();
  await trx('maintenance_requests').where({ id }).update(row);
  await audit(trx, actor, 'maintenance.triaged', 'maintenance_request', id, { after: b });
  if (b.status) await notify(trx, r.reported_by, 'maintenance_update', `${r.request_number}: ${b.status}`, `${r.title} was ${b.status}.${b.note ? ` ${b.note}` : ''}`);
});
export const cancelRequest = (actor, id) => db.transaction(async (trx) => {
  const r = await lock(trx, 'maintenance_requests', id, 'Request');
  if (r.reported_by !== actor.id) throw new HttpError(404, 'Request not found');
  if (r.status !== 'reported') throw new HttpError(409, 'Work has been planned for this. Ask the facilities office');
  await trx('maintenance_requests').where({ id }).update({ status: 'cancelled', closed_at: trx.fn.now() });
  await audit(trx, actor, 'maintenance.cancelled', 'maintenance_request', id);
});

// ---- Work orders ----

const COST = '(SELECT coalesce(sum(x.amount), 0) FROM work_order_costs x WHERE x.work_order_id = w.id) AS cost';
const orders = (conn = db) => conn('work_orders as w').join('campuses as c', 'c.id', 'w.campus_id').leftJoin('rooms as r', 'r.id', 'w.room_id').leftJoin('assets as a', 'a.id', 'w.asset_id').leftJoin('suppliers as s', 's.id', 'w.supplier_id')
  .leftJoin('users as u', 'u.id', 'w.assigned_to').leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('w.*', 'c.name as campus_name', 'r.name as room_name', 'a.asset_tag', 's.name as supplier_name', conn.raw(`${fullNameSql()} as assigned_to_name, ${COST}, (w.status IN ('open','in_progress') AND w.due_on < ?::date) as overdue`, [today()]));
const assertDoer = async (trx, b) => {
  if (b.assignedTo && b.supplierId) throw new HttpError(400, 'Give the work to a member of staff or a supplier, not both');
  if (b.assignedTo) await assertActiveStaff(trx, b.assignedTo);
  if (b.supplierId && !(await trx('suppliers').where({ id: b.supplierId, is_active: true }).first('id'))) throw new HttpError(404, 'Supplier not found');
  if (b.purchaseOrderId && !(await trx('purchase_orders').where({ id: b.purchaseOrderId }).first('id'))) throw new HttpError(404, 'Purchase order not found');
};
const tellDoer = (trx, actor, w) => (w.assigned_to && w.assigned_to !== actor?.id ? notify(trx, w.assigned_to, 'work_order', `${w.order_number}: ${w.title}`, `${w.instructions ?? w.title}${w.due_on ? `\n\nDue ${w.due_on}.` : ''}`) : null);
export const createOrder = (actor, b) => db.transaction(async (trx) => {
  const r = b.requestId && await lockRequest(trx, actor, b.requestId);
  const where = r ? { campusId: r.campus_id, roomId: r.room_id, assetId: r.asset_id } : only(b, ['campusId', 'roomId', 'assetId']);
  if (!where.campusId) throw new HttpError(400, 'campusId is required without a request');
  assertCan(actor, 'maintenance.manage', { campusId: where.campusId });
  await assertPlace(trx, where);
  if (!r && where.assetId && !(await trx('assets').where({ id: where.assetId, campus_id: where.campusId }).first('id'))) throw new HttpError(404, 'Asset not found at this campus');
  await assertDoer(trx, b);
  const [w] = await trx('work_orders').insert({
    ...pick({ ...b, ...where }, ['requestId', 'campusId', 'roomId', 'assetId', 'instructions', 'assignedTo', 'supplierId', 'purchaseOrderId']), title: b.title ?? r?.title, due_on: b.dueOn ?? r?.due_on ?? null,
    order_number: await nextNumber(trx, 'work_order', thisYear()), created_by: actor.id,
  }).returning('*');
  if (r?.status === 'reported') await trx('maintenance_requests').where({ id: r.id }).update({ status: 'accepted' });
  await audit(trx, actor, 'work_order.created', 'work_order', w.id, { after: { number: w.order_number, requestId: w.request_id } });
  await tellDoer(trx, actor, w);
  return w;
});
const enter = async (trx, actor, id, statuses, { doer = false } = {}) => {
  const w = await lock(trx, 'work_orders', id, 'Work order');
  if (!(doer && w.assigned_to === actor.id)) assertAt(actor, 'maintenance.manage', w, 'Work order');
  if (statuses && !statuses.includes(w.status)) throw new HttpError(409, `This work order is ${words(w.status)}`);
  return w;
};
export const updateOrder = (actor, id, b) => db.transaction(async (trx) => {
  const before = await enter(trx, actor, id, ['open', 'in_progress']);
  await assertDoer(trx, b);
  const row = pick(b, ['title', 'instructions', 'assignedTo', 'supplierId', 'purchaseOrderId', 'dueOn']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  if (row.assigned_to) row.supplier_id = null;
  if (row.supplier_id) row.assigned_to = null;
  const [w] = await trx('work_orders').where({ id }).update(row).returning('*');
  await audit(trx, actor, 'work_order.updated', 'work_order', id, { before, after: w });
  if (w.assigned_to !== before.assigned_to) await tellDoer(trx, actor, w);
  return w;
});
export const startOrder = (actor, id) => db.transaction(async (trx) => {
  const w = await enter(trx, actor, id, ['open'], { doer: true });
  await trx('work_orders').where({ id }).update({ status: 'in_progress', started_at: trx.fn.now() });
  if (w.asset_id) {
    await trx('assets').where({ id: w.asset_id }).whereIn('status', ['in_store', 'in_use']).update({ status: 'repair' });
    await record(trx, actor, w.asset_id, 'repair_started', { workOrder: w.order_number });
  }
  await audit(trx, actor, 'work_order.started', 'work_order', id);
});
export const addEvidence = (actor, id, file, note) => db.transaction(async (trx) => {
  await enter(trx, actor, id, ['open', 'in_progress', 'completed'], { doer: true });
  const { id: fileId } = await saveFile(trx, file, actor.id);
  const [e] = await trx('work_order_evidence').insert({ work_order_id: id, file_id: fileId, note: note ?? null, uploaded_by: actor.id }).returning(['id', 'note', 'created_at']);
  return e;
});
export const evidenceFile = async (actor, id, evidenceId) => {
  await readOrder(actor, id);
  const e = await db('work_order_evidence').where({ id: evidenceId, work_order_id: id }).first('file_id');
  if (!e) throw new HttpError(404, 'File not found');
  return e.file_id;
};
export const completeOrder = (actor, id, { completionNote, noEvidenceReason }) => db.transaction(async (trx) => {
  const w = await enter(trx, actor, id, ['in_progress'], { doer: true });
  if (!noEvidenceReason && !(await trx('work_order_evidence').where({ work_order_id: id }).first('id'))) throw new HttpError(409, 'Add a photo or document of the finished work, or give noEvidenceReason');
  await trx('work_orders').where({ id }).update({ status: 'completed', completed_at: trx.fn.now(), completed_by: actor.id, completion_note: noEvidenceReason ? `${completionNote}\n\nNo evidence attached: ${noEvidenceReason}` : completionNote });
  await audit(trx, actor, 'work_order.completed', 'work_order', id);
  await tellHolders(trx, 'maintenance.manage', { campusId: w.campus_id }, actor.id, 'work_to_check', `${w.order_number} is ready to check`, `${w.title}: ${completionNote}`);
});
// Checked by someone other than the person who did it: a manager, or whoever reported the problem.
export const verifyOrder = (actor, id, { accept, note, assetCondition }) => db.transaction(async (trx) => {
  const w = await lock(trx, 'work_orders', id, 'Work order');
  const r = w.request_id && await trx('maintenance_requests').where({ id: w.request_id }).forUpdate().first();
  if (r?.reported_by !== actor.id) assertAt(actor, 'maintenance.manage', w, 'Work order');
  if (w.status !== 'completed') throw new HttpError(409, `This work order is ${words(w.status)}`);
  if (w.completed_by === actor.id) throw new HttpError(403, 'Someone else must check work you completed');
  if (!accept) {
    if (!note) throw new HttpError(400, 'Say what is still wrong');
    await trx('work_orders').where({ id }).update({ status: 'in_progress', completed_at: null, completed_by: null, completion_note: null, close_note: note });
    await audit(trx, actor, 'work_order.sent_back', 'work_order', id, { after: { note } });
    if (w.assigned_to) await notify(trx, w.assigned_to, 'work_order', `${w.order_number} needs more work`, note);
    return;
  }
  await trx('work_orders').where({ id }).update({ status: 'verified', verified_by: actor.id, verified_at: trx.fn.now(), close_note: note ?? null });
  const { n: cost } = await trx('work_order_costs').where({ work_order_id: id }).sum({ n: 'amount' }).first();
  if (w.asset_id) {
    const condition = assetCondition ?? 'good';
    await trx('assets').where({ id: w.asset_id }).whereNot('status', 'disposed').update({ condition, status: trx.raw("CASE WHEN status <> 'repair' THEN status WHEN custodian_id IS NULL THEN 'in_store' ELSE 'in_use' END") });
    await record(trx, actor, w.asset_id, 'repaired', { workOrder: w.order_number, condition }, cost);
  }
  await audit(trx, actor, 'work_order.verified', 'work_order', id);
  if (r && !(await trx('work_orders').where({ request_id: r.id }).whereIn('status', ['open', 'in_progress', 'completed']).first('id'))) {
    await trx('maintenance_requests').where({ id: r.id }).update({ status: 'done', closed_at: trx.fn.now() });
    await notify(trx, r.reported_by, 'maintenance_update', `${r.request_number} is done`, `${r.title} has been dealt with. Thank you for reporting it.`);
  }
});
export const cancelOrder = (actor, id, reason) => db.transaction(async (trx) => {
  const w = await enter(trx, actor, id, ['open', 'in_progress']);
  await trx('work_orders').where({ id }).update({ status: 'cancelled', close_note: reason });
  if (w.asset_id && w.status === 'in_progress') await trx('assets').where({ id: w.asset_id, status: 'repair' }).update({ status: trx.raw("CASE WHEN custodian_id IS NULL THEN 'in_store' ELSE 'in_use' END") });
  await audit(trx, actor, 'work_order.cancelled', 'work_order', id, { after: { reason } });
});
export const addCost = (actor, id, b) => db.transaction(async (trx) => {
  await enter(trx, actor, id, ['open', 'in_progress', 'completed', 'verified']);
  if (b.payableId) {
    const bill = await find(trx, 'payables', b.payableId, 'Bill');
    if (['rejected', 'voided'].includes(bill.status) || cents(b.amount) > cents(bill.total)) throw new HttpError(409, 'The cost is more than the bill, or the bill was refused');
  }
  const [c] = await trx('work_order_costs').insert({ ...pick(b, ['kind', 'description', 'amount', 'payableId']), work_order_id: id, recorded_by: actor.id }).returning('*');
  await audit(trx, actor, 'work_order.cost_added', 'work_order', id, { after: c });
  return c;
});
export const listOrders = (actor, f) => {
  const q = scopeQuery(orders(), actor, 'maintenance.read', { campusId: 'w.campus_id' });
  for (const [k, col] of Object.entries({ campusId: 'w.campus_id', status: 'w.status', supplierId: 'w.supplier_id', assetId: 'w.asset_id' })) if (f[k]) q.where(col, f[k]);
  if (f.overdue === 'true') q.whereIn('w.status', ['open', 'in_progress']).where('w.due_on', '<', today());
  return paginate(q, f, [{ column: 'w.created_at', order: 'desc' }, 'w.id']);
};
export const myOrders = (actor) => orders().where('w.assigned_to', actor.id).whereIn('w.status', ['open', 'in_progress', 'completed']).orderBy('w.due_on');
const readOrder = async (actor, id) => {
  const w = await orders().where('w.id', id).first();
  if (!w) throw new HttpError(404, 'Work order not found');
  if (w.assigned_to !== actor.id) assertAt(actor, 'maintenance.read', w, 'Work order');
  return w;
};
export const getOrder = async (actor, id) => ({ ...await readOrder(actor, id), costs: await db('work_order_costs').where({ work_order_id: id }).orderBy('created_at'), evidence: await db('work_order_evidence').where({ work_order_id: id }).orderBy('created_at').select('id', 'note', 'uploaded_by', 'created_at') });
registerClearance('Maintenance work', async (c, s) => (await c('work_orders').where({ assigned_to: s.userId }).whereIn('status', ['open', 'in_progress'])).map((w) => `Assigned to ${w.order_number}: ${w.title}`));

// ---- Planned maintenance ----

export const listSchedules = (actor, f) => scopeQuery(db('maintenance_schedules as m'), actor, 'maintenance.read', { campusId: 'm.campus_id' }).modify((q) => { if (f.campusId) q.where('m.campus_id', f.campusId); if (f.all !== 'true') q.where('m.is_active', true); }).orderBy('m.next_due_on').limit(500);
export const saveSchedule = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'maintenance_schedules', id, 'Schedule');
  if (before) assertAt(actor, 'maintenance.manage', before, 'Schedule');
  else assertCan(actor, 'maintenance.manage', { campusId: b.campusId });
  const row = pick(b, ['title', 'instructions', 'roomId', 'assetId', 'every', 'unit', 'nextDueOn', 'leadDays', 'assignedTo', 'supplierId', 'isActive']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const campusId = before?.campus_id ?? b.campusId;
  await assertPlace(trx, { campusId, roomId: row.room_id });
  if (row.asset_id && !(await trx('assets').where({ id: row.asset_id, campus_id: campusId }).first('id'))) throw new HttpError(404, 'Asset not found at this campus');
  await assertDoer(trx, b);
  if (row.assigned_to) row.supplier_id = null;
  if (row.supplier_id) row.assigned_to = null;
  const [s] = before ? await trx('maintenance_schedules').where({ id }).update(row).returning('*') : await trx('maintenance_schedules').insert({ ...row, campus_id: campusId, created_by: actor.id }).returning('*');
  await audit(trx, actor, `maintenance_schedule.${before ? 'updated' : 'created'}`, 'maintenance_schedule', s.id, { before, after: s });
  return s;
});
// The job. One work order for each due date; dates missed while the system was off are not repeated.
export const planScheduledWork = async () => {
  const due = await db('maintenance_schedules').where({ is_active: true }).whereRaw('next_due_on - lead_days <= ?::date', [today()]).pluck('id');
  let n = 0;
  for (const id of due) {
    n += await db.transaction(async (trx) => {
      const s = await trx('maintenance_schedules').where({ id, is_active: true }).whereRaw('next_due_on - lead_days <= ?::date', [today()]).forUpdate().first();
      if (!s) return 0;
      const gone = s.asset_id && await trx('assets').where({ id: s.asset_id }).whereIn('status', ['disposed', 'lost']).first('id');
      if (gone) { await trx('maintenance_schedules').where({ id }).update({ is_active: false }); return 0; }
      const [w] = await trx('work_orders').insert({
        schedule_id: id, campus_id: s.campus_id, room_id: s.room_id, asset_id: s.asset_id, title: s.title, instructions: s.instructions, assigned_to: s.assigned_to, supplier_id: s.supplier_id, due_on: s.next_due_on,
        order_number: await nextNumber(trx, 'work_order', thisYear()),
      }).onConflict().ignore().returning('*');
      await trx.raw(`UPDATE maintenance_schedules SET next_due_on = (SELECT min(d)::date FROM generate_series(next_due_on + every * ('1 ' || unit)::interval, greatest(next_due_on, ?::date) + (every + 1) * ('1 ' || unit)::interval, every * ('1 ' || unit)::interval) d WHERE d > ?::date) WHERE id = ?`, [today(), today(), id]);
      if (!w) return 0;
      await audit(trx, null, 'work_order.planned', 'work_order', w.id, { after: { scheduleId: id } });
      await tellDoer(trx, null, w);
      return 1;
    });
  }
  return n;
};
export const costReport = async (actor, { from = `${thisYear()}-01-01`, to = today() }) => {
  const rows = await scopeQuery(db('work_orders as w').join('campuses as c', 'c.id', 'w.campus_id').join('work_order_costs as x', 'x.work_order_id', 'w.id'), actor, 'maintenance.read', { campusId: 'w.campus_id' })
    .whereRaw('x.created_at::date BETWEEN ? AND ?', [from, to]).groupBy('c.id', 'x.kind').orderBy('c.name').select('c.id as campus_id', 'c.name as campus_name', 'x.kind').sum({ amount: 'x.amount' }).countDistinct({ work_orders: 'w.id' });
  return { from, to, rows };
};

// ---- Incidents ----

// The details reach only the reporter and those who investigate. Messages and the audit trail carry the number, not the story.
export const reportIncident = (actor, b, file) => db.transaction(async (trx) => {
  assertReporter(actor);
  await assertPlace(trx, b);
  if (new Date(b.occurredAt) > new Date()) throw new HttpError(400, 'occurredAt cannot be in the future');
  const [i] = await trx('incidents').insert({
    ...pick(b, ['campusId', 'place', 'occurredAt', 'kind', 'severity', 'description', 'peopleInvolved', 'immediateAction']), incident_number: await nextNumber(trx, 'incident', thisYear()), reported_by: actor.id,
    file_id: file ? (await saveFile(trx, file, actor.id)).id : null,
  }).returning('*');
  await audit(trx, actor, 'incident.reported', 'incident', i.id, { after: { number: i.incident_number, severity: i.severity } });
  await tellHolders(trx, 'incidents.manage', { campusId: i.campus_id }, actor.id, 'incident_reported', `${i.incident_number}: ${i.severity} incident`, 'A new incident report needs your attention. Sign in to read it.');
  return hideFile(i);
});
const enterIncident = async (conn, actor, id, { change = false } = {}) => {
  const i = change ? await lock(conn, 'incidents', id, 'Incident') : await find(conn, 'incidents', id, 'Incident');
  const investigates = can(actor, 'incidents.manage', { campusId: i.campus_id }) || i.investigator_id === actor.id;
  if (!investigates && (change || i.reported_by !== actor.id)) throw new HttpError(404, 'Incident not found');
  return { i, investigates };
};
export const getIncident = async (actor, id) => {
  const { i, investigates } = await enterIncident(db, actor, id);
  if (investigates) { await audit(db, actor, 'incident.opened', 'incident', id); return hideFile(i); }
  const { findings, corrective_action, investigator_id, ...own } = i;
  return hideFile(own);
};
export const incidentFile = async (actor, id) => {
  const { i } = await enterIncident(db, actor, id);
  if (!i.file_id) throw new HttpError(404, 'No file was attached');
  return i.file_id;
};
export const listIncidents = async (actor, f) => {
  const q = scopeQuery(db('incidents as i'), actor, 'incidents.manage', { campusId: 'i.campus_id' }).select('i.id', 'i.incident_number', 'i.campus_id', 'i.place', 'i.occurred_at', 'i.kind', 'i.severity', 'i.status', 'i.investigator_id', 'i.created_at');
  for (const k of ['status', 'severity', 'kind']) if (f[k]) q.where(`i.${k}`, f[k]);
  if (f.campusId) q.where('i.campus_id', f.campusId);
  return paginate(q, f, [{ column: 'i.occurred_at', order: 'desc' }, 'i.id']);
};
export const myIncidents = (actor) => db('incidents').where({ reported_by: actor.id }).orWhere((q) => q.where({ investigator_id: actor.id }).whereNot('status', 'closed')).orderBy('created_at', 'desc').select('id', 'incident_number', 'kind', 'severity', 'status', 'occurred_at');
export const updateIncident = (actor, id, b) => db.transaction(async (trx) => {
  const { i } = await enterIncident(trx, actor, id, { change: true });
  if (i.status === 'closed') throw new HttpError(409, 'This incident is closed');
  const row = pick(b, ['investigatorId', 'findings', 'correctiveAction', 'severity', 'maintenanceRequestId']);
  if (row.investigator_id) {
    assertCan(actor, 'incidents.manage', { campusId: i.campus_id });
    await assertActiveStaff(trx, row.investigator_id);
    if (row.investigator_id !== i.investigator_id) await notify(trx, row.investigator_id, 'incident_assigned', `${i.incident_number}: please investigate`, 'An incident has been given to you to investigate. Sign in to read it.');
  }
  await trx('incidents').where({ id }).update({ ...row, status: 'investigating' });
  if (b.close) {
    const now = await trx('incidents').where({ id }).first();
    if (!now.findings || !now.corrective_action) throw new HttpError(409, 'Record the findings and the corrective action before closing');
    await trx('incidents').where({ id }).update({ status: 'closed', closed_by: actor.id, closed_at: trx.fn.now() });
  }
  await audit(trx, actor, b.close ? 'incident.closed' : 'incident.updated', 'incident', id, { after: { fields: Object.keys(row) } });
});
