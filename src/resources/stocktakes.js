// Counting what is really there: library copies and assets, by scanning barcodes or tags.
import db from '../config/db.js';
import { lock } from '../finance/common.js';
import { assertCan, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { assertAt } from './common.js';

const AREAS = {
  library: {
    manage: 'library.manage', read: 'library.read', table: 'library_copies', code: 'barcode', conditions: ['new', 'good', 'fair', 'poor'],
    // Copies on loan are not expected on the shelf.
    expected: (c, campusId) => c('library_copies as x').join('library_items as i', 'i.id', 'x.item_id').where({ 'x.campus_id': campusId, 'x.status': 'in_use' })
      .whereNotExists(c('library_loans as l').whereRaw('l.copy_id = x.id').whereNull('l.returned_at')).select('x.id', 'x.barcode as code', 'i.title as name', 'x.shelf as place'),
  },
  assets: {
    manage: 'assets.manage', read: 'assets.read', table: 'assets', code: 'asset_tag', conditions: ['new', 'good', 'fair', 'poor', 'broken'],
    expected: (c, campusId) => c('assets as x').leftJoin('rooms as r', 'r.id', 'x.room_id').where('x.campus_id', campusId).whereIn('x.status', ['in_store', 'in_use']).select('x.id', 'x.asset_tag as code', 'x.name', c.raw('coalesce(r.name, x.place) as place')),
  },
};
const permissionFor = (area, kind) => AREAS[area][kind];

export const startStocktake = (actor, area, { campusId }) => db.transaction(async (trx) => {
  assertCan(actor, permissionFor(area, 'manage'), { campusId });
  const [s] = await trx('stocktakes').insert({ area, campus_id: campusId, started_by: actor.id }).onConflict().ignore().returning('*');
  if (!s) throw new HttpError(409, 'A stocktake is already open at this campus');
  await audit(trx, actor, 'stocktake.started', 'stocktake', s.id, { after: { area, campusId } });
  return s;
});
const openOne = async (trx, actor, area, id) => {
  const s = await lock(trx, 'stocktakes', id, 'Stocktake');
  if (s.area !== area) throw new HttpError(404, 'Stocktake not found');
  assertAt(actor, permissionFor(area, 'manage'), s, 'Stocktake');
  if (s.closed_at) throw new HttpError(409, 'This stocktake is closed');
  return s;
};
// Scans can be sent in batches, and again after a lost connection.
export const scan = (actor, area, id, scans) => db.transaction(async (trx) => {
  const s = await openOne(trx, actor, area, id);
  const a = AREAS[area];
  const found = await trx(a.table).whereIn(a.code, scans.map((x) => x.code)).select('*');
  const byCode = new Map(found.map((r) => [r[a.code].toLowerCase(), r]));
  const unknown = [];
  const notes = [];
  for (const x of scans) {
    const r = byCode.get(x.code.toLowerCase());
    if (!r) { unknown.push(x.code); continue; }
    if (x.condition && !a.conditions.includes(x.condition)) throw new HttpError(400, `condition must be one of: ${a.conditions.join(', ')}`);
    await trx('stocktake_scans').insert({ stocktake_id: id, subject_id: r.id, condition: x.condition ?? null, note: x.note ?? null, scanned_by: actor.id }).onConflict(['stocktake_id', 'subject_id']).merge();
    if (r.campus_id !== s.campus_id) notes.push({ code: x.code, message: 'Registered at another campus' });
    else if (!['in_use', 'in_store'].includes(r.status)) notes.push({ code: x.code, message: `Registered as ${r.status}` });
  }
  return { scanned: (await trx('stocktake_scans').where({ stocktake_id: id }).count({ n: '*' }).first()).n, unknown, notes };
});
const compare = async (conn, s) => {
  const a = AREAS[s.area];
  const expected = await a.expected(conn, s.campus_id);
  const scanned = await conn('stocktake_scans').where({ stocktake_id: s.id });
  const seen = new Set(scanned.map((x) => x.subject_id));
  const due = new Set(expected.map((x) => x.id));
  const extra = scanned.filter((x) => !due.has(x.subject_id)).map((x) => x.subject_id);
  return { expected: expected.length, found: expected.filter((x) => seen.has(x.id)).length, missing: expected.filter((x) => !seen.has(x.id)), unexpected: await conn(a.table).whereIn('id', extra).select('id', `${a.code} as code`, 'campus_id', 'status') };
};
export const getStocktake = async (actor, area, id) => {
  const s = await db('stocktakes').where({ id, area }).first();
  if (!s) throw new HttpError(404, 'Stocktake not found');
  assertAt(actor, permissionFor(area, 'read'), s, 'Stocktake');
  return { ...s, summary: s.summary ?? await compare(db, s) };
};
export const listStocktakes = (actor, area) => scopeQuery(db('stocktakes as s'), actor, permissionFor(area, 'read'), { campusId: 's.campus_id' }).where({ area }).orderBy('started_at', 'desc').limit(200).select('s.id', 's.campus_id', 's.started_at', 's.closed_at');
// Missing things stay as they are unless markMissingLost says otherwise, so that someone can look again first.
export const closeStocktake = (actor, area, id, { markMissingLost = false }) => db.transaction(async (trx) => {
  const s = await openOne(trx, actor, area, id);
  const summary = { ...await compare(trx, s), markedLost: markMissingLost };
  const a = AREAS[area];
  for (const x of await trx('stocktake_scans').where({ stocktake_id: id }).whereNotNull('condition')) await trx(a.table).where({ id: x.subject_id }).whereNot('status', area === 'assets' ? 'disposed' : 'withdrawn').update({ condition: x.condition });
  if (markMissingLost && summary.missing.length) {
    const ids = summary.missing.map((m) => m.id);
    await trx(a.table).whereIn('id', ids).update({ status: 'lost' });
    if (area === 'assets') await trx('asset_events').insert(ids.map((x) => ({ asset_id: x, kind: 'lost', detail: JSON.stringify({ stocktakeId: id }), actor_id: actor.id })));
  }
  const [closed] = await trx('stocktakes').where({ id }).update({ closed_by: actor.id, closed_at: trx.fn.now(), summary: JSON.stringify(summary) }).returning('*');
  await audit(trx, actor, 'stocktake.closed', 'stocktake', id, { after: { expected: summary.expected, found: summary.found, missing: summary.missing.length, markMissingLost } });
  return closed;
});
