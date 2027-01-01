// Fee schedules, invoices, receipts' use against invoices, and the student's account.
import db from '../config/db.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { notifyPerson } from '../services/notification.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { addDays, assertStudent, cents, find, fullNameSql, isOwnStudent, latestEnrolment, limitToStudents, lock, lockStudent, money, sle, thisYear, today, total } from './common.js';
import { post } from './ledger.js';
import { applyAwards } from './scholarships.js';

// ---- Fee types ----

export const listFeeTypes = () => db('fee_types as t').join('ledger_accounts as a', 'a.id', 't.income_account_id').select('t.*', 'a.code as account_code').orderBy('t.name');
export const saveFeeType = (actor, code, b) => db.transaction(async (trx) => {
  const before = await trx('fee_types').where({ code }).first();
  const account = b.incomeAccountId && await trx('ledger_accounts').where({ id: b.incomeAccountId, type: 'income', is_active: true }).first('id');
  if ((b.incomeAccountId || !before) && !account) throw new HttpError(400, 'Choose an active income account');
  const row = { code, name: before?.name, ...pick(b, ['name', 'incomeAccountId', 'isActive']) };
  const [t] = before ? await trx('fee_types').where({ code }).update(row).returning('*') : await trx('fee_types').insert(row).returning('*');
  await audit(trx, actor, 'fee_type.saved', 'fee_type', null, { before, after: t });
  return t;
});
const assertFeeTypes = async (trx, lines) => {
  const known = await trx('fee_types').where({ is_active: true }).pluck('code');
  const bad = lines.find((l) => !known.includes(l.feeType));
  if (bad) throw new HttpError(400, `Unknown fee type: ${bad.feeType}`);
};

// ---- Fee schedules (the approved kind of fee structure) ----

const SCHEDULE = ['name', 'programmeId', 'intakeId', 'campusId', 'courseId', 'academicYearId', 'studentCategory'];
const scheduleRow = async (trx, b, old = {}) => {
  const lines = (b.lines ?? old.particulars).map((l) => ({ label: l.label.trim(), feeType: l.feeType, amount: Number(l.amount) }));
  await assertFeeTypes(trx, lines);
  const category = b.studentCategory ?? old.student_category;
  if (category && !(await getSetting('fees.student_categories', trx)).includes(category)) throw new HttpError(400, 'Unknown student category');
  const instalments = (b.instalments ?? old.instalments ?? []).map((i) => ({ label: i.label, percent: Number(i.percent), ...(i.dueOn ? { dueOn: i.dueOn } : { dueInDays: i.dueInDays ?? 0 }) }));
  if (instalments.length && instalments.reduce((t, i) => t + cents(i.percent), 0) !== 10_000) throw new HttpError(400, 'Instalment percentages must add up to 100');
  return { ...pick(b, SCHEDULE), category: 'schedule', particulars: JSON.stringify(lines), total_amount: total(lines), instalments: JSON.stringify(instalments) };
};
const loadSchedule = async (conn, id, forUpdate) => {
  const q = conn('fee_structures').where({ id, category: 'schedule' });
  const s = await (forUpdate ? q.forUpdate() : q).first();
  if (!s) throw new HttpError(404, 'Fee schedule not found');
  return s;
};

export const listSchedules = (f) => {
  const q = db('fee_structures as f').where('f.category', 'schedule').leftJoin('programmes as p', 'p.id', 'f.programme_id').leftJoin('campuses as c', 'c.id', 'f.campus_id')
    .leftJoin('intakes as i', 'i.id', 'f.intake_id').leftJoin('courses as co', 'co.id', 'f.course_id').leftJoin('academic_years as y', 'y.id', 'f.academic_year_id')
    .select('f.*', 'p.name as programme_name', 'c.name as campus_name', 'i.name as intake_name', 'co.title as course_title', 'y.name as academic_year_name');
  for (const [k, col] of Object.entries({ status: 'f.status', programmeId: 'f.programme_id', intakeId: 'f.intake_id', campusId: 'f.campus_id', academicYearId: 'f.academic_year_id' })) if (f[k]) q.where(col, f[k]);
  return paginate(q, f, [{ column: 'f.created_at', order: 'desc' }, 'f.id']);
};
export const getSchedule = (id) => loadSchedule(db, id);
export const saveSchedule = (actor, id, b) => db.transaction(async (trx) => {
  const before = id && await loadSchedule(trx, id, true);
  if (before && before.status !== 'draft') throw new HttpError(409, 'Only a draft can change. Copy it into a new schedule instead');
  const row = await scheduleRow(trx, b, before || {});
  const [s] = id ? await trx('fee_structures').where({ id }).update(row).returning('*')
    : await trx('fee_structures').insert({ ...row, status: 'draft', created_by: actor.id }).returning('*');
  await audit(trx, actor, `fee_schedule.${id ? 'updated' : 'created'}`, 'fee_structure', s.id, { before, after: s });
  return s;
});
export const submitSchedule = (actor, id, reason) => db.transaction(async (trx) => {
  const s = await loadSchedule(trx, id, true);
  if (s.status !== 'draft') throw new HttpError(409, `This schedule is already ${s.status}`);
  await trx('fee_structures').where({ id }).update({ status: 'submitted' });
  return requestApproval(trx, actor, { kind: 'fee_schedule.approve', entityType: 'fee_structure', entityId: id, reason, payload: { name: s.name, total: s.total_amount } });
});
registerApproval('fee_schedule.approve', {
  permission: 'approve.fee_schedule',
  apply: async (trx, r, actor) => {
    await trx('fee_structures').where({ id: r.entity_id }).update({ status: 'active', approval_id: r.id });
    await audit(trx, actor, 'fee_schedule.approved', 'fee_structure', r.entity_id);
  },
  reject: (trx, r) => trx('fee_structures').where({ id: r.entity_id }).update({ status: 'draft' }),
});
export const retireSchedule = (actor, id) => db.transaction(async (trx) => {
  const s = await loadSchedule(trx, id, true);
  if (s.status !== 'active') throw new HttpError(409, 'Only an active schedule can be retired');
  const [after] = await trx('fee_structures').where({ id }).update({ status: 'retired' }).returning('*');
  await audit(trx, actor, 'fee_schedule.retired', 'fee_structure', id, { before: { status: s.status }, after: { status: 'retired' } });
  return after;
});

// Enrolments a schedule applies to. A course schedule applies to students registered on that course in the term.
const matching = (conn, s, termId) => {
  const q = conn('enrolments as e').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id')
    .leftJoin('student_finance_profiles as fp', 'fp.student_id', 's.id').leftJoin('intakes as i', 'i.id', 'e.intake_id')
    .whereIn('e.status', ['admitted', 'active']).select('e.*', 's.student_number', conn.raw(`${fullNameSql()} as student_name`)).orderBy('s.student_number');
  for (const k of ['programme_id', 'intake_id', 'campus_id']) if (s[k]) q.where(`e.${k}`, s[k]);
  if (s.student_category) q.whereRaw("coalesce(fp.category, 'standard') = ?", [s.student_category]);
  if (s.course_id) {
    q.whereExists(conn('course_registrations as r').whereRaw('r.enrolment_id = e.id').where({ 'r.course_id': s.course_id, 'r.term_id': termId }).whereNot('r.status', 'dropped').select(conn.raw('1')));
  }
  return q;
};

// Bills every matching student, or only those named. With preview, nothing is saved.
export const billSchedule = (actor, id, { termId, studentIds, preview }) => db.transaction(async (trx) => {
  const s = await loadSchedule(trx, id);
  if (s.status !== 'active') throw new HttpError(409, 'Only an approved, active schedule can be billed');
  if (!termId) throw new HttpError(400, 'termId is required');
  const term = await find(trx, 'academic_terms', termId, 'Term');
  if (s.academic_year_id && term.academic_year_id !== s.academic_year_id) throw new HttpError(409, 'That term is outside the academic year of this schedule');
  const list = await matching(trx, s, termId).modify((q) => { if (studentIds) q.whereIn('s.id', studentIds); });
  const missed = (studentIds ?? []).filter((x) => !list.some((e) => e.student_id === x));
  if (missed.length) throw new HttpError(409, 'Some students do not match this schedule', missed.map((x) => ({ field: x, message: 'Does not match' })));
  if (!preview) await lock(trx, 'fee_structures', id, 'Schedule'); // so two billing runs cannot overlap
  const done = new Set(await trx('student_invoices').where({ fee_structure_id: id, term_id: termId }).pluck('student_id'));
  const due = list.filter((e) => !done.has(e.student_id)).sort((a, b) => a.student_id.localeCompare(b.student_id));
  const brief = (e) => ({ studentId: e.student_id, studentNumber: e.student_number, name: e.student_name });
  const summary = { billed: due.length, alreadyBilled: list.length - due.length, totalAmount: money(cents(s.total_amount) * due.length) };
  if (preview) return { ...summary, preview: true, students: due.map(brief) };
  const invoices = [];
  for (const e of due) {
    await lockStudent(trx, e.student_id);
    invoices.push((await issueInvoice(trx, actor, {
      studentId: e.student_id, enrolment: e, lines: s.particulars, structureId: id, termId, courseId: s.course_id, academicYearId: term.academic_year_id, instalments: s.instalments,
    })).id);
  }
  return { ...summary, preview: false, invoices };
});

// ---- Invoices ----

const instalmentRows = async (trx, amount, instalments, dueOn) => {
  if (!instalments?.length) return [{ seq: 1, due_on: dueOn ?? addDays(today(), await getSetting('fees.invoice_due_days', trx)), amount }];
  let left = cents(amount);
  const rows = instalments.map((i, n) => {
    const part = n === instalments.length - 1 ? left : Math.min(left, Math.round((cents(amount) * i.percent) / 100));
    left -= part;
    return { label: i.label ?? null, due_on: i.dueOn ?? addDays(today(), i.dueInDays), amount: money(part) };
  }).filter((r) => r.amount > 0).sort((a, b) => a.due_on.localeCompare(b.due_on));
  return rows.map((r, n) => ({ ...r, seq: n + 1 }));
};
export const makePlan = async (trx, { invoiceId, kind, settledBefore = 0, approvalId = null, rows }) => {
  const [plan] = await trx('payment_plans').insert({ invoice_id: invoiceId, kind, settled_before: settledBefore, approval_id: approvalId }).returning('*');
  await trx('plan_instalments').insert(rows.map((r) => ({ ...r, plan_id: plan.id })));
  return plan;
};

// The one way an invoice is made. The caller holds the student lock.
// Returns null when this structure was already billed for the term.
export const issueInvoice = async (trx, actor, { studentId, enrolment, lines, kind = 'fees', note, classId, structureId, termId, courseId, academicYearId, instalments, dueOn, penaltyForId }) => {
  const e = enrolment ?? await latestEnrolment(trx, studentId);
  const department = e && (e.department_id ?? (await trx('programmes').where({ id: e.programme_id }).first('department_id'))?.department_id);
  const year = academicYearId ?? (termId ? (await find(trx, 'academic_terms', termId, 'Term')).academic_year_id : null);
  const typed = lines.map((l) => ({ ...l, feeType: l.feeType ?? 'tuition' }));
  await assertFeeTypes(trx, typed);
  const amount = total(typed);
  if (amount <= 0) throw new HttpError(400, 'An invoice must be for more than zero');
  const [invoice] = await trx('student_invoices').insert({
    invoice_number: await nextNumber(trx, 'invoice', thisYear()), student_id: studentId, class_id: classId ?? null, fee_structure_id: structureId ?? null, term_id: termId ?? null,
    kind, note: note ?? null, enrolment_id: e?.id ?? null, campus_id: e?.campus_id ?? null, programme_id: e?.programme_id ?? null, intake_id: e?.intake_id ?? null,
    course_id: courseId ?? null, academic_year_id: year, penalty_for_id: penaltyForId ?? null, lines: JSON.stringify(typed), total_amount: amount, created_by: actor.id,
  }).onConflict().ignore().returning('*');
  if (!invoice) return null;
  await makePlan(trx, { invoiceId: invoice.id, kind: 'standard', rows: await instalmentRows(trx, amount, instalments, dueOn) });
  const accounts = Object.fromEntries((await trx('fee_types')).map((t) => [t.code, t.income_account_id]));
  await post(trx, actor, {
    description: `Invoice ${invoice.invoice_number}`, sourceType: 'student_invoice', sourceId: invoice.id,
    dims: { campus_id: e?.campus_id, programme_id: e?.programme_id, department_id: department },
    lines: [{ account: '#receivables', debit: amount }, ...typed.map((l) => ({ account: accounts[l.feeType], credit: l.amount, memo: l.label }))],
  });
  await audit(trx, actor, 'invoice.issued', 'student_invoice', invoice.id, { after: { studentId, lines: typed } });
  if (kind === 'fees') await applyAwards(trx, actor, invoice);
  await useAccountCredit(trx, actor, studentId, invoice.id);
  const { balance } = await balanceOf(trx, invoice.id);
  const { person_id: personId } = await trx('students').where({ id: studentId }).first('person_id');
  await notifyPerson(trx, personId, 'invoice_issued', `Invoice ${invoice.invoice_number}`,
    `An invoice for ${sle(amount)} has been added to your account.${balance < amount ? ` After credits, ${sle(balance)} is left to pay.` : ''} Sign in to see the due dates.`, { category: 'finance' });
  return invoice;
};

export const createInvoice = (actor, b) => db.transaction(async (trx) => {
  await assertStudent(trx, actor, 'fees.manage', b.studentId);
  await lockStudent(trx, b.studentId);
  const lines = b.lines.map((l) => ({ label: l.label.trim(), feeType: l.feeType, amount: Number(l.amount) }));
  return (await issueInvoice(trx, actor, { studentId: b.studentId, lines, kind: 'other', note: b.note, termId: b.termId, dueOn: b.dueOn })).id;
});

export const balanceOf = (conn, invoiceId) => conn('invoice_balances').where({ invoice_id: invoiceId }).first();

const invoiceQuery = (conn = db) => conn('student_invoices as i').join('invoice_balances as b', 'b.invoice_id', 'i.id').join('students as s', 's.id', 'i.student_id').join('persons as p', 'p.id', 's.person_id')
  .leftJoin('programmes as pr', 'pr.id', 'i.programme_id').leftJoin('campuses as c', 'c.id', 'i.campus_id').leftJoin('academic_terms as t', 't.id', 'i.term_id')
  .select('i.*', 'b.paid', 'b.credited', 'b.balance', 's.student_number', 's.person_id', 'pr.name as programme_name', 'c.name as campus_name', 't.name as term_name', conn.raw(`${fullNameSql()} as student_name`))
  .select(conn.raw('(SELECT min(n.due_on) FROM instalment_balances n WHERE n.invoice_id = i.id AND n.outstanding > 0) AS next_due_on'));
const withStatus = ({ penalty_for_id, ...i }) => ({ ...i, status: i.balance <= 0 ? 'settled' : i.next_due_on < today() ? 'overdue' : i.balance < i.total_amount ? 'part_settled' : 'unpaid' });

export const listInvoices = async (actor, f) => {
  const q = limitToStudents(invoiceQuery(), actor, 'fees.read', 'i.student_id');
  const eq = { studentId: 'i.student_id', campusId: 'i.campus_id', programmeId: 'i.programme_id', intakeId: 'i.intake_id', termId: 'i.term_id', academicYearId: 'i.academic_year_id', kind: 'i.kind' };
  for (const [k, col] of Object.entries(eq)) if (f[k]) q.where(col, f[k]);
  if (f.status === 'settled') q.where('b.balance', '<=', 0);
  if (['open', 'overdue'].includes(f.status)) q.where('b.balance', '>', 0);
  if (f.status === 'overdue') q.whereExists(db('instalment_balances as n').whereRaw('n.invoice_id = i.id').where('n.outstanding', '>', 0).where('n.due_on', '<', today()).select(db.raw('1')));
  if (f.search) q.where((w) => w.whereILike('i.invoice_number', like(f.search)).orWhereILike('s.student_number', like(f.search)).orWhereRaw(`${fullNameSql()} ILIKE ?`, [like(f.search)]));
  const page = await paginate(q, f, [{ column: 'i.created_at', order: 'desc' }, 'i.id']);
  return { ...page, data: page.data.map(withStatus) };
};
export const getInvoice = async (actor, id) => {
  const i = await invoiceQuery().where('i.id', id).first();
  if (!i) throw new HttpError(404, 'Invoice not found');
  if (i.person_id !== actor.personId) await assertStudent(db, actor, 'fees.read', i.student_id);
  const [instalments, credits, receipts] = await Promise.all([
    db('instalment_balances').where({ invoice_id: id }).orderBy('seq'),
    db('student_credits').where({ invoice_id: id }).orderBy('created_at').select('id', 'credit_number', 'kind', 'amount', 'reason', 'reverses_id', 'created_at'),
    db('payment_allocations as a').join('fee_payments as f', 'f.id', 'a.fee_payment_id').where('a.invoice_id', id).groupBy('f.id').having(db.raw('sum(a.amount) <> 0'))
      .orderBy('f.created_at').select('f.id', 'f.receipt_number', 'f.method', 'f.created_at', db.raw('sum(a.amount) as amount')),
  ]);
  return { ...withStatus(i), instalments, credits, receipts };
};

// ---- Using money and credits ----

// What the student could be given back or have set against a new invoice.
export const availableCredit = async (conn, studentId) => {
  const { rows } = await conn.raw(`SELECT (SELECT coalesce(sum(amount), 0) FROM fee_payments WHERE student_id = :s)
    + (SELECT coalesce(sum(amount), 0) FROM student_credits WHERE student_id = :s)
    - (SELECT coalesce(sum(a.amount), 0) FROM payment_allocations a JOIN student_invoices i ON i.id = a.invoice_id WHERE i.student_id = :s)
    - (SELECT coalesce(sum(amount), 0) FROM refunds WHERE student_id = :s AND status NOT IN ('rejected', 'cancelled')) AS available`, { s: studentId });
  return rows[0].available;
};

// Sets unused receipts and credits against open invoices: the named one first, then the earliest due.
export const useAccountCredit = async (trx, actor, studentId, firstInvoiceId = null) => {
  let pool = cents(await availableCredit(trx, studentId));
  if (pool <= 0) return;
  const { rows: sources } = await trx.raw(`SELECT * FROM (
      SELECT f.id AS fee_payment_id, NULL::uuid AS credit_id, f.created_at, f.amount - coalesce((SELECT sum(amount) FROM payment_allocations a WHERE a.fee_payment_id = f.id), 0) AS unused
        FROM fee_payments f WHERE f.student_id = :s AND f.amount > 0 AND NOT EXISTS (SELECT 1 FROM fee_payments r WHERE r.reverses_id = f.id)
      UNION ALL SELECT NULL, c.id, c.created_at, c.amount - coalesce((SELECT sum(amount) FROM payment_allocations a WHERE a.credit_id = c.id), 0)
        FROM student_credits c WHERE c.student_id = :s AND c.amount > 0 AND NOT EXISTS (SELECT 1 FROM student_credits r WHERE r.reverses_id = c.id)
    ) x WHERE unused > 0 ORDER BY created_at`, { s: studentId });
  const { rows: invoices } = await trx.raw(`SELECT b.invoice_id, b.balance FROM invoice_balances b WHERE b.student_id = :s AND b.balance > 0
    ORDER BY (b.invoice_id = :first) IS TRUE DESC, (SELECT min(due_on) FROM instalment_balances n WHERE n.invoice_id = b.invoice_id AND n.outstanding > 0), b.invoice_id`, { s: studentId, first: firstInvoiceId });
  const rows = [];
  for (const inv of invoices) {
    let need = cents(inv.balance);
    for (const src of sources) {
      const part = Math.min(need, cents(src.unused), pool);
      if (part <= 0) continue;
      rows.push({ invoice_id: inv.invoice_id, fee_payment_id: src.fee_payment_id, credit_id: src.credit_id, amount: money(part), created_by: actor?.id ?? null });
      src.unused = money(cents(src.unused) - part);
      need -= part;
      pool -= part;
    }
  }
  if (rows.length) await trx('payment_allocations').insert(rows);
};

// Takes a receipt or credit off every invoice it settled. Fails if part of it has since been refunded.
export const releaseSource = async (trx, actor, studentId, key, id, amount) => {
  const used = await trx('payment_allocations').where({ [key]: id }).groupBy('invoice_id').having(trx.raw('sum(amount) > 0')).select('invoice_id', trx.raw('sum(amount) as amount'));
  const free = cents(await availableCredit(trx, studentId)) + cents(total(used));
  if (free < cents(amount)) throw new HttpError(409, 'Part of this amount has been refunded, or used elsewhere, so it cannot be reversed');
  if (used.length) await trx('payment_allocations').insert(used.map((u) => ({ invoice_id: u.invoice_id, [key]: id, amount: -u.amount, created_by: actor?.id ?? null })));
};

// ---- The student's account ----

const entries = (studentId, conn = db) => conn.raw(`
  SELECT created_at, 'invoice' AS type, invoice_number AS number, coalesce(note, 'Invoice') AS description, total_amount AS charge, 0::numeric AS credit, id FROM student_invoices WHERE student_id = :s
  UNION ALL SELECT created_at, kind, credit_number, reason, CASE WHEN amount < 0 THEN -amount ELSE 0 END, CASE WHEN amount > 0 THEN amount ELSE 0 END, id FROM student_credits WHERE student_id = :s
  UNION ALL SELECT created_at, CASE WHEN amount < 0 THEN 'reversal' ELSE 'payment' END, receipt_number, CASE WHEN amount < 0 THEN 'Payment reversed' ELSE 'Payment received' END,
    CASE WHEN amount < 0 THEN -amount ELSE 0 END, CASE WHEN amount > 0 THEN amount ELSE 0 END, id FROM fee_payments WHERE student_id = :s
  UNION ALL SELECT paid_at, 'refund', refund_number, 'Refund paid', amount, 0, id FROM refunds WHERE student_id = :s AND status = 'paid'
  ORDER BY 1, 3`, { s: studentId });

const person = (studentId, conn = db) => conn('students as s').join('persons as p', 'p.id', 's.person_id').leftJoin('student_finance_profiles as fp', 'fp.student_id', 's.id').where('s.id', studentId)
  .select('s.id', 's.student_number', 'p.email', conn.raw(`${fullNameSql()} as name`), conn.raw("coalesce(fp.category, 'standard') as category")).first();

const assertReader = async (actor, studentId) => { if (!(await isOwnStudent(db, actor, studentId))) await assertStudent(db, actor, 'fees.read', studentId); };

export const statement = async (actor, studentId, filters) => {
  await assertReader(actor, studentId);
  return statementOf(studentId, filters);
};
// No access check: for callers that made their own.
export const statementOf = async (studentId, { from, to } = {}) => {
  const rows = (await entries(studentId)).rows;
  let balance = 0;
  const all = rows.map((r) => {
    balance += cents(r.charge) - cents(r.credit);
    return { date: r.created_at.toISOString().slice(0, 10), type: r.type, number: r.number, description: r.description, charge: r.charge, credit: r.credit, balance: money(balance), entryId: r.id };
  });
  const before = from ? all.filter((r) => r.date < from) : [];
  const list = all.filter((r) => (!from || r.date >= from) && (!to || r.date <= to));
  const opening = before.at(-1)?.balance ?? 0;
  return { student: await person(studentId), from: from ?? null, to: to ?? today(), openingBalance: opening, entries: list, closingBalance: list.at(-1)?.balance ?? opening, currency: 'SLE', generatedAt: new Date() };
};

export const accountSummary = async (actor, studentId) => {
  await assertReader(actor, studentId);
  return accountSummaryOf(studentId);
};
export const accountSummaryOf = async (studentId) => {
  const [student, sums, available, instalments, holds] = await Promise.all([
    person(studentId),
    db('invoice_balances').where({ student_id: studentId }).select(db.raw('coalesce(sum(total_amount),0) billed, coalesce(sum(paid),0) paid, coalesce(sum(credited),0) credited, coalesce(sum(balance),0) outstanding')).first(),
    availableCredit(db, studentId),
    db('instalment_balances as n').join('student_invoices as i', 'i.id', 'n.invoice_id').where('n.student_id', studentId).where('n.outstanding', '>', 0).orderBy(['n.due_on', 'i.invoice_number', 'n.seq'])
      .select('n.invoice_id', 'i.invoice_number', 'n.seq', 'n.label', 'n.due_on', 'n.amount', 'n.outstanding'),
    db('financial_holds').where({ student_id: studentId }).whereNull('released_at').select('id', 'services', 'reason', 'placed_at'),
  ]);
  const overdue = instalments.filter((i) => i.due_on < today());
  return { student, ...sums, creditAvailable: available, finalLiability: money(cents(sums.billed) - cents(sums.credited)), overdue: total(overdue, (i) => i.outstanding), instalments, holds, currency: 'SLE', generatedAt: new Date() };
};

export const setCategory = (actor, studentId, category) => db.transaction(async (trx) => {
  await assertStudent(trx, actor, 'fees.manage', studentId);
  if (!(await getSetting('fees.student_categories', trx)).includes(category)) throw new HttpError(400, 'Unknown student category');
  const before = await trx('student_finance_profiles').where({ student_id: studentId }).first();
  await trx('student_finance_profiles').insert({ student_id: studentId, category }).onConflict('student_id').merge({ category, updated_at: trx.fn.now() });
  await audit(trx, actor, 'student.fee_category_set', 'student', studentId, { before, after: { category } });
});
