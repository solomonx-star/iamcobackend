// Every KPI, with the formula people read and the SQL that works it out, side by side.
// value: one figure. num and den: a share or an average; both parts are returned so the figure can be checked.
// people: the figure describes people, so it is hidden when fewer than reporting.minimum_group stand behind it.
const n = (condition) => `count(*) FILTER (WHERE ${condition})`;
const money = (expression, condition) => `coalesce(sum(${expression})${condition ? ` FILTER (WHERE ${condition})` : ''}, 0)`;

export const AREAS = { admissions: 'Admissions', academic: 'Academic', finance: 'Finance', operations: 'Operations', marketing: 'Marketing', careers: 'Careers and alumni', quality: 'Quality' };

const list = [
  // ---- Admissions ----
  ['admissions.enquiries', 'Enquiries', 'count', 'leads', 'Enquiries received in the period. Merged duplicates count once.', { value: 'count(*)' }],
  ['admissions.applications', 'Applications submitted', 'count', 'applications', 'Applications submitted in the period, whatever happened to them later.', { value: 'count(*)' }],
  ['admissions.document_completion', 'Applications with complete documents', 'percent', 'applications', 'Submitted applications whose every required document is accepted ÷ submitted applications × 100.', { num: n('documents_complete'), den: 'count(*)' }],
  ['admissions.decision_days', 'Days to a decision', 'days', 'applications', 'Average days from submission to the first offer, rejection, waiting list or deferral. Undecided applications are left out.', { num: 'coalesce(sum(extract(epoch FROM decided_after)) / 86400, 0)', den: n('decided_after IS NOT NULL') }],
  ['admissions.offers', 'Applications with an offer', 'count', 'applications', 'Applications submitted in the period that received an offer, up to today. Withdrawn offers are left out.', { value: n('offered') }],
  ['admissions.offer_rate', 'Offer rate', 'percent', 'applications', 'Applications with an offer ÷ submitted applications × 100.', { num: n('offered'), den: 'count(*)' }],
  ['admissions.acceptance_rate', 'Offer acceptance rate', 'percent', 'applications', 'Applications whose offer was accepted ÷ applications with an offer × 100.', { num: n('accepted'), den: n('offered') }],
  ['admissions.enrolment_conversion', 'Application to enrolment', 'percent', 'applications', 'Applications that became a registered student ÷ submitted applications × 100.', { num: n('enrolled'), den: 'count(*)' }],

  // ---- Academic ----
  ['academic.active_students', 'Active students', 'count', 'enrolments', 'Different students with an enrolment that is active now.', { value: "count(DISTINCT person) FILTER (WHERE status = 'active')" }],
  ['academic.new_students', 'New enrolments', 'count', 'starts', 'Enrolments that started in the period.', { value: 'count(*)' }],
  ['academic.attendance_rate', 'Attendance rate', 'percent', 'attendance', 'Register entries marked present, late or online ÷ all entries except excused × 100.', { num: n("status IN ('present','late','online')"), den: n("status <> 'excused'"), people: true }],
  ['academic.completion_rate', 'Completion rate', 'percent', 'endings', 'Enrolments that ended in the period as completed, graduated or alumni ÷ those plus withdrawals × 100.', { num: n("status <> 'withdrawn'"), den: 'count(*)', people: true }],
  ['academic.withdrawals', 'Withdrawals', 'count', 'endings', 'Enrolments withdrawn in the period.', { value: n("status = 'withdrawn'") }],
  ['academic.average_mark', 'Average mark', 'percent', 'results', 'Average percentage of results published in the period. Results on hold are left out.', { num: 'coalesce(sum(percent), 0) / 100', den: 'count(percent)', people: true }],
  ['academic.pass_rate', 'Pass rate', 'percent', 'results', 'Published results that are a pass ÷ published results with a pass or fail × 100. Each attempt counts.', { num: n('passed'), den: 'count(passed)', people: true }],
  ['academic.resits', 'Resits', 'count', 'results', 'Results published in the period for a second or later attempt.', { value: n('attempt > 1') }],
  ['academic.at_risk', 'Students at risk', 'count', 'learners', 'Different students who reach any limit in the setting learning.at_risk in at least one class: attendance, average, overdue work or inactivity.', { value: 'count(DISTINCT person) FILTER (WHERE at_risk)' }],
  ['academic.graduation_eligible', 'Students ready to graduate', 'count', 'eligibility', 'Active enrolments with every core course passed, every required practical done, no result on hold and no open academic case. The Board of Examiners still decides.', { value: n('eligible') }],

  // ---- Finance ----
  ['finance.billed', 'Billed', 'money', 'invoices', 'Total of invoices issued in the period, before discounts and scholarships.', { value: money('billed') }],
  ['finance.collected', 'Collected on those invoices', 'money', 'invoices', 'Payments used on invoices issued in the period, up to today.', { value: money('paid') }],
  ['finance.outstanding', 'Outstanding', 'money', 'invoices', 'Billed − credits − payments used, for invoices issued in the period.', { value: money('balance') }],
  ['finance.collection_rate', 'Collection rate', 'percent', 'invoices', 'Payments used ÷ (billed − credits) × 100, for invoices issued in the period.', { num: money('paid'), den: money('billed - credited') }],
  ['finance.receipts', 'Money received', 'money', 'receipts', 'Receipts less reversals, by receipt date. Group by payment method to see channels.', { value: money('amount') }],
  ...[['not_due', 'not yet due', 'days_late <= 0'], ['1_30', '1 to 30 days late', 'days_late BETWEEN 1 AND 30'], ['31_60', '31 to 60 days late', 'days_late BETWEEN 31 AND 60'], ['61_90', '61 to 90 days late', 'days_late BETWEEN 61 AND 90'], ['over_90', 'over 90 days late', 'days_late > 90']]
    .map(([code, label, where]) => [`finance.aged_${code}`, `Owed, ${label}`, 'money', 'instalments', `Unpaid instalments that are ${label} today.`, { value: money('outstanding', where) }]),
  ['finance.scholarships', 'Scholarships applied', 'money', 'credits', 'Scholarship credits put on invoices in the period, less reversals.', { value: money('amount', "status = 'scholarship'") }],
  ['finance.discounts', 'Discounts and waivers', 'money', 'credits', 'Discount and waiver credits in the period, less reversals.', { value: money('amount', "status IN ('discount','waiver')") }],
  ['finance.refunds', 'Refunds paid', 'money', 'refunds', 'Refunds paid out in the period.', { value: money('amount') }],
  ['finance.income', 'Income', 'money', 'ledger', 'Credits − debits on income accounts for journals posted in the period.', { value: money('-net', "type = 'income'") }],
  ['finance.expenditure', 'Expenditure', 'money', 'ledger', 'Debits − credits on expense accounts for journals posted in the period.', { value: money('net', "type = 'expense'") }],
  ['finance.budget_used', 'Budget used', 'percent', 'budget', '(Actual + committed) ÷ budget × 100, for the expense lines of the approved budget in force at the end of the period. Runs from the start of that budget.', { num: money('actual + committed', "type = 'expense'"), den: money('amount', "type = 'expense'") }],
  ['finance.budget_variance', 'Budget left', 'money', 'budget', 'Budget − actual − committed, for the same expense lines.', { value: money('amount - actual - committed', "type = 'expense'") }],
  ['finance.cash_position', 'Cash and bank balance', 'money', 'cash', 'Debits − credits on cash and bank accounts, up to the end of the period.', { value: money('net') }],

  // ---- Operations ----
  ['operations.delivery_rate', 'Classes held', 'percent', 'sessions', 'Past sessions recorded as held ÷ all past sessions, cancelled ones included, × 100.', { num: n("is_past AND status = 'held'"), den: n('is_past') }],
  ['operations.cancelled', 'Classes cancelled', 'count', 'sessions', 'Sessions in the period that were cancelled.', { value: n("status = 'cancelled'") }],
  ['operations.not_made_up', 'Cancelled and not made up', 'count', 'sessions', 'Cancelled sessions with no make-up session.', { value: n("status = 'cancelled' AND NOT made_up") }],
  ['operations.registers_missing', 'Registers missing', 'count', 'sessions', 'Past sessions, not cancelled, without an attendance register.', { value: n("is_past AND status <> 'cancelled' AND NOT has_register") }],
  ['operations.lesson_coverage', 'Lesson plan covered', 'percent', 'lessons', 'Planned lessons marked as completed ÷ planned lessons × 100.', { num: n('taught'), den: 'count(*)' }],
  ['operations.workload', 'Teaching hours per lecturer a week', 'hours', 'sessions', 'Timetabled hours, cancelled sessions left out ÷ lecturers with a session ÷ weeks in the period.', { num: "coalesce(sum(hours) FILTER (WHERE status <> 'cancelled'), 0) / max(weeks)", den: "count(DISTINCT lecturer_id) FILTER (WHERE status <> 'cancelled')" }],
  ['operations.marking_overdue', 'Work waiting too long to be marked', 'count', 'marking', 'Pieces of work handed in and not marked, more than teaching.marking_days after the due date.', { value: n('late') }],
  ['operations.room_use', 'Room use', 'percent', 'rooms', 'Booked hours, maintenance left out ÷ hours rooms are open × 100. Opening hours come from reporting.room_hours; closure days are taken off.', { num: money('booked_hours'), den: money('open_hours') }],
  ['operations.tickets', 'Help requests', 'count', 'tickets', 'Requests received in the period. Confidential categories are never counted here.', { value: 'count(*)' }],
  ['operations.tickets_on_time', 'Help requests answered on time', 'percent', 'tickets', 'Requests resolved by their due date ÷ requests that are resolved or past their due date × 100.', { num: n('resolved_at <= due_at'), den: n('resolved_at IS NOT NULL OR due_at < now()') }],
  ['operations.staff', 'Staff in post', 'count', 'staff', 'Staff who have not left, including those working their notice.', { value: "coalesce(sum(staff) FILTER (WHERE status <> 'left'), 0)" }],
  ['operations.staff_documents_expiring', 'Staff documents expiring', 'count', 'expiring', 'Contracts and staff documents that expire within 60 days or have expired.', { value: 'coalesce(sum(items) FILTER (WHERE expires_on <= current_date + 60), 0)' }],
  ['operations.library_loans', 'Library copies on loan', 'percent', 'library', 'Copies on loan ÷ copies held × 100. Withdrawn copies are left out.', { num: 'coalesce(sum(on_loan), 0)', den: 'coalesce(sum(copies), 0)' }],
  ['operations.library_overdue', 'Library loans overdue', 'count', 'library', 'Copies on loan past their return date.', { value: 'coalesce(sum(overdue), 0)' }],
  ['operations.assets', 'Assets held', 'count', 'assets', 'Assets on the register, except those lost or disposed of. Group by status to see those under repair.', { value: "coalesce(sum(assets) FILTER (WHERE status NOT IN ('lost','disposed')), 0)" }],
  ['operations.low_stock', 'Items below minimum stock', 'count', 'stock', 'Active stock items below their minimum level, counting each campus.', { value: 'count(*)' }],
  ['operations.maintenance_overdue', 'Maintenance overdue', 'count', 'maintenance', 'Maintenance requests that are not finished and are past their due date.', { value: 'coalesce(sum(overdue), 0)' }],
  ['operations.requisitions', 'Purchase requests', 'count', 'requisitions', 'Purchase requests on record. Group by status to see those waiting.', { value: 'coalesce(sum(requisitions), 0)' }],
  ['operations.orders', 'Value of approved orders', 'money', 'orders', 'Total of purchase orders dated in the period that are approved or closed.', { value: money('total', "status IN ('approved','closed')") }],

  // ---- Marketing ----
  ['marketing.page_views', 'Page views', 'count', 'visits', 'Pages and programme pages opened in the period.', { value: n("type IN ('page_view','programme_view')") }],
  ['marketing.programme_views', 'Programme page views', 'count', 'visits', 'Programme pages opened in the period. Group by programme to see interest.', { value: n("type = 'programme_view'") }],
  ['marketing.contact_clicks', 'Apply and WhatsApp clicks', 'count', 'visits', 'Clicks on Apply and on WhatsApp in the period.', { value: n("type IN ('apply_click','whatsapp_click')") }],
  ['marketing.leads', 'Enquiries', 'count', 'leads', 'Enquiries received in the period. Group by source or campaign.', { value: 'count(*)' }],
  ['marketing.contacted', 'Enquiries contacted', 'percent', 'leads', 'Enquiries with a first contact recorded ÷ enquiries × 100.', { num: n('first_contacted_at IS NOT NULL'), den: 'count(*)' }],
  ['marketing.lead_to_application', 'Enquiry to application', 'percent', 'leads', 'Enquiries linked to an application ÷ enquiries × 100.', { num: n('application_id IS NOT NULL'), den: 'count(*)' }],
  ['marketing.lead_to_enrolment', 'Enquiry to enrolment', 'percent', 'leads', 'Enquiries that became a registered student ÷ enquiries × 100.', { num: n("status = 'registered'"), den: 'count(*)' }],

  // ---- Careers ----
  ['careers.placements', 'Placements started', 'count', 'placements', 'Placements with a start date in the period. Cancelled ones are left out.', { value: 'count(*)' }],
  ['careers.placement_completion', 'Placements completed', 'percent', 'placements', 'Completed placements ÷ placements completed or ended early × 100.', { num: n("status = 'completed'"), den: n("status IN ('completed','ended_early')"), people: true }],
  ['careers.employer_rating', "Employers' rating of students", 'rating', 'placements', "Average of employers' evaluations, from 1 to 5.", { num: 'coalesce(sum(employer_rating), 0)', den: 'count(employer_rating)', people: true }],
  ['careers.open_opportunities', 'Open opportunities', 'count', 'opportunities', 'Published opportunities of approved employers that are still open.', { value: 'count(*)' }],
  ['careers.outcome_response', 'Graduate survey response', 'percent', 'outcomes', 'Graduates of the period with an outcome recorded ÷ graduates of the period × 100.', { num: 'count(outcome)', den: 'count(*)' }],
  ['careers.positive_outcomes', 'Graduates in work or study', 'percent', 'outcomes', 'Graduates of the period employed, self-employed or studying ÷ graduates with an outcome who are not "not looking" × 100.', { num: n("outcome IN ('employed','self_employed','further_study','employed_and_studying')"), den: n("outcome <> 'not_looking'"), people: true }],

  // ---- Quality ----
  ['quality.open_actions', 'Open quality actions', 'count', 'actions', 'Quality actions that are not closed.', { value: n("status <> 'closed'") }],
  ['quality.overdue_actions', 'Overdue quality actions', 'count', 'actions', 'Quality actions that are not closed and are past their deadline.', { value: n("status <> 'closed' AND due_on < current_date") }],
  ['quality.serious_actions', 'High and critical risks open', 'count', 'actions', 'Open quality actions with high or critical risk.', { value: n("status <> 'closed' AND risk IN ('high','critical')") }],
  ['quality.closed_on_time', 'Actions closed on time', 'percent', 'actions', 'Actions closed by their deadline ÷ closed actions × 100.', { num: n("status = 'closed' AND closed_at::date <= due_on"), den: n("status = 'closed'") }],
  ['quality.policies_overdue', 'Policies past their review date', 'count', 'policies', 'Policies in force whose review date has passed.', { value: n('review_on < current_date') }],
  ['quality.acknowledgement', 'Policy acknowledgement', 'percent', 'acknowledgements', 'Acknowledgements given ÷ acknowledgements needed × 100, for policies in force that need one, counting each person and policy.', { num: n('acknowledged'), den: 'count(*)' }],
  ['quality.evidence_expired', 'Evidence out of date', 'count', 'evidence', 'Evidence items past their expiry date and not replaced.', { value: n('expires_on < current_date') }],
  ['quality.teaching_rating', "Students' rating of teaching", 'rating', 'ratings', "Average of students' ratings, from 1 to 5, in evaluations closed in the period that had enough answers.", { num: 'coalesce(sum(rating), 0)', den: 'count(rating)' }],
];

export const KPIS = Object.fromEntries(list.map(([code, name, unit, dataset, formula, sql]) => [code, { code, area: code.split('.')[0], name, unit, dataset, formula, ...sql }]));
