# KPI definitions

This file is written by `npm run docs:kpis` from `src/reporting/kpis.js`. Do not edit it by hand.

- **Time**: *Period* counts records dated inside `from` and `to`. *Now* is the position at this moment and ignores the dates. *End of period* is the position on the `to` date.
- A star marks a figure about people. It is hidden when fewer people than the setting `reporting.minimum_group` stand behind it.
- A share or an average also returns its `numerator` and `denominator`, so it can be checked.

## Admissions

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Enquiries | `admissions.enquiries` | count | Enquiries received in the period. Merged duplicates count once. | Period | campus, department, programme, intake, status, source, campaign, month | `leads` |
| Applications submitted | `admissions.applications` | count | Applications submitted in the period, whatever happened to them later. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |
| Applications with complete documents | `admissions.document_completion` | percent | Submitted applications whose every required document is accepted ÷ submitted applications × 100. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |
| Days to a decision | `admissions.decision_days` | days | Average days from submission to the first offer, rejection, waiting list or deferral. Undecided applications are left out. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |
| Applications with an offer | `admissions.offers` | count | Applications submitted in the period that received an offer, up to today. Withdrawn offers are left out. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |
| Offer rate | `admissions.offer_rate` | percent | Applications with an offer ÷ submitted applications × 100. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |
| Offer acceptance rate | `admissions.acceptance_rate` | percent | Applications whose offer was accepted ÷ applications with an offer × 100. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |
| Application to enrolment | `admissions.enrolment_conversion` | percent | Applications that became a registered student ÷ submitted applications × 100. | Period | campus, department, programme, intake, deliveryMode, status, month | `applications`, `application_documents`, `offers`, `enrolments` |

## Academic

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Active students | `academic.active_students` | count | Different students with an enrolment that is active now. | Now | campus, department, programme, intake, cohort, deliveryMode, status | `enrolments` |
| New enrolments | `academic.new_students` | count | Enrolments that started in the period. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `enrolments` |
| Attendance rate * | `academic.attendance_rate` | percent | Register entries marked present, late or online ÷ all entries except excused × 100. | Period | campus, department, programme, intake, cohort, month | `attendance_registers`, `attendance_records` |
| Completion rate * | `academic.completion_rate` | percent | Enrolments that ended in the period as completed, graduated or alumni ÷ those plus withdrawals × 100. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `enrolments` |
| Withdrawals | `academic.withdrawals` | count | Enrolments withdrawn in the period. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `enrolments` |
| Average mark * | `academic.average_mark` | percent | Average percentage of results published in the period. Results on hold are left out. | Period | campus, department, programme, intake, cohort, deliveryMode, month | `results` |
| Pass rate * | `academic.pass_rate` | percent | Published results that are a pass ÷ published results with a pass or fail × 100. Each attempt counts. | Period | campus, department, programme, intake, cohort, deliveryMode, month | `results` |
| Resits | `academic.resits` | count | Results published in the period for a second or later attempt. | Period | campus, department, programme, intake, cohort, deliveryMode, month | `results` |
| Students at risk | `academic.at_risk` | count | Different students who reach any limit in the setting learning.at_risk in at least one class: attendance, average, overdue work or inactivity. | Now | campus, department, programme, intake, cohort | `coursework_marks`, `material_progress`, `submissions`, `quiz_attempts` |
| Students ready to graduate | `academic.graduation_eligible` | count | Active enrolments with every core course passed, every required practical done, no result on hold and no open academic case. The Board of Examiners still decides. | Now | campus, department, programme, intake, cohort, deliveryMode | `enrolments`, `curriculum_courses`, `results`, `curriculum_requirements`, `requirement_records`, `academic_cases` |

## Finance

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Billed | `finance.billed` | money | Total of invoices issued in the period, before discounts and scholarships. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `student_invoices`, `student_credits`, `payment_allocations` |
| Collected on those invoices | `finance.collected` | money | Payments used on invoices issued in the period, up to today. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `student_invoices`, `student_credits`, `payment_allocations` |
| Outstanding | `finance.outstanding` | money | Billed − credits − payments used, for invoices issued in the period. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `student_invoices`, `student_credits`, `payment_allocations` |
| Collection rate | `finance.collection_rate` | percent | Payments used ÷ (billed − credits) × 100, for invoices issued in the period. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `student_invoices`, `student_credits`, `payment_allocations` |
| Money received | `finance.receipts` | money | Receipts less reversals, by receipt date. Group by payment method to see channels. | Period | campus, department, programme, intake, cohort, deliveryMode, paymentMethod, month | `fee_payments` |
| Owed, not yet due | `finance.aged_not_due` | money | Unpaid instalments that are not yet due today. | Now | campus, department, programme, intake, cohort, deliveryMode | `plan_instalments`, `payment_allocations` |
| Owed, 1 to 30 days late | `finance.aged_1_30` | money | Unpaid instalments that are 1 to 30 days late today. | Now | campus, department, programme, intake, cohort, deliveryMode | `plan_instalments`, `payment_allocations` |
| Owed, 31 to 60 days late | `finance.aged_31_60` | money | Unpaid instalments that are 31 to 60 days late today. | Now | campus, department, programme, intake, cohort, deliveryMode | `plan_instalments`, `payment_allocations` |
| Owed, 61 to 90 days late | `finance.aged_61_90` | money | Unpaid instalments that are 61 to 90 days late today. | Now | campus, department, programme, intake, cohort, deliveryMode | `plan_instalments`, `payment_allocations` |
| Owed, over 90 days late | `finance.aged_over_90` | money | Unpaid instalments that are over 90 days late today. | Now | campus, department, programme, intake, cohort, deliveryMode | `plan_instalments`, `payment_allocations` |
| Scholarships applied | `finance.scholarships` | money | Scholarship credits put on invoices in the period, less reversals. | Period | campus, department, programme, intake, cohort, status, month | `student_credits` |
| Discounts and waivers | `finance.discounts` | money | Discount and waiver credits in the period, less reversals. | Period | campus, department, programme, intake, cohort, status, month | `student_credits` |
| Refunds paid | `finance.refunds` | money | Refunds paid out in the period. | Period | campus, department, programme, intake, cohort, paymentMethod, month | `refunds` |
| Income | `finance.income` | money | Credits − debits on income accounts for journals posted in the period. | Period | campus, department, programme, month | `journal_entries`, `journal_lines` |
| Expenditure | `finance.expenditure` | money | Debits − credits on expense accounts for journals posted in the period. | Period | campus, department, programme, month | `journal_entries`, `journal_lines` |
| Budget used | `finance.budget_used` | percent | (Actual + committed) ÷ budget × 100, for the expense lines of the approved budget in force at the end of the period. Runs from the start of that budget. | End of period | campus, department | `budgets`, `budget_lines`, `journal_lines`, `purchase_orders`, `payables` |
| Budget left | `finance.budget_variance` | money | Budget − actual − committed, for the same expense lines. | End of period | campus, department | `budgets`, `budget_lines`, `journal_lines`, `purchase_orders`, `payables` |
| Cash and bank balance | `finance.cash_position` | money | Debits − credits on cash and bank accounts, up to the end of the period. | End of period | None | `journal_lines`, `ledger_accounts` |

## Operations

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Classes held | `operations.delivery_rate` | percent | Past sessions recorded as held ÷ all past sessions, cancelled ones included, × 100. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `class_sessions`, `attendance_registers` |
| Classes cancelled | `operations.cancelled` | count | Sessions in the period that were cancelled. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `class_sessions`, `attendance_registers` |
| Cancelled and not made up | `operations.not_made_up` | count | Cancelled sessions with no make-up session. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `class_sessions`, `attendance_registers` |
| Registers missing | `operations.registers_missing` | count | Past sessions, not cancelled, without an attendance register. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `class_sessions`, `attendance_registers` |
| Lesson plan covered | `operations.lesson_coverage` | percent | Planned lessons marked as completed ÷ planned lessons × 100. | Now | campus, department, programme, intake, cohort | `lesson_plans`, `session_lessons` |
| Teaching hours per lecturer a week | `operations.workload` | hours | Timetabled hours, cancelled sessions left out ÷ lecturers with a session ÷ weeks in the period. | Period | campus, department, programme, intake, cohort, deliveryMode, status, month | `class_sessions`, `attendance_registers` |
| Work waiting too long to be marked | `operations.marking_overdue` | count | Pieces of work handed in and not marked, more than teaching.marking_days after the due date. | Now | campus, department, programme, intake, cohort | `coursework_marks` |
| Room use | `operations.room_use` | percent | Booked hours, maintenance left out ÷ hours rooms are open × 100. Opening hours come from reporting.room_hours; closure days are taken off. | Period | campus | `rooms`, `room_bookings`, `closure_days` |
| Help requests | `operations.tickets` | count | Requests received in the period. Confidential categories are never counted here. | Period | campus, department, programme, status, month | `support_tickets` |
| Help requests answered on time | `operations.tickets_on_time` | percent | Requests resolved by their due date ÷ requests that are resolved or past their due date × 100. | Period | campus, department, programme, status, month | `support_tickets` |
| Staff in post | `operations.staff` | count | Staff who have not left, including those working their notice. | Now | campus, department, status | `report_staff` |
| Staff documents expiring | `operations.staff_documents_expiring` | count | Contracts and staff documents that expire within 60 days or have expired. | Now | campus | `report_expiring` |
| Library copies on loan | `operations.library_loans` | percent | Copies on loan ÷ copies held × 100. Withdrawn copies are left out. | Now | campus | `report_library` |
| Library loans overdue | `operations.library_overdue` | count | Copies on loan past their return date. | Now | campus | `report_library` |
| Assets held | `operations.assets` | count | Assets on the register, except those lost or disposed of. Group by status to see those under repair. | Now | campus, status | `report_assets` |
| Items below minimum stock | `operations.low_stock` | count | Active stock items below their minimum level, counting each campus. | Now | campus | `report_low_stock` |
| Maintenance overdue | `operations.maintenance_overdue` | count | Maintenance requests that are not finished and are past their due date. | Now | campus, status | `report_maintenance` |
| Purchase requests | `operations.requisitions` | count | Purchase requests on record. Group by status to see those waiting. | Now | campus, department, status | `report_requisitions` |
| Value of approved orders | `operations.orders` | money | Total of purchase orders dated in the period that are approved or closed. | Period | status, month | `purchase_orders` |

## Marketing

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Page views | `marketing.page_views` | count | Pages and programme pages opened in the period. | Period | department, programme, campaign, month | `web_events` |
| Programme page views | `marketing.programme_views` | count | Programme pages opened in the period. Group by programme to see interest. | Period | department, programme, campaign, month | `web_events` |
| Apply and WhatsApp clicks | `marketing.contact_clicks` | count | Clicks on Apply and on WhatsApp in the period. | Period | department, programme, campaign, month | `web_events` |
| Enquiries | `marketing.leads` | count | Enquiries received in the period. Group by source or campaign. | Period | campus, department, programme, intake, status, source, campaign, month | `leads` |
| Enquiries contacted | `marketing.contacted` | percent | Enquiries with a first contact recorded ÷ enquiries × 100. | Period | campus, department, programme, intake, status, source, campaign, month | `leads` |
| Enquiry to application | `marketing.lead_to_application` | percent | Enquiries linked to an application ÷ enquiries × 100. | Period | campus, department, programme, intake, status, source, campaign, month | `leads` |
| Enquiry to enrolment | `marketing.lead_to_enrolment` | percent | Enquiries that became a registered student ÷ enquiries × 100. | Period | campus, department, programme, intake, status, source, campaign, month | `leads` |

## Careers and alumni

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Placements started | `careers.placements` | count | Placements with a start date in the period. Cancelled ones are left out. | Period | campus, department, programme, intake, cohort, status, month | `placements`, `placement_evaluations` |
| Placements completed * | `careers.placement_completion` | percent | Completed placements ÷ placements completed or ended early × 100. | Period | campus, department, programme, intake, cohort, status, month | `placements`, `placement_evaluations` |
| Employers' rating of students * | `careers.employer_rating` | rating | Average of employers' evaluations, from 1 to 5. | Period | campus, department, programme, intake, cohort, status, month | `placements`, `placement_evaluations` |
| Open opportunities | `careers.open_opportunities` | count | Published opportunities of approved employers that are still open. | Now | None | `opportunities` |
| Graduate survey response | `careers.outcome_response` | percent | Graduates of the period with an outcome recorded ÷ graduates of the period × 100. | Period | campus, department, programme, intake, cohort, deliveryMode, month | `graduate_outcomes`, `enrolments` |
| Graduates in work or study * | `careers.positive_outcomes` | percent | Graduates of the period employed, self-employed or studying ÷ graduates with an outcome who are not "not looking" × 100. | Period | campus, department, programme, intake, cohort, deliveryMode, month | `graduate_outcomes`, `enrolments` |

## Quality

| KPI | Code | Unit | Formula | Time | Group by | Source tables |
| --- | --- | --- | --- | --- | --- | --- |
| Open quality actions | `quality.open_actions` | count | Quality actions that are not closed. | Now | campus, department, programme, status | `quality_actions` |
| Overdue quality actions | `quality.overdue_actions` | count | Quality actions that are not closed and are past their deadline. | Now | campus, department, programme, status | `quality_actions` |
| High and critical risks open | `quality.serious_actions` | count | Open quality actions with high or critical risk. | Now | campus, department, programme, status | `quality_actions` |
| Actions closed on time | `quality.closed_on_time` | percent | Actions closed by their deadline ÷ closed actions × 100. | Now | campus, department, programme, status | `quality_actions` |
| Policies past their review date | `quality.policies_overdue` | count | Policies in force whose review date has passed. | Now | None | `policies`, `policy_versions` |
| Policy acknowledgement | `quality.acknowledgement` | percent | Acknowledgements given ÷ acknowledgements needed × 100, for policies in force that need one, counting each person and policy. | Now | None | `policies`, `policy_acknowledgements`, `users`, `user_roles` |
| Evidence out of date | `quality.evidence_expired` | count | Evidence items past their expiry date and not replaced. | Now | campus, department, programme | `evidence_items` |
| Students' rating of teaching | `quality.teaching_rating` | rating | Average of students' ratings, from 1 to 5, in evaluations closed in the period that had enough answers. | Period | campus, department, programme, intake, cohort, month | `teaching_evaluations`, `evaluation_answers` |
