// Joining and leaving: checklists, what still has to be returned, and taking access away.
import db from '../config/db.js';
import { find, fullNameSql, lock, today } from '../finance/common.js';
import { assertCan, can, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { notify } from '../services/notification.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import logger from '../utils/logger.js';
import { dropLeave } from './leave.js';
import { STAFF_SCOPE, enter, enterToChange, loadStaff, revokeGrants, scopeOfStaff, staffQuery } from './staff.js';

// ---- Access ----

// Ends roles, sessions, unused codes and role requests, and suspends the account, in one step.
export const endAccess = async (trx, actor, userId, reason) => {
  const grants = await trx('user_roles').where({ user_id: userId }).whereNull('revoked_at').forUpdate();
  await revokeGrants(trx, actor, userId, grants);
  await trx('users').where({ id: userId }).update({ status: 'suspended' });
  await trx('user_tokens').where({ user_id: userId }).whereNull('used_at').update({ used_at: trx.fn.now() });
  await trx('approval_requests').where({ kind: 'role.grant', entity_id: userId, status: 'pending' }).update({ status: 'cancelled', decided_by: actor.id, decided_at: trx.fn.now(), decision_note: 'Access ended' });
  const roles = grants.map((g) => g.role_code);
  await audit(trx, actor, 'staff.access_ended', 'user', userId, { after: { rolesRevoked: roles, reason } });
  return { rolesRevoked: roles };
};
export const revokeAccess = (actor, userId, reason) => db.transaction(async (trx) => {
  await enterToChange(trx, actor, userId, 'hr.revoke_access');
  const result = await endAccess(trx, actor, userId, reason);
  await trx('staff_checklists').where({ user_id: userId, kind: 'offboarding' }).whereNull('completed_at').whereNull('cancelled_at').whereNull('access_ended_at').update({ access_ended_at: trx.fn.now() });
  return result;
});
// The job: access ends after the last working day without anyone having to remember.
export const endDueAccess = async () => {
  const due = await db('staff_checklists').where({ kind: 'offboarding' }).whereNull('access_ended_at').whereNull('cancelled_at').where('last_working_day', '<', today());
  let n = 0;
  for (const c of due) {
    try {
      await db.transaction(async (trx) => {
        await endAccess(trx, { id: c.created_by }, c.user_id, `Last working day was ${c.last_working_day}`);
        await trx('staff_checklists').where({ id: c.id }).update({ access_ended_at: trx.fn.now() });
      });
      n += 1;
    } catch (err) { logger.error(`Could not end access for user ${c.user_id}: ${err.message}`); process.exitCode = 1; }
  }
  return n;
};

// ---- What someone leaving still holds ----

// Other modules add their own: registerClearance('library books', (conn, { userId, personId }) => [text, ...])
const clearance = {};
export const registerClearance = (name, read) => { clearance[name] = read; };
registerClearance('Classes', async (c, s) => (await c('teaching_allocations as a').join('subjects as x', 'x.id', 'a.subject_id').where('a.lecturer_id', s.userId).whereNull('a.ended_at').pluck('x.name')).map((n) => `Teaches ${n}`));
registerClearance('Staff they manage', async (c, s) => (await staffQuery(c).where('sp.line_manager_id', s.userId).whereNot('sp.employment_status', 'left').select(c.raw(`${fullNameSql()} as name`))).map((r) => `Line manager of ${r.name}`));
const outstanding = async (conn, s) => {
  const list = [];
  for (const [area, read] of Object.entries(clearance)) for (const item of await read(conn, { userId: s.id, personId: s.person_id })) list.push({ area, item });
  return list;
};

// ---- Checklists ----

const start = async (trx, actor, s, kind, extra, tasks) => {
  if (await trx('staff_checklists').where({ user_id: s.id }).whereNull('completed_at').whereNull('cancelled_at').first('id')) throw new HttpError(409, 'This person already has an open checklist');
  const [c] = await trx('staff_checklists').insert({ user_id: s.id, kind, created_by: actor.id, ...extra }).returning('*');
  const list = tasks ?? (await getSetting(`hr.${kind}_tasks`, trx)).map((title) => ({ title }));
  await addTasks(trx, s, c.id, list);
  await audit(trx, actor, `staff.${kind}_started`, 'user', s.id, { after: { checklistId: c.id } });
  return c;
};
const addTasks = async (trx, s, checklistId, tasks) => {
  const { n } = await trx('staff_checklist_tasks').where({ checklist_id: checklistId }).max({ n: 'position' }).first();
  for (const t of tasks) if (t.assignedTo) await loadStaff(trx, t.assignedTo);
  if (tasks.length) await trx('staff_checklist_tasks').insert(tasks.map((t, i) => ({ checklist_id: checklistId, position: (n ?? 0) + i + 1, title: t.title, assigned_to: t.assignedTo ?? null, due_on: t.dueOn ?? null })));
  for (const t of tasks) if (t.assignedTo) await notify(trx, t.assignedTo, 'staff_task', 'A staff task for you', `${t.title}, for ${s.full_name}.${t.dueOn ? ` Due ${t.dueOn}.` : ''}`);
};
// Also the way back in for someone who left: the account itself is then reactivated by a System Owner.
export const startOnboarding = (actor, userId, { tasks }) => db.transaction(async (trx) => {
  const s = await enterToChange(trx, actor, userId);
  if (s.employment_status === 'left') await trx('staff_profiles').where({ user_id: userId }).update({ employment_status: 'active', left_on: null, date_of_joining: today() });
  const c = await start(trx, actor, s, 'onboarding', {}, tasks);
  return view(trx, c.id);
});
export const startOffboarding = (actor, userId, b) => db.transaction(async (trx) => {
  const s = await enterToChange(trx, actor, userId);
  if (s.employment_status !== 'active') throw new HttpError(409, `This person is already ${s.employment_status === 'left' ? 'gone' : 'leaving'}`);
  const c = await start(trx, actor, s, 'offboarding', { last_working_day: b.lastWorkingDay, reason: b.reason }, b.tasks);
  await trx('staff_profiles').where({ user_id: userId }).update({ employment_status: 'leaving' });
  if (b.endAccessNow || b.lastWorkingDay < today()) {
    assertCan(actor, 'hr.revoke_access', scopeOfStaff(s));
    await endAccess(trx, actor, userId, 'Offboarding');
    await trx('staff_checklists').where({ id: c.id }).update({ access_ended_at: trx.fn.now() });
  }
  return view(trx, c.id);
});
const view = async (conn, id) => {
  const c = await find(conn, 'staff_checklists', id, 'Checklist');
  const s = await loadStaff(conn, c.user_id);
  const tasks = await conn('staff_checklist_tasks').where({ checklist_id: id }).orderBy('position');
  const open = !c.completed_at && !c.cancelled_at;
  return { ...c, staff_name: s.full_name, tasks, outstanding: c.kind === 'offboarding' && open ? await outstanding(conn, s) : [] };
};
export const getChecklist = async (actor, id) => {
  const c = await find(db, 'staff_checklists', id, 'Checklist');
  await enter(db, actor, 'hr.read', c.user_id);
  return view(db, id);
};
export const listChecklists = (actor, f) => scopeQuery(staffQuery().join('staff_checklists as k', 'k.user_id', 'u.id'), actor, 'hr.read', STAFF_SCOPE)
  .modify((q) => { if (f.kind) q.where('k.kind', f.kind); if (f.open !== 'false') q.whereNull('k.completed_at').whereNull('k.cancelled_at'); }).orderBy('k.created_at', 'desc').limit(500)
  .select('k.*', db.raw(`${fullNameSql()} as staff_name, (SELECT count(*) FROM staff_checklist_tasks t WHERE t.checklist_id = k.id) as tasks, (SELECT count(*) FROM staff_checklist_tasks t WHERE t.checklist_id = k.id AND t.outcome IS NULL) as tasks_open`));
export const addChecklistTask = (actor, id, task) => db.transaction(async (trx) => {
  const c = await openChecklist(trx, id);
  await addTasks(trx, await enterToChange(trx, actor, c.user_id), id, [task]);
  return view(trx, id);
});
const openChecklist = async (trx, id) => {
  const c = await lock(trx, 'staff_checklists', id, 'Checklist');
  if (c.completed_at || c.cancelled_at) throw new HttpError(409, 'This checklist is closed');
  return c;
};
// HR, or the person the task was given to.
export const closeTask = (actor, id, { outcome, note }) => db.transaction(async (trx) => {
  const t = await lock(trx, 'staff_checklist_tasks', id, 'Task');
  const c = await openChecklist(trx, t.checklist_id);
  const s = await loadStaff(trx, c.user_id);
  if (c.user_id === actor.id || (t.assigned_to !== actor.id && !can(actor, 'hr.manage', scopeOfStaff(s)))) throw new HttpError(404, 'Task not found');
  if (outcome === 'not_needed' && !note) throw new HttpError(400, 'Say why this is not needed');
  await trx('staff_checklist_tasks').where({ id }).update({ outcome, note: note ?? null, closed_by: actor.id, closed_at: trx.fn.now() });
  await audit(trx, actor, 'staff_task.closed', 'staff_checklist', c.id, { after: { title: t.title, outcome } });
});
export const myTasks = (actor) => db('staff_checklist_tasks as t').join('staff_checklists as k', 'k.id', 't.checklist_id').join('users as u', 'u.id', 'k.user_id').join('persons as p', 'p.id', 'u.person_id')
  .where('t.assigned_to', actor.id).whereNull('t.outcome').whereNull('k.completed_at').whereNull('k.cancelled_at').orderBy('t.due_on').select('t.id', 't.title', 't.due_on', 'k.kind', db.raw(`${fullNameSql()} as staff_name`));

export const completeChecklist = (actor, id, { overrideReason }) => db.transaction(async (trx) => {
  const c = await openChecklist(trx, id);
  const s = await enterToChange(trx, actor, c.user_id);
  const open = await trx('staff_checklist_tasks').where({ checklist_id: id }).whereNull('outcome').pluck('title');
  if (open.length) throw new HttpError(409, `Still open: ${open.join(', ')}`);
  if (c.kind === 'offboarding') {
    const left = await outstanding(trx, s);
    if (left.length && !overrideReason) throw new HttpError(409, 'This person still holds College property or duties. Settle them, or give overrideReason', left.map((x) => ({ type: x.area, message: x.item })));
    if (!c.access_ended_at) {
      assertCan(actor, 'hr.revoke_access', scopeOfStaff(s));
      await endAccess(trx, actor, c.user_id, 'Offboarding completed');
    }
    for (const l of await trx('leave_requests').where({ user_id: c.user_id }).whereIn('status', ['awaiting_approval', 'approved']).where('starts_on', '>', c.last_working_day)) await dropLeave(trx, actor, l);
    await trx('staff_contracts').where({ user_id: c.user_id, status: 'approved' }).where('starts_on', '<=', c.last_working_day).update({ status: 'ended', ended_on: trx.raw('least(coalesce(ends_on, ?::date), ?::date)', [c.last_working_day, c.last_working_day]), end_reason: 'Left the College' });
    await trx('staff_contracts').where({ user_id: c.user_id, status: 'approved' }).update({ status: 'cancelled' });
    await trx('staff_profiles').where({ user_id: c.user_id }).update({ employment_status: 'left', left_on: c.last_working_day });
    await audit(trx, actor, 'staff.left', 'user', c.user_id, { after: { lastWorkingDay: c.last_working_day, overrideReason, outstanding: left } });
  } else await audit(trx, actor, 'staff.onboarded', 'user', c.user_id);
  await trx('staff_checklists').where({ id }).update({ completed_at: trx.fn.now(), ...(c.kind === 'offboarding' && !c.access_ended_at ? { access_ended_at: trx.fn.now() } : {}) });
  return view(trx, id);
});
export const cancelChecklist = (actor, id) => db.transaction(async (trx) => {
  const c = await openChecklist(trx, id);
  await enterToChange(trx, actor, c.user_id);
  await trx('staff_checklists').where({ id }).update({ cancelled_at: trx.fn.now() });
  if (c.kind === 'offboarding') await trx('staff_profiles').where({ user_id: c.user_id }).update({ employment_status: 'active' });
  await audit(trx, actor, `staff.${c.kind}_cancelled`, 'user', c.user_id);
  return { accessEnded: Boolean(c.access_ended_at) };
});
