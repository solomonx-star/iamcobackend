// Stores: stationery, learning materials and consumables. Every change is a movement; balances follow from them.
import db from '../config/db.js';
import { cents, fullNameSql, lock, money, thisYear } from '../finance/common.js';
import { assertCan, can, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { notify } from '../services/notification.service.js';
import { tellHolders } from '../services/reminder.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertAt, assertPlace, assertStaff } from './common.js';

// ---- Items and balances ----

export const listItems = (f) => paginate(db('stock_items').modify((q) => {
  if (f.all !== 'true') q.where({ is_active: true });
  if (f.category) q.where({ category: f.category });
  if (f.search) q.where((w) => w.whereILike('name', like(f.search)).orWhereILike('code', like(f.search)));
}), f, ['name']);
export const saveItem = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'stock_items', id, 'Stock item');
  const row = pick(b, ['name', 'category', 'unit', 'isActive']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [i] = id ? await trx('stock_items').where({ id }).update(row).returning('*') : await trx('stock_items').insert({ ...row, code: b.code ?? await nextNumber(trx, 'stock_item', thisYear()) }).returning('*');
  await audit(trx, actor, `stock_item.${id ? 'updated' : 'created'}`, 'stock_item', i.id, { before, after: i });
  return i;
});
export const listBalances = (actor, f) => {
  const q = scopeQuery(db('stock_balances as b').join('stock_items as i', 'i.id', 'b.item_id').join('campuses as c', 'c.id', 'b.campus_id'), actor, 'stock.read', { campusId: 'b.campus_id' })
    .select('b.*', 'i.code', 'i.name', 'i.category', 'i.unit', 'c.name as campus_name', db.raw('coalesce(b.quantity < b.minimum_level, false) as low'));
  if (f.campusId) q.where('b.campus_id', f.campusId);
  if (f.category) q.where('i.category', f.category);
  if (f.low === 'true') q.whereRaw('b.quantity < b.minimum_level');
  if (f.search) q.where((w) => w.whereILike('i.name', like(f.search)).orWhereILike('i.code', like(f.search)));
  return paginate(q, f, ['i.name', 'c.name']);
};
export const setLevel = (actor, itemId, b) => db.transaction(async (trx) => {
  assertCan(actor, 'stock.manage', { campusId: b.campusId });
  await assertPlace(trx, b);
  await lock(trx, 'stock_items', itemId, 'Stock item');
  const key = { item_id: itemId, campus_id: b.campusId };
  await trx('stock_balances').insert(key).onConflict().ignore();
  const row = pick(b, ['minimumLevel', 'place']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [after] = await trx('stock_balances').where(key).update(row).returning('*');
  await audit(trx, actor, 'stock.level_set', 'stock_item', itemId, { after });
  return after;
});
export const listMovements = (actor, f) => {
  const q = scopeQuery(db('stock_movements as m').join('stock_items as i', 'i.id', 'm.item_id').join('users as u', 'u.id', 'm.actor_id').join('persons as p', 'p.id', 'u.person_id'), actor, 'stock.read', { campusId: 'm.campus_id' })
    .select('m.*', 'i.code', 'i.name', 'i.unit', db.raw(`${fullNameSql()} as actor_name`));
  for (const [k, col] of Object.entries({ campusId: 'm.campus_id', itemId: 'm.item_id', kind: 'm.kind' })) if (f[k]) q.where(col, f[k]);
  if (f.from) q.where('m.created_at', '>=', f.from);
  if (f.to) q.whereRaw('m.created_at < ?::date + 1', [f.to]);
  return paginate(q, f, [{ column: 'm.id', order: 'desc' }]);
};

// ---- Movements ----

// The only way stock changes. quantity is signed. Callers that move several items sort them first, so that two of them cannot block each other.
export const move = async (trx, actor, { itemId, campusId, kind, quantity, sourceType = null, sourceId = null, note = null }) => {
  await trx('stock_balances').insert({ item_id: itemId, campus_id: campusId }).onConflict().ignore();
  const before = await trx('stock_balances as b').join('stock_items as i', 'i.id', 'b.item_id').where({ 'b.item_id': itemId, 'b.campus_id': campusId }).forUpdate('b').first('b.*', 'i.name', 'i.unit');
  if (cents(before.quantity) + cents(quantity) < 0) throw new HttpError(409, `Only ${before.quantity} of ${before.name} in stock`);
  const [m] = await trx('stock_movements').insert({ item_id: itemId, campus_id: campusId, kind, quantity, balance: 0, source_type: sourceType, source_id: sourceId, note, actor_id: actor.id }).returning('*');
  const least = before.minimum_level;
  if (least !== null && before.quantity >= least && m.balance < least) {
    await tellHolders(trx, 'stock.manage', { campusId }, null, 'stock_low', `Low stock: ${before.name}`, `${before.name} is down to ${m.balance} (${before.unit}). The minimum is ${least}.`);
  }
  return m;
};
// Stock that arrives or moves without a purchase order or an issue note.
export const recordMovement = (actor, b) => db.transaction(async (trx) => {
  assertCan(actor, 'stock.manage', { campusId: b.campusId });
  await assertPlace(trx, b);
  const item = await lock(trx, 'stock_items', b.itemId, 'Stock item');
  if (!item.is_active) throw new HttpError(409, 'This stock item is no longer used');
  if (b.kind === 'opening' && await trx('stock_movements').where({ item_id: b.itemId, campus_id: b.campusId }).first('id')) throw new HttpError(409, 'This item already has movements here. Use a count to correct it');
  let moved;
  if (b.kind === 'transfer') {
    if (!b.toCampusId || b.toCampusId === b.campusId) throw new HttpError(400, 'toCampusId must be another campus');
    await assertPlace(trx, { campusId: b.toCampusId });
    const legs = [{ campusId: b.campusId, kind: 'transfer_out', quantity: -b.quantity }, { campusId: b.toCampusId, kind: 'transfer_in', quantity: b.quantity }].sort((x, y) => (x.campusId < y.campusId ? -1 : 1));
    moved = [];
    for (const leg of legs) moved.push(await move(trx, actor, { itemId: b.itemId, ...leg, note: b.note }));
  } else moved = [await move(trx, actor, { itemId: b.itemId, campusId: b.campusId, kind: b.kind, quantity: b.quantity, note: b.note })];
  await audit(trx, actor, `stock.${b.kind}`, 'stock_item', b.itemId, { after: { campusId: b.campusId, toCampusId: b.toCampusId, quantity: b.quantity, note: b.note } });
  return moved;
});

// ---- Requests and issue notes ----

const issues = (conn = db) => conn('stock_issues as s').join('campuses as c', 'c.id', 's.campus_id').leftJoin('departments as d', 'd.id', 's.department_id').join('users as u', 'u.id', 's.requested_by').join('persons as p', 'p.id', 'u.person_id')
  .select('s.*', 'c.name as campus_name', 'd.name as department_name', conn.raw(`${fullNameSql()} as requested_by_name`));
const noRepeats = (lines) => { if (new Set(lines.map((l) => l.itemId)).size !== lines.length) throw new HttpError(400, 'Name each item once'); };
export const askForStock = (actor, b) => db.transaction(async (trx) => {
  assertStaff(actor);
  await assertPlace(trx, b);
  noRepeats(b.lines);
  const items = await trx('stock_items').whereIn('id', b.lines.map((l) => l.itemId)).where({ is_active: true });
  if (items.length !== b.lines.length) throw new HttpError(404, 'Stock item not found');
  const [s] = await trx('stock_issues').insert({ ...pick(b, ['campusId', 'departmentId', 'purpose']), issue_number: await nextNumber(trx, 'stock_issue', thisYear()), requested_by: actor.id }).returning('*');
  await trx('stock_issue_lines').insert(b.lines.map((l) => ({ issue_id: s.id, item_id: l.itemId, requested: l.quantity })));
  await audit(trx, actor, 'stock.requested', 'stock_issue', s.id, { after: { lines: b.lines } });
  await tellHolders(trx, 'stock.manage', { campusId: s.campus_id }, actor.id, 'stock_requested', `${s.issue_number}: stock request`, `${b.lines.map((l) => `${l.quantity} x ${items.find((i) => i.id === l.itemId).name}`).join(', ')}. Purpose: ${s.purpose}`);
  return s;
});
const enterIssue = async (trx, id, status) => {
  const s = await lock(trx, 'stock_issues', id, 'Request');
  if (s.status !== status) throw new HttpError(409, `This request is already ${s.status}`);
  return s;
};
// lines may give less than was asked for. What is left out is issued in full.
export const decideIssue = (actor, id, { approve, lines = [], note }) => db.transaction(async (trx) => {
  const s = await enterIssue(trx, id, 'requested');
  assertAt(actor, 'stock.manage', { campus_id: s.campus_id }, 'Request');
  if (s.requested_by === actor.id) throw new HttpError(403, 'Someone else must issue stock you asked for');
  if (!approve && !note) throw new HttpError(400, 'Give a reason');
  if (approve) {
    noRepeats(lines);
    const asked = await trx('stock_issue_lines').where({ issue_id: id }).orderBy('item_id');
    if (lines.some((l) => !asked.some((a) => a.item_id === l.itemId))) throw new HttpError(400, 'This item was not asked for');
    let any = false;
    for (const a of asked) {
      const give = lines.find((l) => l.itemId === a.item_id)?.quantity ?? a.requested;
      if (give > a.requested) throw new HttpError(400, 'You cannot issue more than was asked for');
      await trx('stock_issue_lines').where({ issue_id: id, item_id: a.item_id }).update({ issued: give });
      if (give > 0) { any = true; await move(trx, actor, { itemId: a.item_id, campusId: s.campus_id, kind: 'issue', quantity: -give, sourceType: 'stock_issue', sourceId: id }); }
    }
    if (!any) throw new HttpError(400, 'Nothing is being issued. Decline the request instead');
  }
  await trx('stock_issues').where({ id }).update({ status: approve ? 'issued' : 'declined', decided_by: actor.id, decided_at: trx.fn.now(), note: note ?? null });
  await audit(trx, actor, `stock.${approve ? 'issued' : 'declined'}`, 'stock_issue', id, { after: { lines, note } });
  await notify(trx, s.requested_by, 'stock_decided', `${s.issue_number}: ${approve ? 'ready' : 'declined'}`, `${approve ? 'Your stock was issued. Sign in to confirm that you received it.' : 'Your stock request was declined.'}${note ? ` ${note}` : ''}`);
});
const own = async (trx, actor, id, status) => {
  const s = await enterIssue(trx, id, status);
  if (s.requested_by !== actor.id) throw new HttpError(404, 'Request not found');
  return s;
};
export const cancelIssue = (actor, id) => db.transaction(async (trx) => {
  await own(trx, actor, id, 'requested');
  await trx('stock_issues').where({ id }).update({ status: 'cancelled' });
  await audit(trx, actor, 'stock.request_cancelled', 'stock_issue', id);
});
export const acknowledgeIssue = (actor, id) => db.transaction(async (trx) => {
  const s = await own(trx, actor, id, 'issued');
  if (s.acknowledged_at) throw new HttpError(409, 'You already confirmed this');
  await trx('stock_issues').where({ id }).update({ acknowledged_at: trx.fn.now() });
  await audit(trx, actor, 'stock.receipt_confirmed', 'stock_issue', id);
});
export const listIssues = (actor, f) => {
  const q = scopeQuery(issues(), actor, 'stock.read', { campusId: 's.campus_id' });
  for (const [k, col] of Object.entries({ campusId: 's.campus_id', departmentId: 's.department_id', status: 's.status' })) if (f[k]) q.where(col, f[k]);
  return paginate(q, f, [{ column: 's.created_at', order: 'desc' }, 's.id']);
};
export const myIssues = (actor) => issues().where('s.requested_by', actor.id).orderBy('s.created_at', 'desc').limit(100);
export const getIssue = async (actor, id) => {
  const s = await issues().where('s.id', id).first();
  if (!s) throw new HttpError(404, 'Request not found');
  if (s.requested_by !== actor.id) assertAt(actor, 'stock.read', { campus_id: s.campus_id }, 'Request');
  return { ...s, lines: await db('stock_issue_lines as l').join('stock_items as i', 'i.id', 'l.item_id').where('l.issue_id', id).orderBy('i.name').select('l.*', 'i.code', 'i.name', 'i.unit') };
};

// ---- Counts, corrections and write-offs ----

export const recordCount = (actor, b) => db.transaction(async (trx) => {
  assertCan(actor, 'stock.manage', { campusId: b.campusId });
  await assertPlace(trx, b);
  noRepeats(b.lines);
  const ids = b.lines.map((l) => l.itemId);
  if ((await trx('stock_items').whereIn('id', ids).pluck('id')).length !== ids.length) throw new HttpError(404, 'Stock item not found');
  const held = Object.fromEntries((await trx('stock_balances').where({ campus_id: b.campusId }).whereIn('item_id', ids).orderBy('item_id').forUpdate()).map((x) => [x.item_id, x.quantity]));
  const lines = b.lines.map((l) => ({ item_id: l.itemId, expected: held[l.itemId] ?? 0, counted: l.counted, note: l.note ?? null }));
  const differ = lines.filter((l) => l.expected !== l.counted).length;
  const [c] = await trx('stock_counts').insert({ campus_id: b.campusId, reason: b.reason, counted_by: actor.id, status: differ ? 'awaiting_approval' : 'agreed' }).returning('*');
  await trx('stock_count_lines').insert(lines.map((l) => ({ ...l, count_id: c.id })));
  await audit(trx, actor, 'stock.counted', 'stock_count', c.id, { after: { items: lines.length, differ } });
  if (differ) await requestApproval(trx, actor, { kind: 'stock.count', entityType: 'stock_count', entityId: c.id, reason: b.reason, payload: { items: lines.length, differ }, scope: { campusId: b.campusId } });
  return { ...c, lines };
});
registerApproval('stock.count', {
  permission: 'approve.stock_count',
  // The difference found is applied, not the number counted, because stock may have moved since.
  apply: async (trx, r, actor) => {
    const c = await lock(trx, 'stock_counts', r.entity_id, 'Count');
    for (const l of await trx('stock_count_lines').where({ count_id: c.id }).whereRaw('counted <> expected').orderBy('item_id')) {
      await move(trx, actor, { itemId: l.item_id, campusId: c.campus_id, kind: 'count', quantity: money(cents(l.counted) - cents(l.expected)), sourceType: 'stock_count', sourceId: c.id, note: l.note ?? c.reason });
    }
    await trx('stock_counts').where({ id: c.id }).update({ status: 'approved', approval_id: r.id });
  },
  reject: (trx, r) => trx('stock_counts').where({ id: r.entity_id }).update({ status: 'rejected' }),
});
export const listCounts = (actor, f) => paginate(scopeQuery(db('stock_counts as c'), actor, 'stock.read', { campusId: 'c.campus_id' }).modify((q) => { if (f.status) q.where('c.status', f.status); if (f.campusId) q.where('c.campus_id', f.campusId); }).select('c.*'), f, [{ column: 'c.created_at', order: 'desc' }]);
export const getCount = async (actor, id) => {
  const c = await db('stock_counts').where({ id }).first();
  if (!c || !(can(actor, 'stock.read', { campusId: c.campus_id }) || can(actor, 'approve.stock_count', { campusId: c.campus_id }))) throw new HttpError(404, 'Count not found');
  return { ...c, lines: await db('stock_count_lines as l').join('stock_items as i', 'i.id', 'l.item_id').where('l.count_id', id).orderBy('i.name').select('l.*', 'i.code', 'i.name', 'i.unit', db.raw('l.counted - l.expected as difference')) };
};
