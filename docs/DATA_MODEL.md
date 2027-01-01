# Data model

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
| Published marks are locked | A trigger refuses a change to a published result unless it carries an approval; the publisher cannot be the person who entered it |
| Posted payments cannot be deleted | Invoices and fee payments are append-only. A reversal is a second, negative row tied to its approval |
| A receipt exists only after verified payment | A trigger refuses a receipt unless its payment is successful for the same amount; one receipt per payment |
| The ledger always balances | Deferred triggers compare debits and credits at commit, refuse a closed period and refuse edits |
| A provider callback counts once | Unique index on provider and event id |
| Salaries need two people | The payer cannot be the preparer; a paid or cancelled salary cannot change |
| SLE as primary currency | Default on every money column; amounts are `numeric`, never floating point |

## Choices worth knowing

- **Uploaded files are stored in PostgreSQL** (`files`). They survive redeploys on hosts without a disk and share one backup. If volume grows, `file.service.js` is the only code to change for S3-compatible storage such as MinIO.
- **Application fees** have a small table of their own, because an applicant is not yet a student. Once paid they get a payment and a receipt like any other.
- **Receipts and settlement are separate.** `fee_payments` holds one receipt per payment; `payment_allocations` says which invoices that money, or a credit, settles. The views `invoice_balances` and `instalment_balances` give every balance.
- **Retention periods** are not set. The brief leaves them to management.
