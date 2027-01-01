// Reminders that must go out once, and alerts before something expires.
import db from '../config/db.js';
import { can, loadGrants } from './access.service.js';
import { notify, notifyPerson } from './notification.service.js';
import { getSetting } from './settings.service.js';
import { addDays, today } from '../finance/common.js';

// Runs `send` only the first time this occasion comes up for this record.
export const once = async (trx, kind, entityId, occasion, send) => {
  const { rowCount } = await trx.raw('INSERT INTO reminders_sent (kind, entity_id, occasion) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [kind, entityId, occasion]);
  if (!rowCount) return 0;
  await send();
  return 1;
};

// Active users holding a permission that covers this campus and department.
export const holdersOf = async (conn, permission, scope = {}) => {
  const ids = await conn('user_roles as ur').join('role_permissions as rp', 'rp.role_code', 'ur.role_code').join('users as u', 'u.id', 'ur.user_id')
    .where({ 'rp.permission_code': permission, 'u.status': 'active' }).whereNull('ur.revoked_at').distinct('u.id').pluck('u.id');
  const holders = [];
  for (const id of ids) if (can({ grants: await loadGrants(id, conn) }, permission, scope)) holders.push(id);
  return holders;
};
export const tellHolders = async (trx, permission, scope, except, ...message) => {
  for (const id of await holdersOf(trx, permission, scope)) if (id !== except) await notify(trx, id, ...message);
};

// Each source: { rows(conn, until) -> [{ id, title, expires_on, campus_id, department_id, person_id? }], permission, personMessage? }
const sources = {};
export const registerExpiry = (kind, source) => { sources[kind] = source; };

export const expiring = async (conn, kinds, days) => {
  const list = [];
  for (const kind of kinds) for (const r of await sources[kind].rows(conn, addDays(today(), days))) list.push({ kind, ...r, days_left: daysLeft(r.expires_on) });
  return list.sort((a, b) => a.days_left - b.days_left);
};
const daysLeft = (date) => Math.round((Date.parse(date) - Date.parse(today())) / 86_400_000);

export const sendExpiryAlerts = async () => {
  const marks = [...await getSetting('hr.expiry_alert_days')].sort((a, b) => a - b);
  if (!marks.length) return 0;
  let sent = 0;
  for (const [kind, source] of Object.entries(sources)) {
    for (const r of await source.rows(db, addDays(today(), marks.at(-1)))) {
      const left = daysLeft(r.expires_on);
      const mark = marks.find((m) => left <= m);
      const words = left < 0 ? `ended on ${r.expires_on}` : left === 0 ? 'ends today' : `ends on ${r.expires_on}`;
      sent += await db.transaction((trx) => once(trx, kind, r.id, `${r.expires_on}:${mark}`, async () => {
        await tellHolders(trx, source.permission, { campusId: r.campus_id, departmentId: r.department_id }, null, 'expiry_alert', `${r.title} ${words}`, `${r.title} ${words}. Sign in to renew or close it.`);
        if (r.person_id) await notifyPerson(trx, r.person_id, 'expiry_alert', `Your ${source.personMessage} ${words}`, `Your ${source.personMessage} ${words}. Please speak to HR.`);
      }));
    }
  }
  return sent;
};
