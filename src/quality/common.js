// Shared by the quality module, and the reminders its job sends.
import db from '../config/db.js';
import { addDays, fullNameSql, today } from '../finance/common.js';
import { scopeQuery } from '../services/access.service.js';
import { notify } from '../services/notification.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';

// For tables that carry a programme and a campus. `t` is the table alias; the programme is joined as pr.
export const withProgramme = (q, t) => q.leftJoin('programmes as pr', 'pr.id', `${t}.programme_id`).leftJoin('campuses as cm', 'cm.id', `${t}.campus_id`);
export const limit = (q, actor, t, permission = 'quality.read') => scopeQuery(q, actor, permission, { campusId: `${t}.campus_id`, programmeId: `${t}.programme_id`, departmentId: 'pr.department_id' });
export const userName = (column) => db.raw(`(SELECT ${fullNameSql('zz')} FROM users uu JOIN persons zz ON zz.id = uu.person_id WHERE uu.id = ${column})`);
export const assertStaff = async (conn, id, what) => {
  if (!(await conn('users').where({ id, status: 'active' }).whereIn('portal_role', ['super_admin', 'admin', 'lecturer']).first('id'))) throw new HttpError(400, `${what} must be an active member of staff`);
};

// Each thing gives one reminder, and each missed deadline one notice.
export const sendQualityReminders = () => db.transaction(async (trx) => {
  const until = addDays(today(), await getSetting('quality.remind_days', trx));
  const stamp = { now: trx.fn.now() };
  const policies = await trx('policy_versions as v').join('policies_in_force as p', 'p.version_id', 'v.id').whereNull('v.reminded_at').where('v.review_on', '<=', until).select('v.id', 'v.review_on', 'p.title', 'p.owner_id');
  for (const p of policies) {
    await trx('policy_versions').where({ id: p.id }).update({ reminded_at: stamp.now });
    await notify(trx, p.owner_id, 'policy_review_due', 'A policy needs its review', `The policy "${p.title}" must be reviewed by ${p.review_on}.`);
  }
  const evidence = await trx('evidence_items').whereNull('archived_at').whereNull('reminded_at').where('expires_on', '<=', until).forUpdate().skipLocked().select('id', 'title', 'expires_on', 'created_by');
  for (const e of evidence) {
    await trx('evidence_items').where({ id: e.id }).update({ reminded_at: stamp.now });
    await notify(trx, e.created_by, 'evidence_expiring', 'Evidence needs replacing', `"${e.title}" expires on ${e.expires_on}. Upload its replacement.`);
  }
  const actions = await trx('quality_actions').whereNot('status', 'closed').where((q) => q.where((w) => w.whereNull('reminded_at').where('due_on', '<=', until)).orWhere((w) => w.whereNull('overdue_notified_at').where('due_on', '<', today()))).forUpdate().skipLocked();
  for (const a of actions) {
    const late = a.due_on < today();
    await trx('quality_actions').where({ id: a.id }).update({ reminded_at: stamp.now, ...(late ? { overdue_notified_at: stamp.now } : {}) });
    for (const to of new Set(late ? [a.owner_id, a.created_by] : [a.owner_id])) await notify(trx, to, late ? 'quality_action_overdue' : 'quality_action_due', `Quality action ${a.reference} ${late ? 'is overdue' : 'is due soon'}`, `${a.action}\n\nDeadline: ${a.due_on}.`);
  }
  return policies.length + evidence.length + actions.length;
});
