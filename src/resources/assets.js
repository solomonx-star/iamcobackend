// The asset register: what the College owns, where it is, who answers for it and what has happened to it.
import db from '../config/db.js';
import { find, fullNameSql, lock, today } from '../finance/common.js';
import { registerClearance } from '../hr/lifecycle.js';
import { assertCan, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { notify } from '../services/notification.service.js';
import { registerExpiry } from '../services/reminder.service.js';
import { nextNumber } from '../services/settings.service.js';
import { decrypt, encrypt } from '../utils/crypto.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertActiveStaff, assertAt, assertPlace } from './common.js';

const SCOPE = { campusId: 'a.campus_id', departmentId: 'a.department_id' };
const assets = (conn = db) => conn('assets as a').join('campuses as c', 'c.id', 'a.campus_id').leftJoin('rooms as r', 'r.id', 'a.room_id').leftJoin('users as u', 'u.id', 'a.custodian_id').leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('a.*', 'c.name as campus_name', 'r.name as room_name', conn.raw(`${fullNameSql()} as custodian_name`));
const clean = ({ licence_key_encrypted: key, ...a }) => ({ ...a, has_licence_key: Boolean(key) });

export const record = (trx, actor, assetId, kind, detail = {}, cost = null) => trx('asset_events').insert({ asset_id: assetId, kind, detail: JSON.stringify(detail), cost, actor_id: actor.id });

const FIELDS = ['name', 'category', 'brand', 'model', 'serialNumber', 'departmentId', 'roomId', 'place', 'condition', 'supplierId', 'purchaseOrderId', 'acquiredOn', 'cost', 'warrantyUntil', 'licenceExpiresOn', 'licenceSeats', 'equipmentId', 'note'];
const assertPool = async (trx, equipmentId, campusId) => {
  if (equipmentId && !(await trx('equipment').where({ id: equipmentId, campus_id: campusId }).first('id'))) throw new HttpError(404, 'Equipment pool not found at this campus');
};
// Also used when goods are received.
export const addAsset = async (trx, actor, b) => {
  await assertPlace(trx, b);
  await assertPool(trx, b.equipmentId, b.campusId);
  const [a] = await trx('assets').insert({
    ...pick(b, FIELDS), campus_id: b.campusId, asset_tag: b.assetTag ?? await nextNumber(trx, 'asset', Number((b.acquiredOn ?? today()).slice(0, 4))), licence_key_encrypted: b.licenceKey ? encrypt(b.licenceKey) : null,
  }).returning('*');
  await record(trx, actor, a.id, 'registered', { campusId: a.campus_id });
  return a;
};
export const createAsset = (actor, b) => db.transaction(async (trx) => {
  assertCan(actor, 'assets.manage', { campusId: b.campusId, departmentId: b.departmentId });
  const a = clean(await addAsset(trx, actor, b));
  await audit(trx, actor, 'asset.created', 'asset', a.id, { after: a });
  return a;
});
const lockFor = async (trx, actor, id) => {
  const a = await lock(trx, 'assets', id, 'Asset');
  assertAt(actor, 'assets.manage', a, 'Asset');
  if (a.status === 'disposed') throw new HttpError(409, 'This asset has been disposed of');
  return a;
};
export const updateAsset = (actor, id, b) => db.transaction(async (trx) => {
  const before = await lockFor(trx, actor, id);
  const row = pick(b, [...FIELDS, 'status', 'campusId']);
  if (b.licenceKey !== undefined) row.licence_key_encrypted = b.licenceKey ? encrypt(b.licenceKey) : null;
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const campusId = row.campus_id ?? before.campus_id;
  assertCan(actor, 'assets.manage', { campusId, departmentId: row.department_id ?? before.department_id });
  if (row.campus_id && row.campus_id !== before.campus_id) {
    // What belonged to the old campus does not come along.
    if (b.roomId === undefined) row.room_id = null;
    if (b.equipmentId === undefined) row.equipment_id = null;
  }
  await assertPlace(trx, { campusId, roomId: row.room_id });
  await assertPool(trx, row.equipment_id, campusId);
  const [after] = await trx('assets').where({ id }).update(row).returning('*');
  const changed = Object.keys(row).filter((k) => String(before[k]) !== String(after[k]));
  const shown = (r) => Object.fromEntries(changed.filter((k) => k !== 'licence_key_encrypted').map((k) => [k, r[k]]));
  if (changed.length) await record(trx, actor, id, changed.some((k) => ['campus_id', 'room_id', 'place'].includes(k)) ? 'moved' : 'updated', { before: shown(before), after: shown(after) });
  await audit(trx, actor, 'asset.updated', 'asset', id, { before: shown(before), after: shown(after) });
  return clean(after);
});

const filtered = (q, f) => {
  for (const [k, col] of Object.entries({ campusId: 'a.campus_id', departmentId: 'a.department_id', roomId: 'a.room_id', custodianId: 'a.custodian_id', category: 'a.category', condition: 'a.condition', status: 'a.status', equipmentId: 'a.equipment_id' })) if (f[k]) q.where(col, f[k]);
  if (!f.status) q.whereNot('a.status', 'disposed');
  if (f.search) { const s = like(f.search); q.where((w) => w.whereILike('a.name', s).orWhereILike('a.asset_tag', s).orWhereILike('a.serial_number', s).orWhereILike('a.model', s)); }
  return q;
};
export const listAssets = async (actor, f) => {
  const page = await paginate(filtered(scopeQuery(assets(), actor, 'assets.read', SCOPE), f), f, ['a.asset_tag']);
  return { ...page, data: page.data.map(clean) };
};
export const assetsCsv = async (actor, f) => {
  await audit(db, actor, 'assets.exported', 'asset', null, { after: f });
  return {
    columns: ['asset_tag', 'name', 'category', 'brand', 'model', 'serial_number', 'campus_name', 'room_name', 'place', 'custodian_name', 'condition', 'status', 'acquired_on', 'cost', 'warranty_until', 'licence_expires_on'],
    rows: await filtered(scopeQuery(assets(), actor, 'assets.read', SCOPE), f).orderBy('a.asset_tag').limit(20_000),
  };
};
export const getAsset = async (actor, id) => {
  const a = await assets().where('a.id', id).first();
  if (!a) throw new HttpError(404, 'Asset not found');
  if (a.custodian_id !== actor.id) assertAt(actor, 'assets.read', a, 'Asset');
  return {
    ...clean(a), history: await db('asset_events').where({ asset_id: id }).orderBy('id', 'desc').limit(200),
    custody: await db('asset_custody as k').join('users as u', 'u.id', 'k.user_id').join('persons as p', 'p.id', 'u.person_id').where('k.asset_id', id).orderBy('k.given_at', 'desc').select('k.*', db.raw(`${fullNameSql()} as holder_name`)),
    maintenance_cost: Number((await db('work_order_costs as x').join('work_orders as w', 'w.id', 'x.work_order_id').where('w.asset_id', id).sum({ n: 'x.amount' }).first()).n ?? 0),
  };
};
export const licenceKey = async (actor, id) => {
  const a = await find(db, 'assets', id, 'Asset');
  assertAt(actor, 'assets.manage', a, 'Asset');
  if (!a.licence_key_encrypted) throw new HttpError(404, 'No licence key is stored');
  await audit(db, actor, 'asset.licence_key_read', 'asset', id);
  return { licenceKey: decrypt(a.licence_key_encrypted) };
};

// ---- Who answers for it ----

export const giveAsset = (actor, id, { userId, note }) => db.transaction(async (trx) => {
  const a = await lockFor(trx, actor, id);
  await assertActiveStaff(trx, userId);
  if (a.custodian_id) throw new HttpError(409, 'Someone already holds this asset. Take it back first');
  if (!['in_store', 'in_use'].includes(a.status)) throw new HttpError(409, `This asset is ${a.status === 'repair' ? 'being repaired' : a.status}`);
  const [k] = await trx('asset_custody').insert({ asset_id: id, user_id: userId, given_by: actor.id, condition_out: a.condition, note: note ?? null }).returning('*');
  await trx('assets').where({ id }).update({ custodian_id: userId, status: 'in_use' });
  await record(trx, actor, id, 'given', { userId, condition: a.condition });
  await audit(trx, actor, 'asset.given', 'asset', id, { after: { userId } });
  await notify(trx, userId, 'asset_given', `${a.name} is in your care`, `${a.name} (${a.asset_tag}) is recorded as being in your care, in ${a.condition} condition. Sign in to confirm.`);
  return k;
});
export const takeBack = (actor, id, { condition, note }) => db.transaction(async (trx) => {
  const a = await lockFor(trx, actor, id);
  const k = await trx('asset_custody').where({ asset_id: id }).whereNull('returned_at').first();
  if (!k) throw new HttpError(409, 'Nobody holds this asset');
  if (k.user_id === actor.id) throw new HttpError(403, 'Someone else must take back what you hold');
  const [after] = await trx('asset_custody').where({ id: k.id }).update({ returned_at: trx.fn.now(), returned_to: actor.id, condition_in: condition, note: note ?? k.note }).returning('*');
  await trx('assets').where({ id }).update({ custodian_id: null, condition, ...(a.status === 'in_use' ? { status: 'in_store' } : {}) });
  await record(trx, actor, id, 'taken_back', { userId: k.user_id, conditionOut: k.condition_out, conditionIn: condition, note });
  await audit(trx, actor, 'asset.taken_back', 'asset', id, { after: { userId: k.user_id, condition } });
  return after;
});
export const acknowledge = (actor, id) => db.transaction(async (trx) => {
  const n = await trx('asset_custody').where({ asset_id: id, user_id: actor.id }).whereNull('returned_at').whereNull('acknowledged_at').update({ acknowledged_at: trx.fn.now() });
  if (!n) throw new HttpError(404, 'There is nothing to confirm');
  await record(trx, actor, id, 'acknowledged');
});
export const myAssets = (actor) => db('asset_custody as k').join('assets as a', 'a.id', 'k.asset_id').where('k.user_id', actor.id).whereNull('k.returned_at').orderBy('k.given_at').select('a.id', 'a.asset_tag', 'a.name', 'a.category', 'a.condition', 'k.given_at', 'k.acknowledged_at');

// ---- Disposal ----

const disposable = async (trx, a) => {
  if (a.custodian_id) throw new HttpError(409, 'Take the asset back first');
  if (await trx('equipment_booking_assets as x').join('equipment_bookings as b', 'b.id', 'x.booking_id').where({ 'x.asset_id': a.id, 'b.status': 'collected' }).first('b.id')) throw new HttpError(409, 'This asset is out on a booking');
};
export const requestDisposal = (actor, id, { method, proceeds, reason }) => db.transaction(async (trx) => {
  const a = await lockFor(trx, actor, id);
  await disposable(trx, a);
  return requestApproval(trx, actor, { kind: 'asset.disposal', entityType: 'asset', entityId: id, reason, payload: { tag: a.asset_tag, name: a.name, method, proceeds: proceeds ?? null, cost: a.cost }, scope: { campusId: a.campus_id, departmentId: a.department_id } });
});
registerApproval('asset.disposal', {
  permission: 'approve.asset_disposal',
  apply: async (trx, r, actor) => {
    const a = await lock(trx, 'assets', r.entity_id, 'Asset');
    if (a.status === 'disposed') throw new HttpError(409, 'This asset has already been disposed of');
    await disposable(trx, a);
    await record(trx, actor, a.id, 'disposed', { method: r.payload.method, proceeds: r.payload.proceeds, reason: r.reason });
    await trx('assets').where({ id: a.id }).update({ status: 'disposed', disposed_on: today(), disposal_approval_id: r.id, licence_key_encrypted: null });
    await audit(trx, actor, 'asset.disposed', 'asset', a.id, { after: r.payload });
  },
});

for (const [kind, column, words] of [['asset_warranty', 'warranty_until', 'The warranty of '], ['software_licence', 'licence_expires_on', 'The licence for ']]) {
  registerExpiry(kind, {
    permission: 'assets.manage',
    rows: (c, until) => c('assets').whereNotIn('status', ['disposed', 'lost']).where(column, '<=', until).select('id', `${column} as expires_on`, 'campus_id', 'department_id', c.raw("? || name || ' (' || asset_tag || ')' as title", [words])),
  });
}
registerClearance('Assets', async (c, s) => (await c('assets').where({ custodian_id: s.userId })).map((a) => `Holds ${a.name} (${a.asset_tag})`));
