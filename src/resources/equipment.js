// Booking projectors, cameras and the like. The pools are the timetable's own, so a class and a booking can never use the same item.
import db from '../config/db.js';
import { fullNameSql, lock } from '../finance/common.js';
import { registerClearance } from '../hr/lifecycle.js';
import { can, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { notify } from '../services/notification.service.js';
import { tellHolders } from '../services/reminder.service.js';
import { getSetting } from '../services/settings.service.js';
import { when } from '../services/subjectAccess.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { record } from './assets.js';
import { assertAt, isStaff } from './common.js';
import { openRequest } from './maintenance.js';

const bookings = (conn = db) => conn('equipment_bookings as b').join('equipment as e', 'e.id', 'b.equipment_id').join('users as u', 'u.id', 'b.user_id').join('persons as p', 'p.id', 'u.person_id')
  .select('b.*', 'e.name as equipment_name', 'e.campus_id', conn.raw(`${fullNameSql()} as user_name, (b.status = 'collected' AND b.ends_at < now()) as overdue`));

const assertMayBook = async (actor) => {
  if (!isStaff(actor) && !(actor.role === 'student' && await getSetting('equipment.students_can_book'))) throw new HttpError(403, 'Ask the resource office to book equipment for you');
};
export const availability = async (actor, { campusId, startsAt, endsAt }) => {
  await assertMayBook(actor);
  if (new Date(endsAt) <= new Date(startsAt)) throw new HttpError(400, 'The end must be after the start');
  return db('equipment as e').where({ 'e.campus_id': campusId, 'e.status': 'active' }).orderBy('e.name').select('e.id', 'e.name', 'e.quantity', db.raw('greatest(0, e.quantity - equipment_in_use(e.id, ?, ?)) AS free', [startsAt, endsAt]));
};
// A request already holds the equipment. Staff who manage it get a confirmed booking at once.
export const book = (actor, b) => db.transaction(async (trx) => {
  await assertMayBook(actor);
  const e = await trx('equipment').where({ id: b.equipmentId, status: 'active' }).forUpdate().first();
  if (!e) throw new HttpError(404, 'Equipment not found');
  const manages = can(actor, 'assets.manage', { campusId: e.campus_id });
  const userId = b.userId ?? actor.id;
  if (userId !== actor.id && !manages) throw new HttpError(403, 'You can only book for yourself');
  if (!(await trx('users').where({ id: userId, status: 'active' }).first('id'))) throw new HttpError(404, 'User not found');
  const length = new Date(b.endsAt) - new Date(b.startsAt);
  const most = await getSetting('equipment.longest_booking_days', trx);
  if (length <= 0) throw new HttpError(400, 'The end must be after the start');
  if (length > most * 86_400_000) throw new HttpError(400, `A booking can be at most ${most} days`);
  if (new Date(b.endsAt) < new Date()) throw new HttpError(400, 'This time has passed');
  const { rows: [{ busy }] } = await trx.raw('SELECT equipment_in_use(?, ?, ?) AS busy', [e.id, b.startsAt, b.endsAt]);
  if (busy + (b.quantity ?? 1) > e.quantity) throw new HttpError(409, `Only ${Math.max(0, e.quantity - busy)} of ${e.name} free then`);
  const [row] = await trx('equipment_bookings').insert({ ...pick(b, ['equipmentId', 'quantity', 'purpose', 'startsAt', 'endsAt']), user_id: userId, created_by: actor.id, ...(manages ? { status: 'confirmed', decided_by: actor.id } : {}) }).returning('*');
  await audit(trx, actor, 'equipment.booked', 'equipment_booking', row.id, { after: row });
  if (!manages) await tellHolders(trx, 'assets.manage', { campusId: e.campus_id }, actor.id, 'equipment_requested', `Equipment request: ${e.name}`, `${row.quantity} x ${e.name}, ${when(row.starts_at)} to ${when(row.ends_at)}. Purpose: ${row.purpose}`);
  return row;
});
const enter = async (trx, actor, id, statuses) => {
  const b = await lock(trx, 'equipment_bookings', id, 'Booking');
  const e = await trx('equipment').where({ id: b.equipment_id }).first();
  assertAt(actor, 'assets.manage', e, 'Booking');
  if (!statuses.includes(b.status)) throw new HttpError(409, `This booking is already ${b.status}`);
  return { b, e };
};
export const decide = (actor, id, { approve, note }) => db.transaction(async (trx) => {
  const { b, e } = await enter(trx, actor, id, ['requested']);
  if (!approve && !note) throw new HttpError(400, 'Give a reason');
  await trx('equipment_bookings').where({ id }).update({ status: approve ? 'confirmed' : 'declined', decided_by: actor.id, note: note ?? null });
  await audit(trx, actor, `equipment.booking_${approve ? 'confirmed' : 'declined'}`, 'equipment_booking', id);
  await notify(trx, b.user_id, 'equipment_decided', `${e.name}: ${approve ? 'confirmed' : 'declined'}`, `Your booking of ${e.name} for ${when(b.starts_at)} was ${approve ? 'confirmed' : 'declined'}.${note ? ` ${note}` : ''}`);
});
export const cancelBooking = (actor, id) => db.transaction(async (trx) => {
  const b = await lock(trx, 'equipment_bookings', id, 'Booking');
  if (b.user_id !== actor.id) assertAt(actor, 'assets.manage', await trx('equipment').where({ id: b.equipment_id }).first(), 'Booking');
  if (!['requested', 'confirmed'].includes(b.status)) throw new HttpError(409, `This booking is already ${b.status}`);
  await trx('equipment_bookings').where({ id }).update({ status: 'cancelled' });
  await audit(trx, actor, 'equipment.booking_cancelled', 'equipment_booking', id);
});
// Where the pool has tagged assets, the exact ones handed over are recorded.
export const handOver = (actor, id, { assetIds = [] }) => db.transaction(async (trx) => {
  const { b, e } = await enter(trx, actor, id, ['confirmed']);
  const tagged = await trx('assets').where({ equipment_id: e.id }).whereNot('status', 'disposed').first('id');
  if (tagged) {
    const unique = [...new Set(assetIds)];
    if (unique.length !== b.quantity) throw new HttpError(400, `Name the ${b.quantity} assets handed over`);
    const list = await trx('assets').whereIn('id', unique).where({ equipment_id: e.id }).whereIn('status', ['in_store', 'in_use']).whereNot('condition', 'broken').orderBy('id').forUpdate();
    if (list.length !== unique.length) throw new HttpError(409, 'One of these assets is not usable or not in this pool');
    const out = await trx('equipment_booking_assets as x').join('equipment_bookings as k', 'k.id', 'x.booking_id').whereIn('x.asset_id', unique).where('k.status', 'collected').first('x.asset_id');
    if (out) throw new HttpError(409, 'One of these assets is already out');
    await trx('equipment_booking_assets').insert(list.map((a) => ({ booking_id: id, asset_id: a.id, condition_out: a.condition })));
    for (const a of list) await record(trx, actor, a.id, 'lent', { bookingId: id, userId: b.user_id, condition: a.condition });
  } else if (assetIds.length) throw new HttpError(400, 'This pool has no tagged assets');
  await trx('equipment_bookings').where({ id }).update({ status: 'collected', collected_at: trx.fn.now(), issued_by: actor.id });
  await audit(trx, actor, 'equipment.handed_over', 'equipment_booking', id, { after: { assetIds } });
});
// Anything that comes back broken leaves the pool and opens a repair request.
export const bringBack = (actor, id, { assets = [], note }) => db.transaction(async (trx) => {
  const { b, e } = await enter(trx, actor, id, ['collected']);
  if (b.user_id === actor.id) throw new HttpError(403, 'Someone else must check in what you borrowed');
  const out = await trx('equipment_booking_assets').where({ booking_id: id });
  const given = new Map(assets.map((a) => [a.assetId, a.condition]));
  if (out.length !== given.size || out.some((x) => !given.has(x.asset_id))) throw new HttpError(400, 'Give the condition of each asset that was handed over');
  const repairs = [];
  for (const x of out) {
    const condition = given.get(x.asset_id);
    await trx('equipment_booking_assets').where({ booking_id: id, asset_id: x.asset_id }).update({ condition_in: condition });
    const [a] = await trx('assets').where({ id: x.asset_id }).update({ condition }).returning('*');
    await record(trx, actor, a.id, 'brought_back', { bookingId: id, userId: b.user_id, conditionOut: x.condition_out, conditionIn: condition, note });
    if (condition === 'broken') repairs.push(await openRequest(trx, actor, { campusId: a.campus_id, assetId: a.id, kind: 'equipment', title: `${a.name} (${a.asset_tag}) came back broken`, description: note ?? `Broken when returned after: ${b.purpose}`, priority: 'normal' }));
  }
  await trx('equipment_bookings').where({ id }).update({ status: 'returned', returned_at: trx.fn.now(), returned_to: actor.id, note: note ?? b.note });
  await audit(trx, actor, 'equipment.returned', 'equipment_booking', id, { after: { equipment: e.name, conditions: assets } });
  return { repairRequests: repairs.map((r) => r.request_number) };
});
export const listBookings = (actor, f) => {
  const q = scopeQuery(bookings(), actor, 'assets.read', { campusId: 'e.campus_id' });
  if (f.status === 'overdue') q.where('b.status', 'collected').whereRaw('b.ends_at < now()');
  else if (f.status) q.where('b.status', f.status);
  for (const [k, col] of Object.entries({ campusId: 'e.campus_id', equipmentId: 'b.equipment_id' })) if (f[k]) q.where(col, f[k]);
  if (f.from) q.where('b.ends_at', '>=', f.from);
  if (f.to) q.where('b.starts_at', '<', `${f.to}T23:59:59Z`);
  return paginate(q, f, ['b.starts_at', 'b.id']);
};
export const myBookings = (actor) => bookings().where('b.user_id', actor.id).orderBy('b.starts_at', 'desc').limit(100);
registerClearance('Equipment', async (c, s) => (await bookings(c).where({ 'b.user_id': s.userId, 'b.status': 'collected' })).map((b) => `Has ${b.quantity} x ${b.equipment_name}`));
