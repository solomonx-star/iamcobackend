// A cashier's drawer for the day: cash taken, counted at close, and reviewed by someone else.
import db from '../config/db.js';
import { can } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { paginate } from '../utils/rows.js';
import { cents, fullNameSql, lock, money, sle, today, total } from './common.js';
import { post } from './ledger.js';

const openRow = (trx, actor) => trx('cashier_sessions').where({ cashier_id: actor.id, status: 'open' }).forUpdate().first();

export const openSession = (actor, { campusId, openingFloat = 0 }) => db.transaction(async (trx) => {
  if (await openRow(trx, actor)) throw new HttpError(409, 'You already have an open session');
  const [s] = await trx('cashier_sessions').insert({ cashier_id: actor.id, campus_id: campusId ?? null, opening_float: openingFloat }).returning('*');
  await audit(trx, actor, 'cashier_session.opened', 'cashier_session', s.id, { after: s });
  return s;
});

// Cash always lands in a session, so one opens by itself with the first cash of the day.
export const sessionForCash = async (trx, actor, campusId = null) => {
  const s = await openRow(trx, actor);
  if (!s) {
    const [row] = await trx('cashier_sessions').insert({ cashier_id: actor.id, campus_id: campusId }).returning('*');
    await audit(trx, actor, 'cashier_session.opened', 'cashier_session', row.id, { after: { ...row, automatic: true } });
    return row;
  }
  if (s.opened_at.toISOString().slice(0, 10) < today()) throw new HttpError(409, 'Close your session from an earlier day before handling more cash');
  return s;
};

const expectedCash = async (conn, s) => {
  const { rows } = await conn.raw(`SELECT
    (SELECT coalesce(sum(amount), 0) FROM payments WHERE cashier_session_id = :id) AS taken,
    (SELECT coalesce(sum(amount), 0) FROM payments WHERE cashier_session_id = :id AND status = 'reversed') AS reversed,
    (SELECT coalesce(sum(a.amount), 0) FROM application_fee_payments a WHERE a.cashier_session_id = :id AND a.status = 'pending') AS awaiting_verification,
    (SELECT coalesce(sum(amount), 0) FROM refunds WHERE cashier_session_id = :id AND status = 'paid') AS refunded`, { id: s.id });
  const r = rows[0];
  return { ...r, expected: money(cents(s.opening_float) + cents(r.taken) - cents(r.reversed) + cents(r.awaiting_verification) - cents(r.refunded)) };
};

export const closeSession = (actor, { countedCash, countDetail, differenceReason }) => db.transaction(async (trx) => {
  const s = await openRow(trx, actor);
  if (!s) throw new HttpError(409, 'You have no open session');
  if (countDetail && cents(total(countDetail, (c) => c.value * c.count)) !== cents(countedCash)) throw new HttpError(400, 'The notes and coins do not add up to the counted cash');
  const { expected } = await expectedCash(trx, s);
  // The expected figure is not shown first, so the count is an honest one.
  if (cents(expected) !== cents(countedCash) && !differenceReason) throw new HttpError(409, 'The count does not match the records. Count again, or explain the difference');
  const [after] = await trx('cashier_sessions').where({ id: s.id }).update({
    status: 'closed', closed_at: trx.fn.now(), expected_cash: expected, counted_cash: countedCash, count_detail: countDetail ? JSON.stringify(countDetail) : null, difference_reason: differenceReason ?? null,
  }).returning('*');
  await audit(trx, actor, 'cashier_session.closed', 'cashier_session', s.id, { after });
  return { ...after, difference: money(cents(countedCash) - cents(expected)) };
});

export const reviewSession = (actor, id, note) => db.transaction(async (trx) => {
  const s = await lock(trx, 'cashier_sessions', id, 'Session');
  if (s.status !== 'closed') throw new HttpError(409, `This session is ${s.status}`);
  if (s.cashier_id === actor.id) throw new HttpError(403, 'Someone else must review your session');
  const gap = cents(s.counted_cash) - cents(s.expected_cash);
  if (gap) {
    await post(trx, actor, {
      description: `Cash ${gap > 0 ? 'over' : 'short'} by ${sle(money(Math.abs(gap)))}: ${s.difference_reason}`, sourceType: 'cashier_session', sourceId: id, dims: { campus_id: s.campus_id },
      lines: gap > 0 ? [{ account: '#cash', debit: money(gap) }, { account: '#cash_variance', credit: money(gap) }] : [{ account: '#cash_variance', debit: money(-gap) }, { account: '#cash', credit: money(-gap) }],
    });
  }
  const [after] = await trx('cashier_sessions').where({ id }).update({ status: 'reviewed', reviewed_by: actor.id, reviewed_at: trx.fn.now(), review_note: note ?? null }).returning('*');
  await audit(trx, actor, 'cashier_session.reviewed', 'cashier_session', id, { after: { note, difference: money(gap) } });
  return after;
});

export const mySession = async (actor) => {
  const s = await db('cashier_sessions').where({ cashier_id: actor.id, status: 'open' }).first();
  return s ? { ...s, receipts: await receiptsIn(s.id) } : null;
};
const receiptsIn = (id) => db('payments as p').leftJoin('fee_payments as f', (j) => j.on('f.payment_id', 'p.id').andOnNull('f.reverses_id')).where('p.cashier_session_id', id)
  .select('p.id', 'p.reference', 'p.amount', 'p.status', 'f.receipt_number', 'p.initiated_at').orderBy('p.initiated_at');

export const listSessions = (f) => {
  const q = db('cashier_sessions as s').join('users as u', 'u.id', 's.cashier_id').join('persons as p', 'p.id', 'u.person_id').leftJoin('campuses as c', 'c.id', 's.campus_id')
    .select('s.*', 'c.name as campus_name', db.raw(`${fullNameSql()} as cashier_name, s.counted_cash - s.expected_cash as difference`));
  for (const [k, col] of Object.entries({ status: 's.status', cashierId: 's.cashier_id', campusId: 's.campus_id' })) if (f[k]) q.where(col, f[k]);
  return paginate(q, f, [{ column: 's.opened_at', order: 'desc' }, 's.id']);
};
export const getSession = async (actor, id) => {
  const s = await db('cashier_sessions').where({ id }).first();
  if (!s || (s.cashier_id !== actor.id && !can(actor, 'cashier.review') && !can(actor, 'ledger.read'))) throw new HttpError(404, 'Session not found');
  return { ...s, ...(s.status !== 'open' || s.cashier_id !== actor.id ? { totals: await expectedCash(db, s) } : {}), receipts: await receiptsIn(id) };
};
