// Leave. The reason for an absence stays in the request: approvals, messages, audit and the timetable carry dates only.
import db from '../config/db.js';
import { addDays, fullNameSql, lock, thisYear, today } from '../finance/common.js';
import { can, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify } from '../services/notification.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { STAFF_SCOPE, enter, enterToChange, loadStaff, scopeOfStaff, staffQuery } from './staff.js';

const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

// Working days between two dates for someone at this campus. `closed` is the campus's closure days.
export const workingDays = (from, to, weekdays, closed) => {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (weekdays.includes(weekday(d)) && !closed.some((c) => c.starts_on <= d && c.ends_on >= d)) n += 1;
  return n;
};
export const closedDays = (conn, campusId, from, to) => conn('closure_days').where('starts_on', '<=', to).where('ends_on', '>=', from)
  .where((q) => { q.whereNull('campus_id'); if (campusId) q.orWhere({ campus_id: campusId }); });

// ---- Types and balances ----

export const listTypes = () => db('leave_types').orderBy('name');
export const saveType = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'leave_types', id, 'Leave type');
  const row = pick(b, ['name', 'daysPerYear', 'isPaid', 'needsDocument', 'needsNotice', 'isActive']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [t] = id ? await trx('leave_types').where({ id }).update(row).returning('*') : await trx('leave_types').insert(row).returning('*');
  await audit(trx, actor, `leave_type.${id ? 'updated' : 'created'}`, 'leave_type', t.id, { before, after: t });
  return t;
});
export const setEntitlement = (actor, userId, b) => db.transaction(async (trx) => {
  await enterToChange(trx, actor, userId);
  if (!(await trx('leave_types').where({ id: b.leaveTypeId }).first('id'))) throw new HttpError(404, 'Leave type not found');
  await trx('leave_entitlements').insert({ ...pick(b, ['leaveTypeId', 'year', 'days', 'note']), user_id: userId, set_by: actor.id }).onConflict(['user_id', 'leave_type_id', 'year']).merge();
  await audit(trx, actor, 'leave_entitlement.set', 'user', userId, { after: pick(b, ['year', 'days']) });
  return balancesOf(trx, userId, b.year);
});
// `left` is null where no entitlement is set.
const balancesOf = async (conn, userId, year) => (await conn('leave_types as t').leftJoin('leave_entitlements as e', (j) => j.on('e.leave_type_id', 't.id').andOn('e.user_id', conn.raw('?', [userId])).andOn('e.year', conn.raw('?', [year])))
  .leftJoin('leave_requests as l', (j) => j.on('l.leave_type_id', 't.id').andOn('l.user_id', conn.raw('?', [userId])).andOn(conn.raw("date_part('year', l.starts_on) = ?", [year])))
  .where('t.is_active', true).groupBy('t.id', 'e.days').orderBy('t.name')
  .select('t.id as leave_type_id', 't.name', 't.is_paid', 't.needs_document', conn.raw(`coalesce(e.days, t.days_per_year) as entitled,
    coalesce(sum(l.days) FILTER (WHERE l.status = 'approved'), 0) as taken, coalesce(sum(l.days) FILTER (WHERE l.status = 'awaiting_approval'), 0) as waiting`)))
  .map((r) => ({ ...r, left: r.entitled === null ? null : r.entitled - r.taken - r.waiting }));
export const balances = async (actor, userId, { year }) => {
  if (userId !== actor.id) await enter(db, actor, 'hr.read', userId);
  return balancesOf(db, userId, Number(year ?? thisYear()));
};

// ---- Requests ----

export const requestLeave = (actor, userId, b, file) => db.transaction(async (trx) => {
  const s = userId === actor.id ? await loadStaff(trx, userId) : await enterToChange(trx, actor, userId);
  await trx('staff_profiles').where({ user_id: userId }).forUpdate().first('user_id'); // one at a time, so a balance cannot be used twice
  if (s.employment_status === 'left') throw new HttpError(409, 'This person has left');
  const type = await trx('leave_types').where({ id: b.leaveTypeId, is_active: true }).first();
  if (!type) throw new HttpError(404, 'Leave type not found');
  if (b.endsOn < b.startsOn) throw new HttpError(400, 'The end must not be before the start');
  if (b.startsOn.slice(0, 4) !== b.endsOn.slice(0, 4)) throw new HttpError(400, 'Make one request for each year');
  if (b.halfDay && b.startsOn !== b.endsOn) throw new HttpError(400, 'A half day starts and ends on the same date');
  if (type.needs_document && !file) throw new HttpError(400, `${type.name} needs a supporting document`);
  const notice = await getSetting('leave.minimum_notice_days', trx);
  if (userId === actor.id && type.needs_notice && b.startsOn < addDays(today(), notice)) throw new HttpError(409, `${type.name} needs ${notice} days of notice. Ask HR to enter it if that is not possible`);
  const days = b.halfDay ? 0.5 : workingDays(b.startsOn, b.endsOn, await getSetting('leave.working_days', trx), await closedDays(trx, s.campus_id, b.startsOn, b.endsOn));
  if (!days || (b.halfDay && !workingDays(b.startsOn, b.endsOn, await getSetting('leave.working_days', trx), []))) throw new HttpError(400, 'There is no working day in these dates');
  const balance = (await balancesOf(trx, userId, Number(b.startsOn.slice(0, 4)))).find((x) => x.leave_type_id === type.id);
  if (balance.left !== null && days > balance.left) throw new HttpError(409, `This is ${days} days and ${balance.left} are left`);
  const [l] = await trx('leave_requests').insert({
    ...pick(b, ['leaveTypeId', 'startsOn', 'endsOn', 'halfDay', 'reason', 'coverNote']), leave_number: await nextNumber(trx, 'leave', thisYear()), user_id: userId, days, created_by: actor.id,
    file_id: file ? (await saveFile(trx, file, actor.id)).id : null,
  }).returning('*').catch((err) => { throw err.code === '23P01' ? new HttpError(409, 'There is already a leave request for some of these days') : err; });
  await requestApproval(trx, actor, { kind: 'staff.leave', entityType: 'leave_request', entityId: l.id, payload: { number: l.leave_number }, reason: `${s.full_name}: ${days} days from ${l.starts_on} to ${l.ends_on}`, scope: scopeOfStaff(s) });
  return shown(l);
});
const shown = ({ file_id, absence_id, ...l }) => ({ ...l, has_file: Boolean(file_id) });

const periodOf = (l) => ({ starts_at: `${l.starts_on}T${l.half_day === 'afternoon' ? '12' : '00'}:00:00Z`, ends_at: l.half_day === 'morning' ? `${l.ends_on}T12:00:00Z` : `${addDays(l.ends_on, 1)}T00:00:00Z` });
const sessionsIn = (conn, l) => { const p = periodOf(l); return conn('class_sessions').where({ lecturer_id: l.user_id, status: 'scheduled' }).where('starts_at', '<', p.ends_at).where('ends_at', '>', p.starts_at); };

registerApproval('staff.leave', {
  permission: 'approve.leave',
  apply: async (trx, r, actor) => {
    const l = await lock(trx, 'leave_requests', r.entity_id, 'Leave request');
    if (l.user_id === actor.id) throw new HttpError(403, 'Someone else must approve your leave');
    const lecturer = await trx('users').where({ id: l.user_id, portal_role: 'lecturer' }).first('id');
    // The timetable then refuses to schedule them on these days.
    const [absence] = lecturer ? await trx('lecturer_absences').insert({ lecturer_id: l.user_id, ...periodOf(l), created_by: actor.id }).returning('id') : [];
    await trx('leave_requests').where({ id: l.id }).update({ status: 'approved', approval_id: r.id, absence_id: absence?.id ?? null });
    if (r.requested_by !== l.user_id) await notify(trx, l.user_id, 'leave_approved', 'Leave approved', `Your leave from ${l.starts_on} to ${l.ends_on} is approved.`);
    await audit(trx, actor, 'leave.approved', 'leave_request', l.id);
  },
  reject: (trx, r) => trx('leave_requests').where({ id: r.entity_id }).update({ status: r.status === 'rejected' ? 'rejected' : 'cancelled' }),
});
export const cancelLeave = (actor, id) => db.transaction(async (trx) => {
  const l = await lock(trx, 'leave_requests', id, 'Leave request');
  if (l.user_id !== actor.id) await enter(trx, actor, 'hr.manage', l.user_id);
  else if (l.status === 'approved' && l.starts_on <= today()) throw new HttpError(409, 'This leave has started. Ask HR to change it');
  await dropLeave(trx, actor, l);
});
export const dropLeave = async (trx, actor, l) => {
  if (!['awaiting_approval', 'approved'].includes(l.status)) throw new HttpError(409, `This leave is already ${l.status}`);
  await trx('leave_requests').where({ id: l.id }).update({ status: 'cancelled' });
  if (l.absence_id) await trx('lecturer_absences').where({ id: l.absence_id }).del();
  await trx('approval_requests').where({ kind: 'staff.leave', entity_id: l.id, status: 'pending' }).update({ status: 'cancelled', decided_by: actor.id, decided_at: trx.fn.now() });
  await audit(trx, actor, 'leave.cancelled', 'leave_request', l.id);
};

const leaves = (conn = db) => staffQuery(conn).join('leave_requests as l', 'l.user_id', 'u.id').join('leave_types as t', 't.id', 'l.leave_type_id').select('l.*', 't.name as leave_type', conn.raw(`${fullNameSql()} as staff_name`));
const visible = (q, actor) => q.where((w) => w.where((a) => scopeQuery(a, actor, 'hr.read', STAFF_SCOPE)).orWhere((a) => scopeQuery(a, actor, 'approve.leave', STAFF_SCOPE)));
export const listLeave = async (actor, f) => {
  const q = visible(leaves(), actor);
  for (const [k, col] of Object.entries({ status: 'l.status', userId: 'l.user_id', campusId: 'sp.campus_id', departmentId: 'sp.department_id' })) if (f[k]) q.where(col, f[k]);
  if (f.from) q.where('l.ends_on', '>=', f.from);
  if (f.to) q.where('l.starts_on', '<=', f.to);
  const page = await paginate(q, f, [{ column: 'l.starts_on', order: 'desc' }, 'l.id']);
  return { ...page, data: page.data.map(shown) };
};
export const myLeave = async (actor) => (await leaves().where('l.user_id', actor.id).orderBy('l.starts_on', 'desc')).map(shown);
export const getLeave = async (actor, id) => {
  const l = await leaves().where('l.id', id).where((w) => w.where('l.user_id', actor.id).orWhere((a) => visible(a, actor))).first();
  if (!l) throw new HttpError(404, 'Leave request not found');
  const approval = await db('approval_requests').where({ kind: 'staff.leave', entity_id: id }).first('id');
  return {
    ...shown(l), approval_request_id: approval?.id, balance: (await balancesOf(db, l.user_id, Number(l.starts_on.slice(0, 4)))).find((x) => x.leave_type_id === l.leave_type_id) ?? null,
    classes_affected: (await sessionsIn(db, l).count({ n: '*' }).first()).n,
  };
};
// Certificates are medical papers, so an approver sees that one exists but only HR opens it.
export const leaveFile = async (actor, id) => {
  const l = await db('leave_requests').where({ id }).first();
  if (l && l.user_id !== actor.id) await enter(db, actor, 'hr.documents', l.user_id);
  if (!l?.file_id) throw new HttpError(404, 'File not found');
  await audit(db, actor, 'leave.document_opened', 'leave_request', id);
  return l.file_id;
};
// Who is away. No type and no reason.
export const leaveCalendar = (actor, { from = today(), to = addDays(today(), 30), campusId }) => visible(leaves().clearSelect(), actor).where('l.status', 'approved').where('l.ends_on', '>=', from).where('l.starts_on', '<=', to)
  .modify((q) => { if (campusId) q.where('sp.campus_id', campusId); }).orderBy('l.starts_on').limit(1000)
  .select('l.id', 'l.user_id', 'l.starts_on', 'l.ends_on', 'l.half_day', db.raw(`${fullNameSql()} as staff_name, coalesce(d.name, sp.department) as department_name`));
