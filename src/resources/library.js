// Catalogue, copies, loans, reservations, charges and digital resources.
import db from '../config/db.js';
import { addDays, assertStudent, cents, find, fullNameSql, lock, lockStudent, money, sle, today } from '../finance/common.js';
import { issueInvoice } from '../finance/invoices.js';
import { registerClearance } from '../hr/lifecycle.js';
import { assertCan, can, has, scopeQuery } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { registerPersonalData } from '../services/privacy.service.js';
import { once, registerExpiry } from '../services/reminder.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { assertAt, assertPlace, isStaff, words } from './common.js';

// ---- Catalogue ----

const AVAILABLE = `c.status = 'in_use' AND NOT EXISTS (SELECT 1 FROM library_loans l WHERE l.copy_id = c.id AND l.returned_at IS NULL) AND NOT EXISTS (SELECT 1 FROM library_reservations r WHERE r.copy_id = c.id AND r.status = 'ready')`;
export const searchCatalogue = (f) => {
  const q = db('library_items as i').whereNull('i.withdrawn_at').select('i.*', db.raw(`(SELECT count(*) FROM library_copies c WHERE c.item_id = i.id AND c.status <> 'withdrawn') AS copies,
    (SELECT count(*) FROM library_copies c WHERE c.item_id = i.id AND ${AVAILABLE}) AS available`));
  if (f.search) {
    const s = like(f.search);
    q.where((w) => w.whereILike('i.title', s).orWhereILike('i.subtitle', s).orWhereILike('i.isbn', s).orWhereILike('i.call_number', s).orWhereRaw("array_to_string(i.authors, ' ') ILIKE ?", [s]).orWhereRaw("array_to_string(i.subjects, ' ') ILIKE ?", [s]));
  }
  if (f.kind) q.where('i.kind', f.kind);
  if (f.campusId) q.whereExists(db('library_copies as k').whereRaw('k.item_id = i.id').where('k.campus_id', f.campusId).whereNot('k.status', 'withdrawn'));
  if (f.available === 'true') q.whereRaw(`EXISTS (SELECT 1 FROM library_copies c WHERE c.item_id = i.id AND ${AVAILABLE})`);
  return paginate(q, f, ['i.title', 'i.id']);
};
export const getItem = async (actor, id) => {
  const i = await find(db, 'library_items', id, 'Item');
  const staff = has(actor, 'library.read');
  const copies = await db('library_copies as c').join('campuses as p', 'p.id', 'c.campus_id').where('c.item_id', id).whereNot('c.status', 'withdrawn').orderBy('c.barcode')
    .select('c.id', 'c.campus_id', 'p.name as campus_name', 'c.shelf', 'c.status', db.raw(`(${AVAILABLE}) AS available, (SELECT l.due_on FROM library_loans l WHERE l.copy_id = c.id AND l.returned_at IS NULL) AS due_on`), ...(staff ? ['c.barcode', 'c.condition', 'c.cost', 'c.acquired_on'] : []));
  const { n } = await db('library_reservations').where({ item_id: id, status: 'waiting' }).count({ n: '*' }).first();
  return { ...i, copies, people_waiting: n };
};
const ITEM = ['kind', 'title', 'subtitle', 'authors', 'isbn', 'publisher', 'publishedYear', 'edition', 'language', 'subjects', 'callNumber', 'description', 'referenceOnly'];
export const saveItem = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'library_items', id, 'Item');
  const row = pick(b, ITEM);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [i] = id ? await trx('library_items').where({ id }).update(row).returning('*') : await trx('library_items').insert(row).returning('*');
  await audit(trx, actor, `library_item.${id ? 'updated' : 'created'}`, 'library_item', i.id, { before, after: i });
  return i;
});
export const withdrawItem = (actor, id) => db.transaction(async (trx) => {
  await lock(trx, 'library_items', id, 'Item');
  if (await trx('library_copies as c').join('library_loans as l', 'l.copy_id', 'c.id').where('c.item_id', id).whereNull('l.returned_at').first('l.id')) throw new HttpError(409, 'A copy is still on loan');
  await trx('library_items').where({ id }).update({ withdrawn_at: trx.fn.now() });
  await trx('library_copies').where({ item_id: id }).update({ status: 'withdrawn' });
  await trx('library_reservations').where({ item_id: id }).whereIn('status', ['waiting', 'ready']).update({ status: 'cancelled', closed_at: trx.fn.now() });
  await audit(trx, actor, 'library_item.withdrawn', 'library_item', id);
});
export const addCopies = (actor, itemId, copies) => db.transaction(async (trx) => {
  const i = await find(trx, 'library_items', itemId, 'Item');
  if (i.withdrawn_at) throw new HttpError(409, 'This item has been withdrawn');
  for (const campusId of new Set(copies.map((c) => c.campusId))) { assertCan(actor, 'library.manage', { campusId }); await assertPlace(trx, { campusId }); }
  const rows = await trx('library_copies').insert(copies.map((c) => ({ ...pick(c, ['campusId', 'barcode', 'shelf', 'condition', 'cost', 'acquiredOn']), item_id: itemId }))).returning('*');
  await audit(trx, actor, 'library_copies.added', 'library_item', itemId, { after: { barcodes: rows.map((r) => r.barcode) } });
  for (const r of rows) await offerCopy(trx, r);
  return rows;
});
export const updateCopy = (actor, id, b) => db.transaction(async (trx) => {
  const before = await lock(trx, 'library_copies', id, 'Copy');
  assertAt(actor, 'library.manage', before, 'Copy');
  const row = pick(b, ['campusId', 'shelf', 'condition', 'status', 'cost']);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  if (row.campus_id) assertCan(actor, 'library.manage', { campusId: row.campus_id });
  if ((row.status || row.campus_id) && await trx('library_loans').where({ copy_id: id }).whereNull('returned_at').first('id')) throw new HttpError(409, 'This copy is on loan. Take it back first');
  const [after] = await trx('library_copies').where({ id }).update(row).returning('*');
  if (row.status || row.campus_id) { await releaseHold(trx, id); await offerCopy(trx, after); }
  await audit(trx, actor, 'library_copy.updated', 'library_item', after.item_id, { before, after });
  return after;
});

// ---- Borrowers ----

const STAFF_JOIN = "u.portal_role IN ('super_admin','admin','lecturer') AND sp.employment_status <> 'left'";
const people = (conn = db) => conn('persons as p').leftJoin('users as u', 'u.person_id', 'p.id').leftJoin('staff_profiles as sp', 'sp.user_id', 'u.id').leftJoin('students as s', 's.person_id', 'p.id')
  .select('p.id as person_id', 's.id as student_id', 's.student_number', 'sp.employee_id', conn.raw(`${fullNameSql()} as full_name, coalesce(u.email, p.email) as email, CASE WHEN ${STAFF_JOIN} THEN 'staff' WHEN s.id IS NOT NULL THEN 'student' END as kind`));
export const findBorrowers = (f) => {
  if (!f.search || f.search.trim().length < 2) throw new HttpError(400, 'Type at least two characters');
  const s = like(f.search.trim());
  return people().where((w) => w.whereNotNull('s.id').orWhereRaw(`(${STAFF_JOIN})`)).where((w) => w.whereILike('s.student_number', s).orWhereILike('sp.employee_id', s).orWhereILike('u.email', s).orWhereRaw(`${fullNameSql()} ILIKE ?`, [s])).orderBy('p.last_name').limit(20);
};
const borrower = async (conn, personId) => {
  const p = await people(conn).where('p.id', personId).first();
  if (!p?.kind) throw new HttpError(404, 'Borrower not found');
  return p;
};
// Students with enrolments need one that is still running. Students added without an enrolment are accepted.
const assertMayBorrow = async (trx, p) => {
  if (p.kind !== 'student') return;
  const states = await trx('enrolments').where({ student_id: p.student_id }).pluck('status');
  if (states.length && !states.some((s) => ['admitted', 'active'].includes(s))) throw new HttpError(409, 'This student is no longer enrolled');
};
const loans = (conn = db) => conn('library_loans as l').join('library_copies as c', 'c.id', 'l.copy_id').join('library_items as i', 'i.id', 'c.item_id').join('persons as p', 'p.id', 'l.person_id')
  .select('l.*', 'c.barcode', 'c.campus_id', 'i.id as item_id', 'i.title', 'i.authors', conn.raw(`${fullNameSql()} as borrower_name, (l.returned_at IS NULL AND l.due_on < ?::date) as overdue`, [today()]));
const charges = (conn = db) => conn('library_charges as h').join('library_loans as l', 'l.id', 'h.loan_id').join('library_copies as c', 'c.id', 'l.copy_id').join('library_items as i', 'i.id', 'c.item_id').join('persons as p', 'p.id', 'l.person_id')
  .select('h.*', 'l.person_id', 'l.borrower_kind', 'c.campus_id', 'i.title', conn.raw(`${fullNameSql()} as borrower_name`));
const reservations = (conn = db) => conn('library_reservations as r').join('library_items as i', 'i.id', 'r.item_id').join('persons as p', 'p.id', 'r.person_id').join('campuses as k', 'k.id', 'r.campus_id').leftJoin('library_copies as c', 'c.id', 'r.copy_id')
  .select('r.*', 'i.title', 'k.name as campus_name', 'c.barcode', conn.raw(`${fullNameSql()} as borrower_name`));
const accountOf = async (personId) => ({
  loans: await loans().where('l.person_id', personId).whereNull('l.returned_at').orderBy('l.due_on'),
  reservations: await reservations().where('r.person_id', personId).whereIn('r.status', ['waiting', 'ready']).orderBy('r.created_at'),
  charges: await charges().where('l.person_id', personId).where('h.status', 'due').orderBy('h.created_at'),
});
export const borrowerAccount = async (personId) => ({ ...await borrower(db, personId), ...await accountOf(personId) });
export const myLibrary = async (actor) => ({ ...await accountOf(actor.personId), history: await loans().where('l.person_id', actor.personId).whereNotNull('l.returned_at').orderBy('l.returned_at', 'desc').limit(50) });

// ---- Loans ----

const ruleFor = async (conn, kind) => (await getSetting('library.loan_rules', conn))[kind];
export const issueLoan = (actor, { barcode, personId, dueOn }) => db.transaction(async (trx) => {
  const copy = await trx('library_copies').where({ barcode }).forUpdate().first();
  if (!copy) throw new HttpError(404, 'No copy has this barcode');
  assertCan(actor, 'library.manage', { campusId: copy.campus_id });
  const item = await trx('library_items').where({ id: copy.item_id }).first();
  if (copy.status !== 'in_use' || item.withdrawn_at) throw new HttpError(409, `This copy is ${copy.status === 'in_use' ? 'withdrawn' : words(copy.status)}`);
  if (item.reference_only) throw new HttpError(409, 'This item is for reference in the library only');
  await trx('persons').where({ id: personId }).forUpdate().first('id'); // two desks cannot both use the last place
  const p = await borrower(trx, personId);
  await assertMayBorrow(trx, p);
  if (await trx('library_loans').where({ copy_id: copy.id }).whereNull('returned_at').first('id')) throw new HttpError(409, 'This copy is already on loan');
  const hold = await trx('library_reservations').where({ copy_id: copy.id, status: 'ready' }).first();
  if (hold && hold.person_id !== personId) throw new HttpError(409, `This copy is kept for someone else until ${hold.keep_until}`);
  const rule = await ruleFor(trx, p.kind);
  const open = await trx('library_loans').where({ person_id: personId }).whereNull('returned_at');
  if (open.length >= rule.maxLoans) throw new HttpError(409, `${p.full_name} already has ${open.length} loans, the most allowed`);
  if (open.some((l) => l.due_on < today()) && await getSetting('library.block_when_overdue', trx)) throw new HttpError(409, `${p.full_name} has something overdue`);
  if (dueOn && (dueOn < today() || dueOn > addDays(today(), rule.days))) throw new HttpError(400, `The due date must be within ${rule.days} days`);
  const [l] = await trx('library_loans').insert({ copy_id: copy.id, person_id: personId, borrower_kind: p.kind, issued_by: actor.id, due_on: dueOn ?? addDays(today(), rule.days) }).returning('*');
  const own = await trx('library_reservations').where({ item_id: item.id, person_id: personId }).whereIn('status', ['waiting', 'ready']).first();
  if (own) {
    await trx('library_reservations').where({ id: own.id }).update({ status: 'collected', closed_at: trx.fn.now() });
    if (own.status === 'ready' && own.copy_id !== copy.id) await offerCopy(trx, await trx('library_copies').where({ id: own.copy_id }).first());
  }
  await audit(trx, actor, 'library.issued', 'library_loan', l.id, { after: { barcode, personId, dueOn: l.due_on } });
  return loans(trx).where('l.id', l.id).first();
});

const openLoan = async (trx, id) => {
  const l = await lock(trx, 'library_loans', id, 'Loan');
  if (l.returned_at) throw new HttpError(409, 'This loan is already closed');
  return { ...l, copy: await trx('library_copies').where({ id: l.copy_id }).first() };
};
// By the borrower online, or at the desk.
export const renewLoan = (actor, id) => db.transaction(async (trx) => {
  const l = await openLoan(trx, id);
  if (l.person_id !== actor.personId) assertAt(actor, 'library.manage', l.copy, 'Loan');
  const rule = await ruleFor(trx, l.borrower_kind);
  if (l.due_on < today()) throw new HttpError(409, 'This is overdue. Please bring it back');
  if (l.renewals >= rule.maxRenewals) throw new HttpError(409, 'This loan cannot be renewed again');
  if (await trx('library_reservations').where({ item_id: l.copy.item_id, campus_id: l.copy.campus_id, status: 'waiting' }).first('id')) throw new HttpError(409, 'Someone is waiting for this item');
  await trx('library_loans').where({ id }).update({ due_on: addDays(today(), rule.days), renewals: l.renewals + 1 });
  await audit(trx, actor, 'library.renewed', 'library_loan', id);
  return loans(trx).where('l.id', id).first();
});
const addCharge = async (trx, actor, l, reason, amount) => {
  if (!amount) return;
  await trx('library_charges').insert({ loan_id: l.id, reason, amount, created_by: actor.id });
  await notifyPerson(trx, l.person_id, 'library_charge', 'A library charge', `A charge of ${sle(amount)} was added (${reason}). You can ask the library about it.`);
};
// outcome: returned, damaged or lost. `charge` is what the library asks for damage or loss; the copy's cost is used for a loss when it is left out.
export const closeLoan = (actor, id, { outcome, condition, charge, note }) => db.transaction(async (trx) => {
  const l = await openLoan(trx, id);
  assertAt(actor, 'library.manage', l.copy, 'Loan');
  await trx('library_loans').where({ id }).update({ returned_at: trx.fn.now(), returned_to: actor.id, outcome, note: note ?? null });
  const status = { returned: 'in_use', damaged: 'repair', lost: 'lost' }[outcome];
  const [copy] = await trx('library_copies').where({ id: l.copy_id }).update({ status, ...(condition ? { condition } : {}) }).returning('*');
  const perDay = await getSetting('library.fine_per_day', trx);
  const late = Math.round((Date.parse(today()) - Date.parse(l.due_on)) / 86_400_000);
  if (perDay && late > 0) {
    const most = await getSetting('library.fine_maximum', trx);
    const due = cents(perDay) * late;
    await addCharge(trx, actor, l, 'late', money(most ? Math.min(due, cents(most)) : due));
  }
  if (outcome !== 'returned') await addCharge(trx, actor, l, outcome, charge ?? (outcome === 'lost' ? copy.cost : null));
  const reservation = await offerCopy(trx, copy);
  await audit(trx, actor, `library.${outcome}`, 'library_loan', id, { after: { late: Math.max(0, late), charge } });
  return { ...await loans(trx).where('l.id', id).first(), days_late: Math.max(0, late), charges: await trx('library_charges').where({ loan_id: id }), keep_for: reservation };
});
export const returnByBarcode = async (actor, { barcode, ...b }) => {
  const l = await db('library_loans as l').join('library_copies as c', 'c.id', 'l.copy_id').where('c.barcode', barcode).whereNull('l.returned_at').first('l.id');
  if (!l) throw new HttpError(404, 'No open loan for this barcode');
  return closeLoan(actor, l.id, b);
};
export const listLoans = (actor, f) => {
  const q = scopeQuery(loans(), actor, 'library.read', { campusId: 'c.campus_id' });
  if (f.status === 'overdue') q.whereNull('l.returned_at').where('l.due_on', '<', today());
  else if (f.status === 'open' || !f.status) q.whereNull('l.returned_at');
  else if (f.status === 'closed') q.whereNotNull('l.returned_at');
  if (f.campusId) q.where('c.campus_id', f.campusId);
  return paginate(q, f, ['l.due_on', 'l.id']);
};

// ---- Reservations ----

// Gives a free copy to whoever has waited longest at its campus.
const offerCopy = async (trx, copy) => {
  if (copy.status !== 'in_use' || await trx('library_loans').where({ copy_id: copy.id }).whereNull('returned_at').first('id')) return null;
  const next = await trx('library_reservations').where({ item_id: copy.item_id, campus_id: copy.campus_id, status: 'waiting' }).orderBy('created_at').forUpdate().first();
  if (!next) return null;
  const keepUntil = addDays(today(), await getSetting('library.hold_days', trx));
  await trx('library_reservations').where({ id: next.id }).update({ status: 'ready', copy_id: copy.id, keep_until: keepUntil });
  const { title } = await trx('library_items').where({ id: copy.item_id }).first('title');
  await notifyPerson(trx, next.person_id, 'library_ready', `Ready to collect: ${title}`, `${title} is kept for you until ${keepUntil}.`);
  return reservations(trx).where('r.id', next.id).first();
};
// Puts a hold back in the queue when its copy is no longer there. It keeps its place, because the queue follows created_at.
const releaseHold = (trx, copyId) => trx('library_reservations').where({ copy_id: copyId, status: 'ready' }).update({ status: 'waiting', copy_id: null, keep_until: null });
export const reserve = (actor, itemId, { campusId, personId = actor.personId }) => db.transaction(async (trx) => {
  if (personId !== actor.personId) assertCan(actor, 'library.manage', { campusId });
  const item = await lock(trx, 'library_items', itemId, 'Item');
  await assertMayBorrow(trx, await borrower(trx, personId));
  if (item.withdrawn_at || item.reference_only) throw new HttpError(409, 'This item cannot be borrowed');
  const copies = await trx('library_copies as c').where({ 'c.item_id': itemId, 'c.campus_id': campusId, 'c.status': 'in_use' }).select('c.id', trx.raw(`(${AVAILABLE}) AS available`));
  if (!copies.length) throw new HttpError(409, 'This campus has no copy to lend');
  if (copies.some((c) => c.available)) throw new HttpError(409, 'A copy is on the shelf. It can be borrowed now');
  if (await trx('library_loans as l').join('library_copies as c', 'c.id', 'l.copy_id').where({ 'l.person_id': personId, 'c.item_id': itemId }).whereNull('l.returned_at').first('l.id')) throw new HttpError(409, 'You already have a copy');
  const [r] = await trx('library_reservations').insert({ item_id: itemId, person_id: personId, campus_id: campusId }).onConflict().ignore().returning('*');
  if (!r) throw new HttpError(409, 'This item is already reserved for this person');
  await audit(trx, actor, 'library.reserved', 'library_item', itemId, { after: { personId } });
  return r;
});
export const cancelReservation = (actor, id) => db.transaction(async (trx) => {
  const r = await lock(trx, 'library_reservations', id, 'Reservation');
  if (r.person_id !== actor.personId) assertAt(actor, 'library.manage', r, 'Reservation');
  if (!['waiting', 'ready'].includes(r.status)) throw new HttpError(409, `This reservation is already ${r.status}`);
  await closeReservation(trx, r, 'cancelled');
  await audit(trx, actor, 'library.reservation_cancelled', 'library_item', r.item_id);
});
const closeReservation = async (trx, r, status) => {
  await trx('library_reservations').where({ id: r.id }).update({ status, closed_at: trx.fn.now() });
  if (r.copy_id) await offerCopy(trx, await trx('library_copies').where({ id: r.copy_id }).first());
};
export const listReservations = (actor, f) => scopeQuery(reservations(), actor, 'library.read', { campusId: 'r.campus_id' }).whereIn('r.status', f.status ? [f.status] : ['waiting', 'ready']).orderBy('r.created_at').limit(500);
export const expireHolds = async () => {
  const due = await db('library_reservations').where({ status: 'ready' }).where('keep_until', '<', today()).pluck('id');
  for (const id of due) await db.transaction(async (trx) => { const r = await lock(trx, 'library_reservations', id, 'Reservation'); if (r.status === 'ready') await closeReservation(trx, r, 'expired'); });
  return due.length;
};
export const remindBorrowers = async () => {
  const marks = [...await getSetting('library.reminder_days')].sort((a, b) => b - a);
  const open = marks.length ? await loans().whereNull('l.returned_at').where('l.due_on', '<=', addDays(today(), -marks.at(-1))) : [];
  let n = 0;
  for (const l of open) {
    const mark = marks.find((m) => addDays(l.due_on, m) <= today());
    n += await db.transaction((trx) => once(trx, 'library_loan', l.id, `${l.due_on}:${mark}`, () => notifyPerson(trx, l.person_id, 'library_reminder', `${l.overdue ? 'Overdue' : 'Due soon'}: ${l.title}`,
      `${l.title} ${l.overdue ? 'was' : 'is'} due back on ${l.due_on}.${l.overdue ? ' Please return it.' : ' You may be able to renew it online.'}`)));
  }
  return n;
};

// ---- Charges ----

export const listCharges = (actor, f) => {
  const q = charges();
  if (!can(actor, 'fees.manage')) scopeQuery(q, actor, 'library.read', { campusId: 'c.campus_id' });
  return paginate(q.where('h.status', f.status ?? 'due'), f, ['h.created_at', 'h.id']);
};
const dueCharge = async (trx, id) => {
  await lock(trx, 'library_charges', id, 'Charge');
  const c = await charges(trx).where('h.id', id).first();
  if (c.status !== 'due') throw new HttpError(409, `This charge is already ${c.status}`);
  return c;
};
// Finance turns a charge into an ordinary invoice, so it is paid and receipted like any fee.
export const billCharge = (actor, id) => db.transaction(async (trx) => {
  const c = await dueCharge(trx, id);
  const s = await trx('students').where({ person_id: c.person_id }).first('id');
  if (c.borrower_kind !== 'student' || !s) throw new HttpError(409, 'Only a student\'s charge can go on a fee account');
  await assertStudent(trx, actor, 'fees.manage', s.id);
  await lockStudent(trx, s.id);
  const invoice = await issueInvoice(trx, actor, { studentId: s.id, lines: [{ label: `Library: ${c.title} (${c.reason})`.slice(0, 200), feeType: 'library_charge', amount: c.amount }], kind: 'other', note: 'Library charge' });
  await trx('library_charges').where({ id }).update({ status: 'billed', invoice_id: invoice.id });
  await audit(trx, actor, 'library_charge.billed', 'library_charge', id, { after: { invoiceId: invoice.id } });
  return { invoiceId: invoice.id };
});
export const requestWaiver = (actor, id, reason) => db.transaction(async (trx) => {
  const c = await dueCharge(trx, id);
  assertAt(actor, 'library.manage', c, 'Charge');
  return requestApproval(trx, actor, { kind: 'library.waiver', entityType: 'library_charge', entityId: id, reason, payload: { amount: c.amount, title: c.title }, scope: { campusId: c.campus_id } });
});
registerApproval('library.waiver', {
  permission: 'approve.library_waiver',
  apply: async (trx, r, actor) => {
    await dueCharge(trx, r.entity_id);
    await trx('library_charges').where({ id: r.entity_id }).update({ status: 'waived', approval_id: r.id });
    await audit(trx, actor, 'library_charge.waived', 'library_charge', r.entity_id);
  },
});

// ---- Digital resources ----

const DIGITAL = ['title', 'description', 'provider', 'url', 'licence', 'licenceNote', 'openTo', 'programmeIds', 'namedUsers', 'startsOn', 'expiresOn', 'campusId'];
export const saveDigital = (actor, id, b, file) => db.transaction(async (trx) => {
  const before = id && await lock(trx, 'digital_resources', id, 'Resource');
  const row = pick(b, DIGITAL);
  if (!id && Boolean(file) === Boolean(row.url)) throw new HttpError(400, 'Give either a url or a file');
  if (file) Object.assign(row, { file_id: (await saveFile(trx, file, actor.id, { office: true })).id, url: null });
  else if (row.url) row.file_id = null;
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const [r] = id ? await trx('digital_resources').where({ id }).update(row).returning('*') : await trx('digital_resources').insert({ ...row, created_by: actor.id }).returning('*');
  await audit(trx, actor, `digital_resource.${id ? 'updated' : 'created'}`, 'digital_resource', r.id, { before, after: r });
  return r;
});
export const withdrawDigital = (actor, id) => db.transaction(async (trx) => {
  await lock(trx, 'digital_resources', id, 'Resource');
  await trx('digital_resources').where({ id }).update({ withdrawn_at: trx.fn.now() });
  await audit(trx, actor, 'digital_resource.withdrawn', 'digital_resource', id);
});
// Only what the licence lets this person open. Wrapped in an object, because awaiting a bare query would run it.
const openTo = async (conn, actor) => {
  const q = conn('digital_resources as r').whereNull('r.withdrawn_at').where((w) => w.whereNull('r.starts_on').orWhere('r.starts_on', '<=', today())).where((w) => w.whereNull('r.expires_on').orWhere('r.expires_on', '>=', today()));
  if (isStaff(actor)) return { q: q.whereRaw("'staff' = ANY (r.open_to)") };
  if (actor.role !== 'student') return { q: q.whereRaw('false') };
  const mine = await conn('enrolments as e').join('students as s', 's.id', 'e.student_id').where('s.person_id', actor.personId).whereIn('e.status', ['admitted', 'active']).select('e.programme_id', 'e.campus_id');
  return { q: q.whereRaw("'student' = ANY (r.open_to)").where((w) => w.whereRaw('cardinality(r.programme_ids) = 0').orWhereRaw('r.programme_ids && ?::uuid[]', [mine.map((m) => m.programme_id)]))
    .where((w) => w.whereNull('r.campus_id').orWhereIn('r.campus_id', mine.map((m) => m.campus_id))) };
};
export const listDigital = async (actor, f) => {
  if (f.all === 'true' && has(actor, 'library.manage')) return paginate(db('digital_resources as r').select('r.*', db.raw('(SELECT count(*) FROM digital_access a WHERE a.resource_id = r.id) AS users, (SELECT coalesce(sum(a.times), 0) FROM digital_access a WHERE a.resource_id = r.id) AS openings')), f, ['r.title', 'r.id']);
  const { q } = await openTo(db, actor);
  q.select('r.id', 'r.title', 'r.description', 'r.provider', 'r.licence', 'r.expires_on', db.raw('r.file_id IS NOT NULL AS is_file'));
  if (f.search) q.where((w) => w.whereILike('r.title', like(f.search)).orWhereILike('r.description', like(f.search)));
  return paginate(q, f, ['r.title', 'r.id']);
};
export const openDigital = (actor, id) => db.transaction(async (trx) => {
  const r = await (await openTo(trx, actor)).q.where('r.id', id).forUpdate().first('r.*');
  if (!r) throw new HttpError(404, 'Resource not found');
  const known = await trx('digital_access').where({ resource_id: id, user_id: actor.id }).first('times');
  if (!known && r.named_users && (await trx('digital_access').where({ resource_id: id }).count({ n: '*' }).first()).n >= r.named_users) throw new HttpError(409, 'Every place on this licence is taken. Ask the library');
  await trx('digital_access').insert({ resource_id: id, user_id: actor.id }).onConflict(['resource_id', 'user_id']).merge({ last_opened_at: trx.fn.now(), times: (known?.times ?? 0) + 1 });
  return r;
});
export const digitalFile = async (actor, id) => {
  const r = await openDigital(actor, id);
  if (!r.file_id) throw new HttpError(404, 'This resource is a link');
  return r.file_id;
};
export const freeDigitalPlace = (actor, id, userId) => db.transaction(async (trx) => {
  if (!(await trx('digital_access').where({ resource_id: id, user_id: userId }).del())) throw new HttpError(404, 'This person has not used the resource');
  await audit(trx, actor, 'digital_resource.place_freed', 'digital_resource', id, { before: { userId } });
});
registerExpiry('digital_resource', { permission: 'library.manage', rows: (c, until) => c('digital_resources').whereNull('withdrawn_at').where('expires_on', '<=', until).select('id', 'expires_on', 'campus_id', c.raw("'The licence for ' || title as title")) });

registerClearance('Library', async (c, s) => [
  ...(await loans(c).where('l.person_id', s.personId).whereNull('l.returned_at')).map((l) => `Has ${l.title} (${l.barcode}), due ${l.due_on}`),
  ...(await charges(c).where('l.person_id', s.personId).where('h.status', 'due')).map((h) => `Owes ${sle(h.amount)} for ${h.title}`),
]);
registerPersonalData('libraryLoans', (c, s) => s.personId && loans(c).where('l.person_id', s.personId).clearSelect().select('i.title', 'l.issued_at', 'l.due_on', 'l.returned_at', 'l.outcome'));

export const libraryReport = (actor) => scopeQuery(db('report_library as r').join('campuses as c', 'c.id', 'r.campus_id'), actor, 'library.read', { campusId: 'r.campus_id' }).select('r.*', 'c.name as campus_name');
