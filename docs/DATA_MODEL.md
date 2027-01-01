# Data model

Diagrams and rules. For each table and column, its access class and its retention, see [DATA_DICTIONARY.md](DATA_DICTIONARY.md).

Created by the migrations in `db/migrations`, in this order: foundation, academic structure, admissions, registry, reference data.

```mermaid
erDiagram
  persons ||--o| users : "signs in as"
  persons ||--o{ applications : makes
  persons ||--o| students : "is, for life"
  users ||--o{ user_roles : holds
  roles ||--o{ user_roles : ""
  roles }o--o{ permissions : role_permissions
  departments ||--o{ programmes : ""
  programmes ||--o{ curriculum_versions : ""
  curriculum_versions ||--|{ curriculum_courses : ""
  courses ||--o{ curriculum_courses : ""
  programmes ||--o{ intakes : ""
  campuses ||--o{ intakes : ""
  curriculum_versions ||--o{ intakes : "fixed for"
  intakes ||--o{ cohorts : ""
  intakes ||--o{ applications : ""
  application_forms ||--o{ applications : ""
  applications ||--o{ application_documents : ""
  applications ||--o{ application_reviews : ""
  applications ||--o{ application_interviews : ""
  applications ||--o{ application_fee_payments : ""
  applications ||--o{ offers : ""
  applications |o--o| enrolments : becomes
  students ||--o{ enrolments : ""
  enrolments ||--o{ enrolment_history : ""
  enrolments ||--o{ course_registrations : ""
  enrolments ||--o{ student_id_cards : ""
  courses ||--o{ course_offerings : ""
  academic_terms ||--o{ course_offerings : ""
  course_offerings ||--o{ offering_meetings : ""
  course_offerings ||--o{ course_registrations : ""
  import_batches ||--|{ import_rows : ""
```

Classes, results and fees hang off the same student and user records:

```mermaid
erDiagram
  users ||--o{ class_groups : teaches
  cohorts |o--o{ class_groups : "optional link"
  class_groups ||--o{ class_members : ""
  students ||--o{ class_members : ""
  class_groups ||--o{ subjects : ""
  class_groups ||--o{ attendance_registers : ""
  attendance_registers ||--|{ attendance_records : ""
  subjects ||--o{ assignments : ""
  assignments ||--o{ submissions : ""
  subjects ||--o{ results : ""
  students ||--o{ results : ""
  students ||--o{ student_invoices : ""
  fee_structures |o--o{ student_invoices : ""
  student_invoices ||--o{ fee_payments : ""
  fee_payments |o--o| fee_payments : reverses
  users ||--o{ salaries : ""
  users ||--o{ staff_attendance : ""
```

Timetable and learning hang off the subject. When `subjects.offering_id` is set, the `subject_learners` view takes the class list from course registrations; otherwise from class members. `coursework_marks` is the read-only view the gradebook uses.

```mermaid
erDiagram
  course_offerings |o--o| subjects : "taught as"
  subjects ||--o{ teaching_allocations : ""
  subjects ||--o{ class_sessions : ""
  rooms ||--o{ room_bookings : ""
  class_sessions |o--o{ room_bookings : books
  class_sessions ||--o| attendance_registers : ""
  subjects ||--o{ lesson_plans : ""
  class_sessions }o--o{ lesson_plans : session_lessons
  subjects ||--o{ learner_alerts : ""
  subjects ||--o{ course_modules : ""
  course_modules ||--o{ materials : ""
  materials ||--o{ material_progress : ""
  submissions ||--|{ submission_versions : ""
  submissions ||--o{ peer_reviews : ""
  subjects ||--o{ work_groups : ""
  subjects ||--o{ question_banks : ""
  question_banks ||--o{ bank_questions : ""
  subjects ||--o{ quizzes : ""
  quizzes }o--o{ bank_questions : quiz_questions
  quizzes ||--o{ quiz_attempts : ""
  quiz_attempts ||--o{ quiz_answers : ""
  subjects ||--o{ class_topics : ""
  class_topics ||--o{ class_posts : ""
  subjects ||--o{ teaching_evaluations : ""
  curriculum_versions ||--o{ curriculum_requirements : ""
  enrolments ||--o{ requirement_records : ""
```

Exams and academic records (migrations 300 to 303). `results` holds every final mark, and everything below reads it:

```mermaid
erDiagram
  grading_policies ||--o{ gradebooks : "graded under"
  subjects ||--o{ gradebooks : "one per term, plus resits"
  gradebooks ||--|{ gradebook_components : "assessment plan"
  gradebook_components ||--o{ component_sources : "coursework read from"
  gradebook_components ||--o{ component_marks : ""
  gradebooks ||--o{ gradebook_candidates : "resit list"
  gradebooks ||--o{ gradebook_events : history
  gradebooks ||--o{ results : totals
  exam_periods ||--o{ exams : ""
  gradebooks ||--o{ exams : ""
  exams ||--o{ exam_sittings : ""
  room_bookings ||--o{ exam_sittings : ""
  exam_sittings ||--o{ exam_invigilators : ""
  exams ||--o{ exam_candidates : ""
  exams ||--o{ exam_incidents : ""
  exams ||--o| exam_papers : "online paper"
  exam_papers ||--|| quizzes : "purpose exam"
  question_banks ||--o{ exam_bank_setters : "may read"
  quiz_attempts ||--o{ exam_attempt_events : log
  exam_boards ||--o{ board_decisions : ""
  enrolments ||--o{ board_decisions : ""
  students ||--o{ academic_cases : ""
  exam_incidents |o--o| academic_cases : "may become"
  academic_cases ||--o{ academic_case_events : ""
  enrolments ||--o{ academic_documents : ""
  academic_documents ||--o{ document_verifications : ""
```
Website, enquiries, messages and support:

```mermaid
erDiagram
  users ||--o| user_mfa : "second step"
  user_mfa ||--o{ mfa_recovery_codes : ""
  message_categories ||--o{ notifications : ""
  broadcasts |o--o{ notifications : ""
  users ||--o{ notification_preferences : ""
  persons |o--o{ consent_records : ""
  web_content ||--|{ web_content_versions : ""
  programmes |o--o| web_content : describes
  media_assets |o--o{ web_content_versions : cover
  campaigns |o--o{ leads : ""
  leads ||--o{ lead_activities : ""
  leads |o--o| applications : "stage follows"
  support_categories ||--o{ support_tickets : ""
  support_tickets ||--|{ ticket_messages : ""
  support_tickets ||--o{ ticket_access : ""
  leads |o--o{ privacy_requests : ""
```

`web_live` is a view of what the public sees now, so scheduled pages appear without a job.

Finance keeps student accounts and the ledger side by side:

```mermaid
erDiagram
  students ||--o{ payments : makes
  applications ||--o{ payments : makes
  payment_providers |o--o{ payments : confirms
  payments ||--o{ payment_events : ""
  payments |o--o{ payment_callbacks : ""
  payments ||--o{ fee_payments : "receipt, then any reversal"
  fee_payments ||--o{ payment_allocations : ""
  student_credits ||--o{ payment_allocations : ""
  student_invoices ||--o{ payment_allocations : "settled by"
  student_invoices ||--|{ payment_plans : ""
  payment_plans ||--|{ plan_instalments : ""
  scholarship_schemes ||--o{ scholarship_awards : ""
  scholarship_awards ||--o{ student_credits : ""
  payments ||--o{ refunds : ""
  cashier_sessions ||--o{ payments : ""
  journal_entries ||--|{ journal_lines : ""
  ledger_accounts ||--o{ journal_lines : ""
  suppliers ||--o{ payables : ""
  payables ||--o{ voucher_lines : ""
  payment_vouchers ||--|{ voucher_lines : ""
```

Careers, alumni and quality:

```mermaid
erDiagram
  employers ||--o{ opportunities : offers
  opportunities ||--o{ opportunity_applications : ""
  persons ||--o{ opportunity_applications : makes
  enrolments ||--o{ placements : ""
  employers ||--o{ placements : hosts
  placements ||--o{ placement_logs : ""
  placements ||--o{ placement_evaluations : ""
  career_events ||--o{ career_event_bookings : ""
  persons ||--o| alumni_profiles : ""
  enrolments ||--o{ graduate_outcomes : ""
  outcome_surveys |o--o{ graduate_outcomes : ""
  enrolments |o--o{ verification_requests : "matched to"
  policies ||--|{ policy_versions : ""
  policy_versions ||--o{ policy_acknowledgements : ""
  quality_reviews |o--o{ quality_actions : ""
  quality_actions ||--o{ quality_action_updates : ""
  curriculum_versions ||--o{ programme_outcomes : ""
  programme_outcomes ||--o{ outcome_courses : ""
  report_templates ||--o{ regulatory_reports : ""
  regulatory_reports ||--o{ report_evidence : ""
  evidence_items ||--o{ report_evidence : ""
  retention_rules ||--o{ disposals : ""
```

Dashboards have no tables. Figures are read from the records above.

## Rules the database itself enforces

| Rule from the brief | How |
|---|---|
| One person record across applicant, student and alumni | `students.person_id` and `users.person_id` are unique; programmes are separate `enrolments` |
| Curriculum updates do not alter existing students | Each enrolment stores its `curriculum_version_id`; a submitted curriculum cannot be edited |
| Separation of duties | `approval_requests` and `application_fee_payments` reject a row approved by the person who made it |
| No silent deletion | Triggers block deletes on students, enrolments, applications, documents, offers, payments and approvals. The one exception is an import rollback, which is audited |
| Permanent audit trail | `audit_events` and the application history refuse updates and deletes |
| No double use of a payment reference | Unique index on method and reference |
| One live application per intake, one live enrolment per programme | Partial unique indexes |
| Submitted marks are locked | Triggers refuse a change to a component mark or plan after submission, and to a published result, unless it carries a new approval |
| Marks need several people | The moderator and the approver cannot be the submitter; the publisher cannot be the person who entered the mark |
| An exam paper sent for checking is what students sit | Triggers refuse changes to its questions until it returns to draft; the moderator cannot be the submitter |
| The log of an online exam is permanent | `exam_attempt_events` refuses updates and deletes |
| A grading policy in use never changes | A trigger refuses edits once it leaves draft. Results point at the policy they were graded under |
| Board decisions and closed cases are final | Triggers refuse changes; the person confirming or deciding cannot be the one who prepared or opened it |
| Official documents cannot be altered | The content is frozen at issue. The only change allowed is revocation |
| Posted payments cannot be deleted | Invoices and fee payments are append-only. A reversal is a second, negative row tied to its approval |
| A receipt exists only after verified payment | A trigger refuses a receipt unless its payment is successful for the same amount; one receipt per payment |
| The ledger always balances | Deferred triggers compare debits and credits at commit, refuse a closed period and refuse edits |
| A provider callback counts once | Unique index on provider and event id |
| Salaries need two people | The payer cannot be the preparer; a paid or cancelled salary cannot change |
| No double booking | Exclusion constraints stop one room, or one lecturer, being used twice at the same time, across classes, exams and events |
| Practical requirements do not change under existing students | They are part of the curriculum version and frozen with it |
| Teaching evaluations are anonymous | Who answered and what was answered are separate tables with no link |
| An approved policy never changes | A trigger refuses edits to an approved version, and acknowledgements point at the version that was read |
| A report to a regulator is what was approved | A trigger refuses changes to its figures and answers once approved |
| HR files are separate from student records | Staff tables hang off `staff_profiles`, with their own permissions. No other role includes them |
| Someone who left cannot be let back in by mistake | A trigger refuses to reactivate the account until HR starts onboarding again |
| No overlapping contracts or leave | Exclusion constraints per person |
| One borrower and one custodian at a time | Partial unique indexes on open loans and open custody |
| Classes and bookings never take the same equipment | Deferred triggers on both compare one shared pool at commit |
| Stock cannot go below zero or change without a trace | Balances are kept by a trigger on `stock_movements`, which is append-only |
| An order, delivery and quotation stay as recorded | Their lines are append-only; a mistaken receipt is reversed, not edited |
| Imported records keep their origin | Opening balances, prior results and old registers point at their import, which needs two people to load and to undo |
| Fees bill only once approved | `class_fees` and `fee_structures` in use carry an approval |
| A parent or sponsor sees nothing by default | Active access needs an accepted invitation; the invitation code is stored as a hash |
| SLE as primary currency | Default on every money column; amounts are `numeric`, never floating point |

## Choices worth knowing

- **Uploaded files are stored in PostgreSQL** (`files`). They survive redeploys on hosts without a disk and share one backup. If volume grows, `file.service.js` is the only code to change for S3-compatible storage such as MinIO.
- **Application fees** have a small table of their own, because an applicant is not yet a student. Once paid they get a payment and a receipt like any other.
- **Receipts and settlement are separate.** `fee_payments` holds one receipt per payment; `payment_allocations` says which invoices that money, or a credit, settles. The views `invoice_balances` and `instalment_balances` give every balance.
- **Results from before this system** are in `prior_results`, apart from `results`, because no gradebook or approval stands behind them here.
- **Retention periods** are not set. The brief leaves them to management.
