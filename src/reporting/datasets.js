// The record sets that KPIs are worked out from. Each is a query with one row per thing counted, and the columns it can be filtered by.
// basis: 'period' counts things dated inside from..to. 'now' is the position at this moment. 'end' is the position at the end of the period.
import { budgetReport } from '../finance/budgets.js';
import { getSetting } from '../services/settings.service.js';

const PLACE = { campusId: 'campus_id', departmentId: 'department_id', programmeId: 'programme_id' };
const STUDY = { ...PLACE, intakeId: 'intake_id', cohortId: 'cohort_id' };
const ENROLMENT = 'e.campus_id, pr.department_id, e.programme_id, e.intake_id, e.cohort_id, e.delivery_mode';
// Matches subjectBase in subjectAccess.service.js, so a figure here covers the same classes staff can open.
const SUBJECT = 'coalesce(o.campus_id, i.campus_id) AS campus_id, pr.department_id, i.programme_id, i.id AS intake_id, co.id AS cohort_id';
const SUBJECT_JOINS = `LEFT JOIN course_offerings o ON o.id = s.offering_id LEFT JOIN cohorts co ON co.id = coalesce(o.cohort_id, c.cohort_id)
  LEFT JOIN intakes i ON i.id = co.intake_id LEFT JOIN programmes pr ON pr.id = i.programme_id`;
const LATEST = (student) => `LEFT JOIN LATERAL (SELECT e.*, pr.department_id FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id WHERE e.student_id = ${student}
  ORDER BY (e.status IN ('admitted','active')) DESC, e.started_on DESC, e.created_at DESC LIMIT 1) le ON true`;

export const DATASETS = {
  leads: {
    sources: ['leads'], basis: 'period', fresh: 'SELECT max(updated_at) FROM leads',
    dims: { ...PLACE, intakeId: 'intake_id', status: 'status', source: 'source', campaign: 'campaign' },
    sql: `SELECT l.id, l.created_at::date AS on_date, l.campus_id, pr.department_id, l.programme_id, l.intake_id, l.stage AS status, l.source, k.name AS campaign, l.application_id, l.first_contacted_at, l.created_at
      FROM leads l LEFT JOIN programmes pr ON pr.id = l.programme_id LEFT JOIN campaigns k ON k.id = l.campaign_id WHERE l.merged_into IS NULL`,
  },
  applications: {
    sources: ['applications', 'application_documents', 'offers', 'enrolments'], basis: 'period', fresh: 'SELECT max(updated_at) FROM applications',
    dims: { ...PLACE, intakeId: 'intake_id', deliveryMode: 'delivery_mode', status: 'status' },
    sql: `SELECT a.id, a.person_id AS person, a.submitted_at::date AS on_date, i.campus_id, pr.department_id, i.programme_id, a.intake_id, a.delivery_mode, a.status,
        NOT EXISTS (SELECT 1 FROM application_forms f, jsonb_array_elements(f.documents) d WHERE f.id = a.form_id AND (d->>'required')::boolean
          AND NOT EXISTS (SELECT 1 FROM application_documents x WHERE x.application_id = a.id AND x.doc_type = d->>'key' AND x.status = 'accepted')) AS documents_complete,
        EXISTS (SELECT 1 FROM offers f WHERE f.application_id = a.id AND f.status <> 'withdrawn') AS offered,
        EXISTS (SELECT 1 FROM offers f WHERE f.application_id = a.id AND f.status = 'accepted') AS accepted,
        EXISTS (SELECT 1 FROM enrolments e WHERE e.application_id = a.id) AS enrolled,
        (SELECT min(h.changed_at) FROM application_status_history h WHERE h.application_id = a.id AND h.to_status IN ('offer_made','rejected','waitlisted','deferred')) - a.submitted_at AS decided_after
      FROM applications a JOIN intakes i ON i.id = a.intake_id JOIN programmes pr ON pr.id = i.programme_id WHERE a.submitted_at IS NOT NULL`,
  },
  enrolments: {
    sources: ['enrolments'], basis: 'now', fresh: 'SELECT max(updated_at) FROM enrolments', dims: { ...STUDY, deliveryMode: 'delivery_mode', status: 'status' },
    sql: `SELECT e.id, e.student_id AS person, e.status, ${ENROLMENT} FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id`,
  },
  starts: {
    sources: ['enrolments'], basis: 'period', fresh: 'SELECT max(updated_at) FROM enrolments', dims: { ...STUDY, deliveryMode: 'delivery_mode', status: 'status' },
    sql: `SELECT e.id, e.student_id AS person, e.started_on AS on_date, e.status, ${ENROLMENT} FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id`,
  },
  endings: {
    sources: ['enrolments'], basis: 'period', fresh: 'SELECT max(updated_at) FROM enrolments', dims: { ...STUDY, deliveryMode: 'delivery_mode', status: 'status' },
    sql: `SELECT e.id, e.student_id AS person, e.ended_on AS on_date, e.status, ${ENROLMENT} FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id WHERE e.status IN ('completed','graduated','alumni','withdrawn')`,
  },
  attendance: {
    sources: ['attendance_registers', 'attendance_records'], basis: 'period', fresh: 'SELECT max(created_at) FROM attendance_registers', dims: STUDY,
    sql: `SELECT g.date AS on_date, r.student_id AS person, r.status, ${SUBJECT} FROM attendance_records r JOIN attendance_registers g ON g.id = r.register_id
      JOIN class_groups c ON c.id = g.class_id LEFT JOIN subjects s ON s.id = g.subject_id ${SUBJECT_JOINS}`,
  },
  results: {
    sources: ['results'], basis: 'period', fresh: 'SELECT max(published_at) FROM results', dims: { ...STUDY, deliveryMode: 'delivery_mode' },
    sql: `SELECT r.id, r.student_id AS person, r.published_at::date AS on_date, r.percent, r.passed, r.attempt, ${ENROLMENT} FROM results r LEFT JOIN enrolments e ON e.id = r.enrolment_id LEFT JOIN programmes pr ON pr.id = e.programme_id
      WHERE r.published_at IS NOT NULL AND r.withheld_at IS NULL`,
  },
  // The same rules as GET /learning/subjects/:id/progress, for every class at once.
  learners: {
    sources: ['coursework_marks', 'material_progress', 'submissions', 'quiz_attempts'], basis: 'now', dims: STUDY,
    fresh: 'SELECT greatest((SELECT max(created_at) FROM attendance_registers), (SELECT max(submitted_at) FROM submissions), (SELECT max(started_at) FROM quiz_attempts))',
    prepare: async () => {
      const l = (await getSetting('learning.at_risk')) ?? {};
      return { attendanceLimit: l.attendancePercentage ?? null, averageLimit: l.averagePercentage ?? null, overdueLimit: l.overdueItems ?? null, inactiveDays: l.inactiveDays ?? null };
    },
    sql: `SELECT x.*, x.low_attendance OR x.low_average OR x.behind OR x.inactive AS at_risk FROM (
        SELECT l.student_id AS person, l.subject_id, ${SUBJECT}, m.attendance, m.average, m.overdue, act.last AS last_active,
          coalesce(m.attendance < (:attendanceLimit)::numeric, false) AS low_attendance, coalesce(m.average < (:averageLimit)::numeric, false) AS low_average, coalesce(m.overdue >= (:overdueLimit)::int, false) AS behind,
          coalesce((m.work > 0 OR EXISTS (SELECT 1 FROM materials t JOIN course_modules n ON n.id = t.module_id WHERE n.subject_id = l.subject_id AND n.published AND t.published AND t.is_required AND t.removed_at IS NULL AND n.removed_at IS NULL))
            AND act.last < now() - (:inactiveDays)::int * interval '1 day', false) AS inactive
        FROM subject_learners l JOIN subjects s ON s.id = l.subject_id JOIN class_groups c ON c.id = s.class_id ${SUBJECT_JOINS}
        LEFT JOIN (SELECT subject_id, student_id, max(score) FILTER (WHERE kind = 'attendance') AS attendance, round(avg(100.0 * score / max_score) FILTER (WHERE kind <> 'attendance' AND state = 'graded'), 1) AS average,
            count(*) FILTER (WHERE kind <> 'attendance' AND state = 'not_submitted' AND due_at < now()) AS overdue, count(*) FILTER (WHERE kind <> 'attendance') AS work
          FROM coursework_marks GROUP BY subject_id, student_id) m ON m.subject_id = l.subject_id AND m.student_id = l.student_id
        LEFT JOIN LATERAL (SELECT max(t) AS last FROM (
            SELECT max(greatest(g.opened_at, g.completed_at)) AS t FROM material_progress g JOIN materials t ON t.id = g.material_id JOIN course_modules n ON n.id = t.module_id
              WHERE n.subject_id = l.subject_id AND g.student_id = l.student_id AND t.removed_at IS NULL AND n.removed_at IS NULL
            UNION ALL SELECT max(b.submitted_at) FROM submissions b JOIN assignments a ON a.id = b.assignment_id WHERE a.subject_id = l.subject_id AND b.student_id = l.student_id
            UNION ALL SELECT max(q.started_at) FROM quiz_attempts q JOIN quizzes z ON z.id = q.quiz_id WHERE z.subject_id = l.subject_id AND q.student_id = l.student_id) every) act ON true) x`,
  },
  eligibility: {
    sources: ['enrolments', 'curriculum_courses', 'results', 'curriculum_requirements', 'requirement_records', 'academic_cases'], basis: 'now', fresh: 'SELECT max(published_at) FROM results', dims: { ...STUDY, deliveryMode: 'delivery_mode' },
    sql: `SELECT x.*, x.core_courses > 0 AND x.core_left = 0 AND x.practical_left = 0 AND x.withheld = 0 AND x.open_cases = 0 AS eligible FROM (
        SELECT e.id, e.student_id AS person, ${ENROLMENT},
          (SELECT count(*) FROM curriculum_courses k WHERE k.curriculum_version_id = e.curriculum_version_id AND k.is_core) AS core_courses,
          (SELECT count(*) FROM curriculum_courses k WHERE k.curriculum_version_id = e.curriculum_version_id AND k.is_core AND NOT EXISTS (SELECT 1 FROM results r JOIN subjects s ON s.id = r.subject_id JOIN course_offerings o ON o.id = s.offering_id
            WHERE r.enrolment_id = e.id AND o.course_id = k.course_id AND r.passed AND r.published_at IS NOT NULL AND r.withheld_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM prior_results r WHERE r.enrolment_id = e.id AND r.course_id = k.course_id AND r.passed AND r.withdrawn_at IS NULL)) AS core_left,
          (SELECT count(*) FROM curriculum_requirements q CROSS JOIN LATERAL (SELECT coalesce(sum(d.hours), 0) AS hours, (array_agg(d.outcome ORDER BY d.done_on DESC, d.created_at DESC) FILTER (WHERE d.outcome <> 'hours'))[1] AS outcome
              FROM requirement_records d WHERE d.requirement_id = q.id AND d.enrolment_id = e.id AND d.voided_at IS NULL) d
            WHERE q.curriculum_version_id = e.curriculum_version_id AND q.is_required AND NOT (coalesce(d.hours >= q.hours_required, true)
              AND CASE WHEN q.kind IN ('competency','capstone') OR q.hours_required IS NULL THEN coalesce(d.outcome = 'achieved', false) ELSE d.outcome IS DISTINCT FROM 'not_yet' END)) AS practical_left,
          (SELECT count(*) FROM results r WHERE r.enrolment_id = e.id AND r.withheld_at IS NOT NULL) AS withheld,
          (SELECT count(*) FROM academic_cases a WHERE a.student_id = e.student_id AND a.status IN ('open','under_review')) AS open_cases
        FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id WHERE e.status = 'active') x`,
  },

  invoices: {
    sources: ['student_invoices', 'student_credits', 'payment_allocations'], basis: 'period', fresh: 'SELECT greatest((SELECT max(created_at) FROM student_invoices), (SELECT max(created_at) FROM fee_payments))', dims: { ...STUDY, deliveryMode: 'delivery_mode', status: 'status' },
    sql: `SELECT i.id, i.created_at::date AS on_date, b.total_amount AS billed, b.credited, b.paid, b.balance, CASE WHEN b.balance <= 0 THEN 'paid' WHEN b.paid > 0 THEN 'partly_paid' ELSE 'unpaid' END AS status,
        i.campus_id, pr.department_id, i.programme_id, i.intake_id, e.cohort_id, e.delivery_mode
      FROM student_invoices i JOIN invoice_balances b ON b.invoice_id = i.id LEFT JOIN programmes pr ON pr.id = i.programme_id LEFT JOIN enrolments e ON e.id = i.enrolment_id WHERE i.kind <> 'opening'`,
  },
  instalments: {
    sources: ['plan_instalments', 'payment_allocations'], basis: 'now', fresh: 'SELECT max(created_at) FROM payment_allocations', dims: { ...STUDY, deliveryMode: 'delivery_mode' },
    sql: `SELECT n.outstanding, current_date - n.due_on AS days_late, i.campus_id, pr.department_id, i.programme_id, i.intake_id, e.cohort_id, e.delivery_mode
      FROM instalment_balances n JOIN student_invoices i ON i.id = n.invoice_id LEFT JOIN programmes pr ON pr.id = i.programme_id LEFT JOIN enrolments e ON e.id = i.enrolment_id WHERE n.outstanding > 0`,
  },
  receipts: {
    sources: ['fee_payments'], basis: 'period', fresh: 'SELECT max(created_at) FROM fee_payments', dims: { ...STUDY, deliveryMode: 'delivery_mode', paymentMethod: 'payment_method' },
    sql: `SELECT f.created_at::date AS on_date, f.amount, f.method AS payment_method, coalesce(i.campus_id, le.campus_id, n.campus_id) AS campus_id, coalesce(pi.department_id, le.department_id, pn.department_id) AS department_id,
        coalesce(i.programme_id, le.programme_id, n.programme_id) AS programme_id, coalesce(i.intake_id, le.intake_id, n.id) AS intake_id, le.cohort_id, coalesce(le.delivery_mode, a.delivery_mode) AS delivery_mode
      FROM fee_payments f LEFT JOIN student_invoices i ON i.id = f.invoice_id LEFT JOIN programmes pi ON pi.id = i.programme_id ${LATEST('f.student_id')}
      LEFT JOIN applications a ON a.id = f.application_id LEFT JOIN intakes n ON n.id = a.intake_id LEFT JOIN programmes pn ON pn.id = n.programme_id`,
  },
  credits: {
    sources: ['student_credits'], basis: 'period', fresh: 'SELECT max(created_at) FROM student_credits', dims: { ...STUDY, status: 'status' },
    sql: `SELECT c.created_at::date AS on_date, c.kind AS status, c.amount, c.student_id AS person, i.campus_id, pr.department_id, i.programme_id, i.intake_id, e.cohort_id
      FROM student_credits c JOIN student_invoices i ON i.id = c.invoice_id LEFT JOIN programmes pr ON pr.id = i.programme_id LEFT JOIN enrolments e ON e.id = i.enrolment_id WHERE i.kind <> 'opening'`,
  },
  refunds: {
    sources: ['refunds'], basis: 'period', fresh: 'SELECT max(coalesce(paid_at, requested_at)) FROM refunds', dims: { ...STUDY, paymentMethod: 'payment_method' },
    sql: `SELECT r.paid_at::date AS on_date, r.amount, r.method AS payment_method, le.campus_id, le.department_id, le.programme_id, le.intake_id, le.cohort_id FROM refunds r ${LATEST('r.student_id')} WHERE r.status = 'paid'`,
  },
  ledger: {
    sources: ['journal_entries', 'journal_lines'], basis: 'period', fresh: "SELECT max(posted_at) FROM journal_entries WHERE status = 'posted'", dims: PLACE,
    sql: `SELECT j.entry_date AS on_date, a.type, l.debit - l.credit AS net, l.campus_id, l.department_id, l.programme_id FROM journal_lines l JOIN journal_entries j ON j.id = l.entry_id JOIN ledger_accounts a ON a.id = l.account_id WHERE j.status = 'posted'`,
  },
  cash: {
    sources: ['journal_lines', 'ledger_accounts'], basis: 'end', fresh: "SELECT max(posted_at) FROM journal_entries WHERE status = 'posted'", dims: {},
    sql: `SELECT l.debit - l.credit AS net FROM journal_lines l JOIN journal_entries j ON j.id = l.entry_id JOIN ledger_accounts a ON a.id = l.account_id WHERE j.status = 'posted' AND a.is_cash AND j.entry_date <= (:to)::date`,
  },
  budget: {
    sources: ['budgets', 'budget_lines', 'journal_lines', 'purchase_orders', 'payables'], basis: 'end', fresh: "SELECT max(posted_at) FROM journal_entries WHERE status = 'posted'", dims: { campusId: 'campus_id', departmentId: 'department_id' },
    // Uses the finance module's own budget report, so the two can never disagree.
    prepare: async ({ to }, db) => {
      const b = await db('budgets').where({ status: 'approved' }).where('starts_on', '<=', to).where('ends_on', '>=', to).first('id');
      const lines = b ? (await budgetReport(b.id)).lines : [];
      return { rows: JSON.stringify(lines.map((l) => ({ campus_id: l.campus_id, department_id: l.department_id, type: l.account_type, amount: l.amount, actual: l.actual, committed: l.committed }))) };
    },
    sql: 'SELECT * FROM json_to_recordset((:rows)::json) AS x(campus_id uuid, department_id uuid, type text, amount numeric, actual numeric, committed numeric)',
  },

  sessions: {
    sources: ['class_sessions', 'attendance_registers'], basis: 'period', fresh: 'SELECT max(updated_at) FROM class_sessions', dims: { ...STUDY, deliveryMode: 'delivery_mode', status: 'status' },
    sql: `SELECT x.id, x.starts_at::date AS on_date, x.status, x.delivery_mode, x.lecturer_id, extract(epoch FROM x.ends_at - x.starts_at)::numeric / 3600 AS hours, x.ends_at < now() AS is_past, g.id IS NOT NULL AS has_register, ${SUBJECT},
        greatest(((:to)::date - (:from)::date + 1) / 7.0, 1) AS weeks, x.makes_up_for, EXISTS (SELECT 1 FROM class_sessions y WHERE y.makes_up_for = x.id AND y.status <> 'cancelled') AS made_up
      FROM class_sessions x JOIN subjects s ON s.id = x.subject_id JOIN class_groups c ON c.id = s.class_id ${SUBJECT_JOINS} LEFT JOIN attendance_registers g ON g.session_id = x.id`,
  },
  lessons: {
    sources: ['lesson_plans', 'session_lessons'], basis: 'now', fresh: 'SELECT max(updated_at) FROM lesson_plans', dims: STUDY,
    sql: `SELECT l.id, EXISTS (SELECT 1 FROM session_lessons x WHERE x.lesson_id = l.id AND x.completed) AS taught, ${SUBJECT} FROM lesson_plans l JOIN subjects s ON s.id = l.subject_id JOIN class_groups c ON c.id = s.class_id ${SUBJECT_JOINS} WHERE l.removed_at IS NULL`,
  },
  marking: {
    sources: ['coursework_marks'], basis: 'now', fresh: 'SELECT max(submitted_at) FROM submissions', dims: STUDY,
    prepare: async () => ({ days: await getSetting('teaching.marking_days') }),
    sql: `SELECT m.item_id, m.due_at < now() - (:days)::int * interval '1 day' AS late, ${SUBJECT} FROM coursework_marks m JOIN subjects s ON s.id = m.subject_id JOIN class_groups c ON c.id = s.class_id ${SUBJECT_JOINS} WHERE m.state = 'to_grade'`,
  },
  rooms: {
    sources: ['rooms', 'room_bookings', 'closure_days'], basis: 'period_total', fresh: 'SELECT max(created_at) FROM room_bookings', dims: { campusId: 'campus_id' },
    prepare: async () => { const r = await getSetting('reporting.room_hours'); return { hoursPerDay: r.hoursPerDay, weekdays: r.weekdays }; },
    sql: `SELECT r.id, r.campus_id,
        (SELECT coalesce(sum(extract(epoch FROM least(b.ends_at, (:to)::date + 1) - greatest(b.starts_at, (:from)::date)) / 3600), 0)::numeric FROM room_bookings b
          WHERE b.room_id = r.id AND b.cancelled_at IS NULL AND b.purpose <> 'maintenance' AND b.starts_at < (:to)::date + 1 AND b.ends_at > (:from)::date) AS booked_hours,
        (SELECT count(*) FROM generate_series((:from)::date, (:to)::date, interval '1 day') d WHERE extract(isodow FROM d)::int = ANY((:weekdays)::int[])
          AND NOT EXISTS (SELECT 1 FROM closure_days k WHERE (k.campus_id IS NULL OR k.campus_id = r.campus_id) AND d::date BETWEEN k.starts_on AND k.ends_on)) * (:hoursPerDay)::numeric AS open_hours
      FROM rooms r WHERE r.status = 'active'`,
  },
  // Confidential categories are left out, even as a count.
  tickets: {
    sources: ['support_tickets'], basis: 'period', fresh: 'SELECT max(updated_at) FROM support_tickets', dims: { campusId: 'campus_id', programmeId: 'programme_id', departmentId: 'department_id', status: 'status' },
    sql: `SELECT t.id, t.created_at::date AS on_date, t.status, t.resolved_at, t.due_at, t.campus_id, t.programme_id, pr.department_id FROM support_tickets t JOIN support_categories k ON k.code = t.category LEFT JOIN programmes pr ON pr.id = t.programme_id WHERE NOT k.confidential`,
  },

  visits: {
    sources: ['web_events'], basis: 'period', fresh: 'SELECT max(occurred_at) FROM web_events', dims: { programmeId: 'programme_id', departmentId: 'department_id', campaign: 'campaign' },
    sql: `SELECT w.type, w.occurred_at::date AS on_date, w.programme_id, pr.department_id, coalesce(k.name, w.utm_campaign) AS campaign FROM web_events w LEFT JOIN programmes pr ON pr.id = w.programme_id LEFT JOIN campaigns k ON k.code::text = lower(w.utm_campaign) WHERE w.type <> 'web_vital'`,
  },

  placements: {
    sources: ['placements', 'placement_evaluations'], basis: 'period', fresh: 'SELECT max(updated_at) FROM placements', dims: { ...STUDY, status: 'status' },
    sql: `SELECT x.id, e.student_id AS person, x.starts_on AS on_date, x.status, ${ENROLMENT}, (SELECT v.average FROM placement_evaluations v WHERE v.placement_id = x.id AND v.source = 'employer') AS employer_rating,
        (SELECT coalesce(sum(l.hours), 0) FROM placement_logs l WHERE l.placement_id = x.id AND l.status = 'approved') AS hours
      FROM placements x JOIN enrolments e ON e.id = x.enrolment_id JOIN programmes pr ON pr.id = e.programme_id WHERE x.status <> 'cancelled'`,
  },
  opportunities: {
    sources: ['opportunities'], basis: 'now', fresh: 'SELECT max(updated_at) FROM opportunities', dims: {},
    sql: "SELECT o.id FROM opportunities o JOIN employers m ON m.id = o.employer_id WHERE o.status = 'published' AND o.closes_on >= current_date AND m.status = 'approved'",
  },
  outcomes: {
    sources: ['graduate_outcomes', 'enrolments'], basis: 'period', fresh: 'SELECT max(recorded_at) FROM graduate_outcomes', dims: { ...STUDY, deliveryMode: 'delivery_mode' },
    sql: `SELECT e.id, e.student_id AS person, e.ended_on AS on_date, g.outcome, g.related_to_study, ${ENROLMENT} FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id
      LEFT JOIN LATERAL (SELECT * FROM graduate_outcomes g WHERE g.enrolment_id = e.id ORDER BY g.recorded_at DESC LIMIT 1) g ON true WHERE e.status IN ('completed','graduated','alumni')`,
  },

  actions: {
    sources: ['quality_actions'], basis: 'now', fresh: 'SELECT max(updated_at) FROM quality_actions', dims: { ...PLACE, status: 'status' },
    sql: 'SELECT a.id, a.status, a.risk, a.due_on, a.closed_at, a.campus_id, a.programme_id, pr.department_id FROM quality_actions a LEFT JOIN programmes pr ON pr.id = a.programme_id',
  },
  policies: {
    sources: ['policies', 'policy_versions'], basis: 'now', fresh: 'SELECT max(approved_at) FROM policy_versions', dims: {}, sql: 'SELECT id, review_on FROM policies_in_force',
  },
  acknowledgements: {
    sources: ['policies', 'policy_acknowledgements', 'users', 'user_roles'], basis: 'now', fresh: 'SELECT max(acknowledged_at) FROM policy_acknowledgements', dims: {},
    sql: `SELECT p.id, u.id AS person, k.user_id IS NOT NULL AS acknowledged FROM policies_in_force p JOIN users u ON policy_is_for(p.access, p.role_codes, u.id) AND u.status = 'active' LEFT JOIN policy_acknowledgements k ON k.version_id = p.version_id AND k.user_id = u.id WHERE p.needs_acknowledgement`,
  },
  evidence: {
    sources: ['evidence_items'], basis: 'now', fresh: 'SELECT max(created_at) FROM evidence_items', dims: PLACE,
    sql: 'SELECT v.id, v.expires_on, v.campus_id, v.programme_id, pr.department_id FROM evidence_items v LEFT JOIN programmes pr ON pr.id = v.programme_id WHERE v.archived_at IS NULL',
  },
  // One row per rating. Evaluations with too few answers are left out, as on the evaluation itself.
  ratings: {
    sources: ['teaching_evaluations', 'evaluation_answers'], basis: 'period', fresh: 'SELECT max(closes_at) FROM teaching_evaluations WHERE closes_at < now()', dims: STUDY,
    prepare: async () => ({ least: await getSetting('teaching.evaluation_minimum_responses') }),
    sql: `SELECT v.closes_at::date AS on_date, r.value::numeric AS rating, ${SUBJECT} FROM teaching_evaluations v JOIN subjects s ON s.id = v.subject_id JOIN class_groups c ON c.id = s.class_id ${SUBJECT_JOINS}
      JOIN evaluation_answers w ON w.evaluation_id = v.id CROSS JOIN LATERAL jsonb_each_text(w.answers) r JOIN LATERAL jsonb_array_elements(v.questions) q ON q->>'key' = r.key AND q->>'type' = 'rating'
      WHERE v.closes_at < now() AND (SELECT count(*) FROM evaluation_answers z WHERE z.evaluation_id = v.id) >= (:least)::int`,
  },

  // Read-only views kept by the HR, library and procurement modules. They hold counts only, never names.
  staff: { sources: ['report_staff'], basis: 'now', dims: { campusId: 'campus_id', departmentId: 'department_id', status: 'status' }, sql: 'SELECT campus_id, department_id, employment_status AS status, staff FROM report_staff' },
  expiring: { sources: ['report_expiring'], basis: 'now', dims: { campusId: 'campus_id' }, sql: "SELECT campus_id, expires_on, items FROM report_expiring WHERE kind IN ('staff_document','staff_contract')" },
  library: { sources: ['report_library'], basis: 'now', dims: { campusId: 'campus_id' }, sql: 'SELECT campus_id, copies, on_loan, overdue FROM report_library' },
  assets: { sources: ['report_assets'], basis: 'now', dims: { campusId: 'campus_id', status: 'status' }, sql: 'SELECT campus_id, status, assets FROM report_assets' },
  stock: { sources: ['report_low_stock'], basis: 'now', dims: { campusId: 'campus_id' }, sql: 'SELECT campus_id, item_id FROM report_low_stock' },
  maintenance: { sources: ['report_maintenance'], basis: 'now', dims: { campusId: 'campus_id', status: 'status' }, sql: 'SELECT campus_id, status, requests, overdue FROM report_maintenance' },
  requisitions: { sources: ['report_requisitions'], basis: 'now', dims: { campusId: 'campus_id', departmentId: 'department_id', status: 'status' }, sql: 'SELECT campus_id, department_id, status, requisitions FROM report_requisitions' },
  orders: {
    sources: ['purchase_orders'], basis: 'period', fresh: 'SELECT max(created_at) FROM purchase_orders', dims: { status: 'status' }, sql: 'SELECT id, ordered_on AS on_date, status, total FROM purchase_orders',
  },
};
