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

Exams and academic records (migrations 300 to 302). `results` holds every final mark, and everything below reads it:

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
  exam_boards ||--o{ board_decisions : ""
  enrolments ||--o{ board_decisions : ""
  students ||--o{ academic_cases : ""
  exam_incidents |o--o| academic_cases : "may become"
  academic_cases ||--o{ academic_case_events : ""
  enrolments ||--o{ academic_documents : ""
  academic_documents ||--o{ document_verifications : ""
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
| Submitted marks are locked | Triggers refuse a change to a component mark or plan after submission, and to a published result, unless it carries a new approval |
| Marks need several people | The moderator and the approver cannot be the submitter; the publisher cannot be the person who entered the mark |
| A grading policy in use never changes | A trigger refuses edits once it leaves draft. Results point at the policy they were graded under |
| Board decisions and closed cases are final | Triggers refuse changes; the person confirming or deciding cannot be the one who prepared or opened it |
| Official documents cannot be altered | The content is frozen at issue. The only change allowed is revocation |
| Posted payments cannot be deleted | Invoices and fee payments are append-only. A reversal is a second, negative row tied to its approval |
| Salaries need two people | The payer cannot be the preparer; a paid or cancelled salary cannot change |
| SLE as primary currency | Default on every money column; amounts are `numeric`, never floating point |

## Choices worth knowing

- **Uploaded files are stored in PostgreSQL** (`files`). They survive redeploys on hosts without a disk and share one backup. If volume grows, `file.service.js` is the only code to change for S3-compatible storage such as MinIO.
- **Application fees** have a small table of their own for now, because an applicant is not yet a student. They should join the invoices when the finance module is extended.
- **Retention periods** are not set. The brief leaves them to management.
