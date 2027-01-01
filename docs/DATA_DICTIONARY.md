# Data dictionary

This file is written by `npm run docs:dictionary` from the database and `db/dictionary.js`. Do not edit it by hand. It covers 275 tables. [DATA_MODEL.md](DATA_MODEL.md) has the diagrams.

## How to read it

| Access class | Who may see it |
| --- | --- |
| public | Anyone, for example on the website |
| internal | Staff with a matching permission. It says little or nothing about a person |
| personal | The person it is about, and staff whose permission and campus, department, programme or cohort cover them |
| confidential | Staff with a named permission only |

- The class is the widest circle that may see a table. A single record can be closed further, for example an unpublished result. The permission for each request is in the API guides.
- Columns marked **Confidential** are more closed than the rest of their table.
- Names are as in the database. The API uses the same names in camelCase.
- `Required` means the database refuses a row without it. Further checks on what people send are made by the API and listed in its guides.

## Retention

No period is built in, because the College has to decide them. Management records each one with `POST /quality/retention-rules`, a second person approves it, and disposals are logged. Only enquiries and website statistics are removed automatically, once their settings are filled in. The record types used below are suggestions for `recordType`:

- Academic catalogue
- Academic results
- Applications and admission
- Approvals and audit trail
- As the record that uses the file
- Assets and maintenance
- Careers and alumni records
- Configuration
- Coursework and learning records
- Enquiries (setting retention.leads_months)
- Financial records
- Imports of old records
- Library records
- Messages
- Payroll records
- People and accounts
- Purchasing and stores
- Quality and accreditation records
- Safety incidents
- Security records
- Staff files
- Student records
- Support requests and complaints
- Teaching records
- Technical records
- Website content
- Website statistics (setting retention.web_events_months)

## People and accounts

### persons

One row for each human being, whatever their part in the College. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `first_name` | text | Yes | Rule `(btrim(first_name) <> '')` |
| `middle_name` | text |  |  |
| `last_name` | text | Yes | Rule `(btrim(last_name) <> '')` |
| `date_of_birth` | date |  | **Confidential** |
| `gender` | text |  |  |
| `nationality` | text |  |  |
| `national_id` | text |  | **Confidential** |
| `email` | text (any case) |  |  |
| `phone` | text |  |  |
| `address` | text |  |  |
| `photo_file_id` | uuid |  | Links to `files` |
| `merged_into` | uuid |  | Links to `persons` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `merged_into <> id`

### users

A login account. One person has at most one. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `person_id` | uuid | Yes | Unique. Links to `persons` |
| `email` | text (any case) | Yes | Unique |
| `password_hash` | text | Yes | **Confidential** |
| `portal_role` | text | Yes | Rule `portal_role is one of 'super_admin', 'admin', 'lecturer', 'applicant', 'student', 'parent'` |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'pending', 'active', 'suspended'` |
| `email_verified_at` | timestamp |  |  |
| `must_change_password` | boolean | Yes | Default `false` |
| `token_version` | integer | Yes | Default `0`. **Confidential** |
| `failed_logins` | integer | Yes | Default `0`. **Confidential** |
| `locked_until` | timestamp |  | **Confidential** |
| `last_login_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `verified_phone` | text |  |  |

### user_roles

A role held by an account, with its campus, department, programme or cohort and its end date. Access: **internal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `role_code` | text | Yes | Links to `roles` |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `programme_id` | uuid |  | Links to `programmes` |
| `cohort_id` | uuid |  | Links to `cohorts` |
| `expires_at` | timestamp |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `granted_at` | timestamp | Yes | Default `now()` |
| `revoked_at` | timestamp |  |  |
| `revoked_by` | uuid |  | Links to `users` |

### roles

Roles that can be given. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `code` | text | Yes | Identifier |
| `name` | text | Yes |  |
| `description` | text | Yes | Default `''` |
| `mfa_required` | boolean | Yes | Default `true` |

### permissions

Single rights that roles are made of. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `code` | text | Yes | Identifier |
| `description` | text | Yes |  |

### role_permissions

Which rights each role holds. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `role_code` | text | Yes | Identifier. Links to `roles` |
| `permission_code` | text | Yes | Identifier. Links to `permissions` |

### user_tokens

One-time codes for verifying an address or number and resetting a password, as hashes. Access: **confidential**. Retention: Security records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `purpose` | text | Yes | Rule `purpose is one of 'verify_email', 'reset_password', 'verify_phone'` |
| `token_hash` | character(64) | Yes |  |
| `attempts` | integer | Yes | Default `0` |
| `expires_at` | timestamp | Yes |  |
| `used_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

### user_mfa

Two-step sign-in of an account. The secret is encrypted. Access: **confidential**. Retention: Security records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `secret_encrypted` | text | Yes |  |
| `enabled_at` | timestamp |  |  |
| `last_step` | bigint | Yes | Default `0` |
| `failed_attempts` | integer | Yes | Default `0` |
| `locked_until` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

### mfa_recovery_codes

Recovery codes for two-step sign-in, as hashes. Access: **confidential**. Retention: Security records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `user_mfa` |
| `code_hash` | character(64) | Yes |  |
| `used_at` | timestamp |  |  |

### emergency_contacts

Whom to call for a person. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `person_id` | uuid | Yes | Links to `persons` |
| `name` | text | Yes |  |
| `relationship` | text |  |  |
| `phone` | text | Yes |  |
| `address` | text |  |  |

### education_history

Earlier schools and qualifications. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `person_id` | uuid | Yes | Links to `persons` |
| `institution` | text | Yes |  |
| `qualification` | text |  |  |
| `result` | text |  |  |
| `from_year` | integer |  |  |
| `to_year` | integer |  |  |

Rules across columns:

- `((to_year IS NULL) OR (from_year IS NULL) OR (to_year >= from_year))`

### sponsor_access

What a student lets a parent or sponsor see, and whether it is still open. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Links to `students` |
| `name` | text | Yes |  |
| `email` | text (any case) | Yes |  |
| `relationship` | text | Yes | Rule `relationship is one of 'parent', 'guardian', 'sponsor', 'other'` |
| `shares` | text[] | Yes | Rule `((cardinality(shares) > 0) AND (shares <@ ARRAY['account', 'results', 'attendance']))` |
| `status` | text | Yes | Default `'invited'`. Rule `status is one of 'invited', 'active', 'ended'` |
| `code_hash` | character(64) |  | Unique. **Confidential** |
| `code_expires_at` | timestamp |  |  |
| `user_id` | uuid |  | Links to `users` |
| `expires_on` | date |  |  |
| `invited_by` | uuid | Yes | Links to `users` |
| `accepted_at` | timestamp |  |  |
| `ended_at` | timestamp |  |  |
| `ended_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(student_id, email) WHERE (status <> 'ended')`
- `((status <> 'active') OR ((user_id IS NOT NULL) AND (accepted_at IS NOT NULL)))`
- `((status = 'ended') = (ended_at IS NOT NULL))`
- `((status = 'invited') = (code_hash IS NOT NULL))`

### consent_records

Every consent given or withdrawn. The newest row counts. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `purpose` | text | Yes | Rule `purpose is one of 'marketing', 'sponsor_access', 'photo_testimonial', 'alumni_contact'` |
| `person_id` | uuid |  | Links to `persons` |
| `address` | text (any case) |  |  |
| `granted` | boolean | Yes |  |
| `source` | text | Yes |  |
| `details` | jsonb | Yes | Default `'{}'::jsonb` |
| `recorded_by` | uuid |  | Links to `users` |
| `recorded_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- ` CASE WHEN (purpose = 'marketing') THEN (address IS NOT NULL) ELSE (person_id IS NOT NULL) END`

### privacy_requests

Requests to see, correct or erase personal data. Access: **personal**. Retention: People and accounts.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes | Rule `kind is one of 'access', 'correction', 'erasure', 'objection'` |
| `user_id` | uuid |  | Links to `users` |
| `lead_id` | uuid |  | Links to `leads` |
| `contact_name` | text |  |  |
| `contact_email` | text (any case) |  |  |
| `details` | text |  |  |
| `identity_check` | text |  |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'fulfilled', 'refused'` |
| `due_at` | timestamp | Yes |  |
| `outcome_note` | text |  |  |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status = 'open') = (closed_at IS NULL))`
- `((user_id IS NOT NULL) OR (identity_check IS NOT NULL))`

### files

Every uploaded file with its content. Who may open one depends on the record that uses it. Access: **confidential**. Retention: As the record that uses the file.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `file_name` | text | Yes |  |
| `mime_type` | text | Yes |  |
| `size_bytes` | integer | Yes | Rule `size_bytes > 0` |
| `sha256` | character(64) | Yes |  |
| `content` | bytea | Yes |  |
| `uploaded_by` | uuid |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

## Governance and configuration

### institution

The College's name, address and contact details. Access: **public**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `singleton` | boolean | Yes | Unique. Default `true`. Rule `singleton` |
| `name` | text | Yes |  |
| `address` | text | Yes | Default `''` |
| `phone_number` | text | Yes | Default `''` |
| `email` | text | Yes | Default `''` |
| `website` | text | Yes | Default `''` |
| `country` | text | Yes | Default `'Sierra Leone'` |
| `target_line` | text | Yes | Default `''` |
| `logo` | text | Yes | Default `''` |
| `accreditation_text` | text |  |  |
| `accreditation_verified_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### campuses

Campuses, with their contact details once confirmed. Access: **public**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `address` | text |  |  |
| `phone` | text |  |  |
| `email` | text |  |  |
| `status` | text | Yes | Default `'unverified'`. Rule `status is one of 'unverified', 'active', 'inactive'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `whatsapp` | text |  |  |
| `map_url` | text |  | Rule `map_url ~ '^https://'` |

### departments

Departments. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'active', 'inactive'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### settings

Rules the College can change without a new release. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `key` | text | Yes | Identifier |
| `value` | jsonb | Yes |  |
| `description` | text | Yes |  |
| `updated_by` | uuid |  |  |
| `updated_at` | timestamp | Yes | Default `now()` |

### number_sequences

The last number given out, for each kind of number and year. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `key` | text | Yes | Identifier |
| `year` | integer | Yes | Identifier |
| `last_value` | integer | Yes |  |

### themes

Colours, fonts and logos. Access: **public**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes |  |
| `description` | text |  |  |
| `primary` | text | Yes | Default `'#007bff'` |
| `secondary` | text | Yes | Default `'#6c757d'` |
| `accent` | text | Yes | Default `'#ffc107'` |
| `success` | text | Yes | Default `'#28a745'` |
| `danger` | text | Yes | Default `'#dc3545'` |
| `warning` | text | Yes | Default `'#ffc107'` |
| `info` | text | Yes | Default `'#17a2b8'` |
| `dark` | text | Yes | Default `'#343a40'` |
| `light` | text | Yes | Default `'#f8f9fa'` |
| `font_family` | text | Yes | Default `'Segoe UI, Tahoma, Geneva, Verdana, sans-serif'` |
| `font_size` | integer | Yes | Default `14`. Rule `((font_size >= 10) AND (font_size <= 20))` |
| `logo` | text |  |  |
| `favicon` | text |  |  |
| `background_image` | text |  |  |
| `is_active` | boolean | Yes | Default `false` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(is_active) WHERE is_active`

### approval_requests

Actions waiting for, or decided by, a second person. Access: **confidential**. Retention: Approvals and audit trail.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes |  |
| `entity_type` | text | Yes |  |
| `entity_id` | uuid | Yes |  |
| `payload` | jsonb | Yes | Default `'{}'::jsonb` |
| `reason` | text | Yes | Rule `(btrim(reason) <> '')` |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'approved', 'rejected', 'cancelled'` |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `programme_id` | uuid |  | Links to `programmes` |
| `cohort_id` | uuid |  | Links to `cohorts` |
| `requested_by` | uuid | Yes | Links to `users` |
| `requested_at` | timestamp | Yes | Default `now()` |
| `decided_by` | uuid |  | Links to `users` |
| `decided_at` | timestamp |  |  |
| `decision_note` | text |  |  |

Rules across columns:

- Unique: `(kind, entity_id, md5((payload))) WHERE (status = 'pending')`
- `((status = 'cancelled') OR (decided_by <> requested_by))`
- `((status = 'pending') = (decided_by IS NULL))`

### audit_events

Who did what, when and from where. Rows can only be added. Access: **confidential**. Retention: Approvals and audit trail.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `occurred_at` | timestamp | Yes | Default `now()` |
| `actor_id` | uuid |  |  |
| `action` | text | Yes |  |
| `entity_type` | text |  |  |
| `entity_id` | text |  |  |
| `before` | jsonb |  |  |
| `after` | jsonb |  |  |
| `ip` | text |  |  |
| `user_agent` | text |  |  |

### job_runs

When each background job and backup last succeeded. Access: **internal**. Retention: Technical records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | text | Yes | Identifier |
| `last_started_at` | timestamp | Yes |  |
| `last_succeeded_at` | timestamp |  |  |
| `last_error` | text |  |  |
| `failures` | integer | Yes | Default `0` |

### import_batches

One import of old records: its source, totals, approvals and state. Access: **confidential**. Retention: Imports of old records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `file_name` | text | Yes |  |
| `status` | text | Yes | Default `'previewed'`. Rule `status is one of 'previewed', 'submitted', 'committed', 'rolled_back', 'discarded'` |
| `total_rows` | integer | Yes |  |
| `error_rows` | integer | Yes |  |
| `warning_rows` | integer | Yes |  |
| `imported_rows` | integer | Yes | Default `0` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `committed_by` | uuid |  | Links to `users` |
| `committed_at` | timestamp |  |  |
| `rolled_back_by` | uuid |  | Links to `users` |
| `rolled_back_at` | timestamp |  |  |
| `kind` | text | Yes | Default `'students'`. Rule `kind is one of 'students', 'fees', 'grades', 'attendance', 'staff'` |
| `source` | text |  |  |
| `mapping` | jsonb |  |  |
| `totals` | jsonb |  |  |
| `control_totals` | jsonb |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `rollback_approval_id` | uuid |  | Links to `approval_requests` |

Rules across columns:

- `((kind = 'students') OR (status <> ALL (ARRAY['committed', 'rolled_back'])) OR (approval_id IS NOT NULL))`

### import_rows

Each row of an import as it was given, with its errors and the record it made. Access: **confidential**. Retention: Imports of old records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `batch_id` | uuid | Yes | Links to `import_batches` |
| `row_number` | integer | Yes |  |
| `raw` | jsonb | Yes |  |
| `errors` | jsonb | Yes | Default `'[]'::jsonb` |
| `warnings` | jsonb | Yes | Default `'[]'::jsonb` |
| `outcome` | text | Yes | Default `'pending'`. Rule `outcome is one of 'pending', 'imported', 'skipped', 'rolled_back'` |
| `person_id` | uuid |  |  |
| `student_id` | uuid |  |  |
| `enrolment_id` | uuid |  |  |
| `entity_id` | uuid |  |  |

Rules across columns:

- Unique together: `batch_id`, `row_number`

## Programmes and calendar

### programmes

Programmes of study. Access: **public**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `award_level` | text | Yes | Rule `award_level is one of 'degree', 'diploma', 'certificate', 'professional', 'short_course', 'workshop'` |
| `department_id` | uuid |  | Links to `departments` |
| `description` | text |  |  |
| `duration_text` | text |  |  |
| `entry_requirements_text` | text |  |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'active', 'paused', 'retired'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### courses

Courses that curricula are made of. Access: **public**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `title` | text | Yes |  |
| `description` | text |  |  |
| `learning_outcomes` | text |  |  |
| `credits` | numeric(5,1) | Yes | Default `0`. Rule `(credits >= (0))` |
| `contact_hours` | integer |  | Rule `contact_hours >= 0` |
| `practical_hours` | integer |  | Rule `practical_hours >= 0` |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'active', 'retired'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### curriculum_versions

A dated version of a programme's curriculum. Fixed once approved. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `programme_id` | uuid | Yes | Links to `programmes` |
| `version` | integer | Yes |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'approved', 'retired'` |
| `effective_from` | date |  |  |
| `review_on` | date |  |  |
| `rules` | jsonb | Yes | Default `'{}'::jsonb` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `id`, `programme_id`
- Unique together: `programme_id`, `version`

### curriculum_courses

Courses in a curriculum version, with their stage, credits and prerequisites. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `curriculum_version_id` | uuid | Yes | Links to `curriculum_versions` |
| `course_id` | uuid | Yes | Links to `courses` |
| `stage` | integer | Yes | Default `1`. Rule `stage > 0` |
| `term_number` | integer | Yes | Default `1`. Rule `term_number > 0` |
| `is_core` | boolean | Yes | Default `true` |
| `credits` | numeric(5,1) | Yes | Rule `(credits >= (0))` |
| `prerequisite_course_ids` | uuid[] | Yes | Default `'{}'::uuid[]` |

Rules across columns:

- Unique together: `curriculum_version_id`, `course_id`

### curriculum_requirements

Practical hours, placements and projects a curriculum asks for. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `curriculum_version_id` | uuid | Yes | Links to `curriculum_versions` |
| `course_id` | uuid |  | Links to `courses` |
| `kind` | text | Yes | Rule `kind is one of 'practical_hours', 'lab', 'workshop', 'internship', 'industrial_attachment', 'competency', 'capstone'` |
| `title` | text | Yes |  |
| `description` | text |  |  |
| `hours_required` | numeric(7,1) |  | Rule `(hours_required > (0))` |
| `is_required` | boolean | Yes | Default `true` |
| `position` | integer | Yes | Default `1` |

### programme_outcomes

What graduates of a programme should be able to do. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `curriculum_version_id` | uuid | Yes | Links to `curriculum_versions` |
| `code` | text | Yes |  |
| `description` | text | Yes |  |

Rules across columns:

- Unique together: `curriculum_version_id`, `code`

### outcome_courses

Which courses teach and assess each outcome. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `outcome_id` | uuid | Yes | Identifier. Links to `programme_outcomes` |
| `course_id` | uuid | Yes | Identifier. Links to `courses` |
| `level` | text | Yes | Rule `level is one of 'introduced', 'developed', 'assessed'` |
| `how_assessed` | text |  |  |

### academic_years

Academic years. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes | Unique |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |

Rules across columns:

- `ends_on > starts_on`

### academic_terms

Terms and semesters, with their registration dates. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `academic_year_id` | uuid | Yes | Links to `academic_years` |
| `name` | text | Yes |  |
| `type` | text | Yes | Default `'semester'`. Rule `type is one of 'semester', 'term', 'short_course'` |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |
| `registration_opens_at` | timestamp | Yes |  |
| `registration_closes_at` | timestamp | Yes |  |
| `add_drop_closes_at` | timestamp | Yes |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `academic_year_id`, `name`
- `add_drop_closes_at >= registration_opens_at`
- `ends_on > starts_on`
- `registration_closes_at > registration_opens_at`

### intakes

An intake of a programme at a campus: dates, seats, fee and curriculum. Access: **public**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `programme_id` | uuid | Yes | Links to `programmes` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `academic_year_id` | uuid |  | Links to `academic_years` |
| `curriculum_version_id` | uuid | Yes |  |
| `delivery_modes` | text[] | Yes | Default `'{in_person}'`. Rule `((cardinality(delivery_modes) > 0) AND (delivery_modes <@ ARRAY['in_person', 'online', 'blended', 'practical']))` |
| `applications_open_at` | timestamp | Yes |  |
| `applications_close_at` | timestamp | Yes |  |
| `starts_on` | date | Yes |  |
| `capacity` | integer |  | Rule `capacity > 0` |
| `application_fee` | numeric(14,2) | Yes | Default `0`. Rule `(application_fee >= (0))` |
| `currency` | character(3) | Yes | Default `'SLE'::bpchar` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'open', 'closed'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `FOREIGN KEY (curriculum_version_id, programme_id) REFERENCES curriculum_versions(id, programme_id)`
- `applications_close_at > applications_open_at`

### cohorts

Groups of students inside an intake. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `intake_id` | uuid | Yes | Links to `intakes` |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `capacity` | integer |  | Rule `capacity > 0` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `id`, `intake_id`

### course_offerings

A course taught in one term at one campus. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `course_id` | uuid | Yes | Links to `courses` |
| `term_id` | uuid | Yes | Links to `academic_terms` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `cohort_id` | uuid |  | Links to `cohorts` |
| `section` | text | Yes | Default `'A'` |
| `delivery_mode` | text | Yes | Default `'in_person'`. Rule `delivery_mode is one of 'in_person', 'online', 'blended', 'practical'` |
| `capacity` | integer |  | Rule `capacity > 0` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'closed', 'cancelled'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `study_pattern` | text |  | Rule `study_pattern is one of 'morning', 'afternoon', 'evening', 'weekend', 'intensive', 'mixed'` |

Rules across columns:

- Unique together: `course_id`, `term_id`, `campus_id`, `section`

### offering_meetings

Weekly meeting times of a course offering. Access: **internal**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `offering_id` | uuid | Yes | Links to `course_offerings` |
| `weekday` | integer | Yes | Rule `((weekday >= 1) AND (weekday <= 7))` |
| `starts_at` | time without time zone | Yes |  |
| `ends_at` | time without time zone | Yes |  |

Rules across columns:

- `ends_at > starts_at`

### closure_days

Holidays and days the College is closed. Access: **public**. Retention: Academic catalogue.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `campus_id` | uuid |  | Links to `campuses` |
| `name` | text | Yes |  |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |

Rules across columns:

- `ends_on >= starts_on`

## Admissions

### application_forms

Questions, documents and entry requirements asked of applicants. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes |  |
| `programme_id` | uuid |  | Links to `programmes` |
| `intake_id` | uuid |  | Links to `intakes` |
| `fields` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(fields) = 'array')` |
| `documents` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(documents) = 'array')` |
| `requirements` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(requirements) = 'array')` |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(COALESCE(intake_id, programme_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE is_active`
- `((programme_id IS NULL) OR (intake_id IS NULL))`

### applications

An application of a person to an intake. Access: **personal**. Retention: Applications and admission.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `person_id` | uuid | Yes | Links to `persons` |
| `intake_id` | uuid | Yes | Links to `intakes` |
| `form_id` | uuid | Yes | Links to `application_forms` |
| `delivery_mode` | text | Yes |  |
| `admission_route` | text | Yes | Default `'new'`. Rule `admission_route is one of 'new', 'transfer', 'readmission'` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'under_review', 'documents_pending', 'interview', 'waitlisted', 'deferred', 'offer_made', 'offer_accepted', 'offer_declined', 'offer_expired', 'rejected', 'withdrawn', 'registered'` |
| `answers` | jsonb | Yes | Default `'{}'::jsonb` |
| `fee_amount` | numeric(14,2) | Yes | Default `0` |
| `fee_status` | text | Yes | Rule `fee_status is one of 'not_required', 'unpaid', 'paid', 'waived'` |
| `duplicate_flags` | jsonb | Yes | Default `'[]'::jsonb`. **Confidential** |
| `assigned_to` | uuid |  | Links to `users` |
| `submitted_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(person_id, intake_id) WHERE (status <> ALL (ARRAY['rejected', 'withdrawn', 'offer_declined', 'offer_expired']))`

### application_documents

Documents an applicant uploaded, and whether they were accepted. Access: **personal**. Retention: Applications and admission.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `application_id` | uuid | Yes | Links to `applications` |
| `doc_type` | text | Yes |  |
| `file_id` | uuid | Yes | Links to `files` |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'accepted', 'rejected', 'replaced'` |
| `review_note` | text |  |  |
| `reviewed_by` | uuid |  | Links to `users` |
| `reviewed_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(application_id, doc_type) WHERE (status = ANY (ARRAY['pending', 'accepted']))`

### application_reviews

Reviewers' findings and recommendations. Applicants do not see them. Access: **confidential**. Retention: Applications and admission.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `application_id` | uuid | Yes | Links to `applications` |
| `reviewer_id` | uuid | Yes | Links to `users` |
| `recommendation` | text | Yes | Rule `recommendation is one of 'offer', 'conditional_offer', 'reject', 'waitlist', 'defer'` |
| `requirements_met` | jsonb | Yes | Default `'{}'::jsonb` |
| `note` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

### application_interviews

Interviews and entrance tests. Access: **personal**. Retention: Applications and admission.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `application_id` | uuid | Yes | Links to `applications` |
| `kind` | text | Yes | Default `'interview'`. Rule `kind is one of 'interview', 'test'` |
| `scheduled_at` | timestamp | Yes |  |
| `location` | text | Yes |  |
| `outcome` | text |  | Rule `outcome is one of 'passed', 'failed', 'no_show'` |
| `outcome_note` | text |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### application_status_history

Each change of state of an application. Access: **personal**. Retention: Applications and admission.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `application_id` | uuid | Yes | Links to `applications` |
| `from_status` | text |  |  |
| `to_status` | text | Yes |  |
| `note` | text |  |  |
| `changed_by` | uuid |  | Links to `users` |
| `changed_at` | timestamp | Yes | Default `now()` |

### application_fee_payments

Application fees received. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `application_id` | uuid | Yes | Links to `applications` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `currency` | character(3) | Yes | Default `'SLE'::bpchar` |
| `method` | text | Yes | Rule `method is one of 'cash', 'bank_transfer', 'mobile_money', 'cheque'` |
| `external_reference` | text | Yes |  |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'verified', 'rejected'` |
| `recorded_by` | uuid | Yes | Links to `users` |
| `recorded_at` | timestamp | Yes | Default `now()` |
| `verified_by` | uuid |  | Links to `users` |
| `verified_at` | timestamp |  |  |
| `note` | text |  |  |
| `cashier_session_id` | uuid |  | Links to `cashier_sessions` |

Rules across columns:

- Unique: `(method, lower(external_reference)) WHERE (status <> 'rejected')`
- `((status = 'pending') = (verified_by IS NULL))`
- `verified_by <> recorded_by`

### offers

Offers of a place, their conditions and the answer. Access: **personal**. Retention: Applications and admission.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `application_id` | uuid | Yes | Links to `applications` |
| `letter_number` | text | Yes | Unique |
| `type` | text | Yes | Rule `type is one of 'unconditional', 'conditional'` |
| `conditions` | text |  |  |
| `accept_by` | timestamp | Yes |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'accepted', 'declined', 'expired', 'withdrawn'` |
| `issued_by` | uuid | Yes | Links to `users` |
| `issued_at` | timestamp | Yes | Default `now()` |
| `responded_at` | timestamp |  |  |
| `conditions_met_by` | uuid |  | Links to `users` |
| `conditions_met_at` | timestamp |  |  |

Rules across columns:

- Unique: `(application_id) WHERE (status = ANY (ARRAY['open', 'accepted']))`
- `((type = 'unconditional') OR (btrim(conditions) <> ''))`

## Student records

### students

A person who is or was a student, with one number for life. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `person_id` | uuid | Yes | Unique. Links to `persons` |
| `student_number` | text | Yes | Unique |
| `import_batch_id` | uuid |  | Links to `import_batches` |
| `created_at` | timestamp | Yes | Default `now()` |

### student_profiles

Further details the original screens record about a student. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `date_of_admission` | date |  |  |
| `blood_group` | text |  | **Confidential** |
| `religion` | text |  | **Confidential** |
| `orphan_status` | text |  | **Confidential** |
| `previous_school` | text |  |  |
| `family_type` | text |  | **Confidential** |
| `medical_info` | text |  | **Confidential** |
| `guardian` | jsonb |  |  |

### enrolments

A student on a programme: intake, campus, cohort, curriculum and state. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Links to `students` |
| `application_id` | uuid |  | Unique. Links to `applications` |
| `programme_id` | uuid | Yes | Links to `programmes` |
| `intake_id` | uuid | Yes | Links to `intakes` |
| `cohort_id` | uuid |  | Links to `cohorts` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `curriculum_version_id` | uuid | Yes |  |
| `delivery_mode` | text | Yes |  |
| `admission_route` | text | Yes | Default `'new'` |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'admitted', 'active', 'deferred', 'suspended', 'withdrawn', 'completed', 'graduated', 'alumni'` |
| `started_on` | date | Yes |  |
| `ended_on` | date |  |  |
| `import_batch_id` | uuid |  | Links to `import_batches` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(student_id, programme_id) WHERE (status = ANY (ARRAY['admitted', 'active', 'deferred', 'suspended']))`
- `FOREIGN KEY (curriculum_version_id, programme_id) REFERENCES curriculum_versions(id, programme_id)`
- `((ended_on IS NULL) OR (ended_on >= started_on))`

### enrolment_history

Each change to an enrolment, with its reason and approval. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `change` | text | Yes |  |
| `before` | jsonb |  |  |
| `after` | jsonb | Yes |  |
| `reason` | text |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `changed_by` | uuid |  | Links to `users` |
| `changed_at` | timestamp | Yes | Default `now()` |

### course_registrations

Courses a student registered for in a term. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `offering_id` | uuid | Yes | Links to `course_offerings` |
| `course_id` | uuid | Yes | Links to `courses` |
| `term_id` | uuid | Yes | Links to `academic_terms` |
| `credits` | numeric(5,1) | Yes |  |
| `status` | text | Yes | Default `'registered'`. Rule `status is one of 'registered', 'dropped', 'completed', 'failed'` |
| `override_reason` | text |  |  |
| `registered_by` | uuid | Yes | Links to `users` |
| `registered_at` | timestamp | Yes | Default `now()` |
| `dropped_by` | uuid |  | Links to `users` |
| `dropped_at` | timestamp |  |  |

Rules across columns:

- Unique: `(enrolment_id, course_id, term_id) WHERE (status <> 'dropped')`

### requirement_records

Practical hours and other curriculum requirements a student completed. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `requirement_id` | uuid | Yes | Links to `curriculum_requirements` |
| `done_on` | date | Yes |  |
| `hours` | numeric(6,1) | Yes | Default `0`. Rule `(hours >= (0))` |
| `outcome` | text | Yes | Rule `outcome is one of 'hours', 'achieved', 'not_yet'` |
| `note` | text |  |  |
| `recorded_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `voided_at` | timestamp |  |  |
| `voided_by` | uuid |  | Links to `users` |
| `void_reason` | text |  |  |

### student_id_cards

Identity cards issued. The token is checked by scanning. Access: **personal**. Retention: Student records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `verification_token` | text | Yes | Unique. **Confidential** |
| `valid_until` | date | Yes |  |
| `issued_by` | uuid | Yes | Links to `users` |
| `issued_at` | timestamp | Yes | Default `now()` |
| `revoked_at` | timestamp |  |  |
| `revoke_reason` | text |  |  |

Rules across columns:

- Unique: `(enrolment_id) WHERE (revoked_at IS NULL)`

## Classes, timetable and attendance

### class_groups

Classes. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text (any case) | Yes | Unique. Rule `(btrim((name)) <> '')` |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `cohort_id` | uuid |  | Links to `cohorts` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### class_members

Students in a class, with the dates they joined and left. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `class_id` | uuid | Yes | Links to `class_groups` |
| `student_id` | uuid | Yes | Links to `students` |
| `joined_at` | timestamp | Yes | Default `now()` |
| `left_at` | timestamp |  |  |

Rules across columns:

- Unique: `(class_id, student_id) WHERE (left_at IS NULL)`

### subjects

A subject taught to a class, linked to its course offering. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `class_id` | uuid | Yes | Links to `class_groups` |
| `name` | text (any case) | Yes | Rule `(btrim((name)) <> '')` |
| `code` | text (any case) |  |  |
| `lecturer_id` | uuid |  | Links to `users` |
| `total_marks` | numeric(6,2) | Yes | Default `100`. Rule `(total_marks > (0))` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `offering_id` | uuid |  | Unique. Links to `course_offerings` |

Rules across columns:

- Unique together: `class_id`, `code`
- Unique together: `class_id`, `name`
- Unique together: `id`, `class_id`

### teaching_allocations

Who teaches a subject, in what part and for how many hours. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `role` | text | Yes | Default `'lead'`. Rule `role is one of 'lead', 'co_lecturer', 'assistant'` |
| `planned_hours` | numeric(6,1) |  | Rule `(planned_hours >= (0))` |
| `allocated_at` | timestamp | Yes | Default `now()` |
| `ended_at` | timestamp |  |  |

Rules across columns:

- Unique: `(subject_id) WHERE ((role = 'lead') AND (ended_at IS NULL))`
- Unique: `(subject_id, lecturer_id) WHERE (ended_at IS NULL)`

### lecturer_availability

Times a lecturer can teach. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `campus_id` | uuid |  | Links to `campuses` |
| `weekday` | integer | Yes | Rule `((weekday >= 1) AND (weekday <= 7))` |
| `starts_at` | time without time zone | Yes |  |
| `ends_at` | time without time zone | Yes |  |

Rules across columns:

- `ends_at > starts_at`

### lecturer_absences

Times a lecturer is away. The reason is kept with the leave request. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `starts_at` | timestamp | Yes |  |
| `ends_at` | timestamp | Yes |  |
| `created_by` | uuid | Yes | Links to `users` |

Rules across columns:

- `ends_at > starts_at`

### lecturer_limits

Weekly teaching limit of one lecturer. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `lecturer_id` | uuid | Yes | Identifier. Links to `users` |
| `max_weekly_hours` | numeric(5,1) |  | Rule `(max_weekly_hours > (0))` |

### rooms

Rooms, their size and what they have. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `code` | text (any case) | Yes |  |
| `name` | text | Yes |  |
| `kind` | text | Yes | Default `'classroom'`. Rule `kind is one of 'classroom', 'computer_lab', 'lab', 'workshop', 'hall', 'meeting_room', 'other'` |
| `capacity` | integer | Yes | Rule `capacity > 0` |
| `features` | text[] | Yes | Default `'{}'` |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'active', 'out_of_use'` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `campus_id`, `code`

### room_bookings

When a room is taken and for what. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `room_id` | uuid | Yes | Links to `rooms`. Rule `EXCLUDE USING gist (room_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE ((cancelled_at IS NULL))` |
| `starts_at` | timestamp | Yes |  |
| `ends_at` | timestamp | Yes |  |
| `purpose` | text | Yes | Rule `purpose is one of 'class', 'exam', 'event', 'maintenance'` |
| `title` | text | Yes | Default `''` |
| `reference_id` | uuid |  |  |
| `booked_by` | uuid |  | Links to `users` |
| `cancelled_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `ends_at > starts_at`

### equipment

Pools of equipment that sessions and staff can book. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `name` | text (any case) | Yes |  |
| `quantity` | integer | Yes | Rule `quantity >= 0` |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'active', 'out_of_use'` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `campus_id`, `name`

### class_sessions

One class meeting: time, room or link, lecturer and what was taught. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `series_id` | uuid |  |  |
| `kind` | text | Yes | Default `'lecture'`. Rule `kind is one of 'lecture', 'tutorial', 'practical', 'lab', 'workshop', 'field_trip', 'revision', 'other'` |
| `title` | text |  |  |
| `starts_at` | timestamp | Yes |  |
| `ends_at` | timestamp | Yes |  |
| `delivery_mode` | text | Yes | Default `'in_person'`. Rule `delivery_mode is one of 'in_person', 'online', 'blended', 'practical'` |
| `room_id` | uuid |  | Links to `rooms` |
| `place` | text |  |  |
| `meeting_link` | text |  |  |
| `lecturer_id` | uuid | Yes | Links to `users`. Rule `EXCLUDE USING gist (lecturer_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE ((status <> 'cancelled'))` |
| `covers_for` | uuid |  | Links to `users` |
| `makes_up_for` | uuid |  | Links to `class_sessions` |
| `status` | text | Yes | Default `'scheduled'`. Rule `status is one of 'scheduled', 'held', 'cancelled'` |
| `cancel_reason` | text |  |  |
| `override_reason` | text |  |  |
| `taught_minutes` | integer |  | Rule `((taught_minutes >= 1) AND (taught_minutes <= 1440))` |
| `delivery_note` | text |  |  |
| `activities` | text |  |  |
| `recorded_by` | uuid |  | Links to `users` |
| `recorded_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `meeting_provider` | text |  |  |
| `meeting_reference` | text |  |  |

Rules across columns:

- Unique: `(makes_up_for) WHERE (status <> 'cancelled')`
- `((ends_at > starts_at) AND ((ends_at - starts_at) <= '24:00:00'::interval))`
- `((status = 'cancelled') = (cancel_reason IS NOT NULL))`
- `((status = 'held') = (taught_minutes IS NOT NULL))`

### session_equipment

Equipment a session uses. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `session_id` | uuid | Yes | Identifier. Links to `class_sessions` |
| `equipment_id` | uuid | Yes | Identifier. Links to `equipment` |
| `quantity` | integer | Yes | Default `1`. Rule `quantity > 0` |

### session_joins

Who opened an online class from the portal, and when. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `session_id` | uuid | Yes | Identifier. Links to `class_sessions` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `first_joined_at` | timestamp | Yes | Default `now()` |

### session_lessons

Lesson plans covered in a session. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `session_id` | uuid | Yes | Identifier. Links to `class_sessions` |
| `lesson_id` | uuid | Yes | Identifier. Links to `lesson_plans` |
| `completed` | boolean | Yes |  |

### lesson_plans

Planned lessons of a subject. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `position` | integer | Yes | Rule `"position" > 0` |
| `week` | integer |  | Rule `week > 0` |
| `title` | text | Yes |  |
| `objectives` | text |  |  |
| `content` | text |  |  |
| `activities` | text |  |  |
| `planned_minutes` | integer |  | Rule `planned_minutes > 0` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `removed_at` | timestamp |  |  |

### attendance_registers

A register taken for a class on a date or in a session. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `class_id` | uuid | Yes | Links to `class_groups` |
| `subject_id` | uuid |  |  |
| `date` | date | Yes |  |
| `marked_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `session_id` | uuid |  | Unique. Links to `class_sessions` |
| `import_batch_id` | uuid |  | Links to `import_batches` |

Rules across columns:

- Unique: `(class_id, COALESCE(subject_id, '00000000-0000-0000-0000-000000000000'::uuid), date) WHERE (session_id IS NULL)`
- `FOREIGN KEY (subject_id, class_id) REFERENCES subjects(id, class_id)`

### attendance_records

A student's state in a register. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `register_id` | uuid | Yes | Identifier. Links to `attendance_registers` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `status` | text | Yes | Rule `status is one of 'present', 'absent', 'late', 'excused', 'online'` |

### learner_alerts

Warnings about repeated absence or low attendance. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Links to `students` |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `kind` | text | Yes | Rule `kind is one of 'repeated_absence', 'low_attendance'` |
| `detail` | jsonb | Yes |  |
| `raised_at` | timestamp | Yes | Default `now()` |
| `closed_at` | timestamp |  |  |
| `closed_by` | uuid |  | Links to `users` |
| `note` | text |  |  |

Rules across columns:

- Unique: `(student_id, subject_id, kind) WHERE (closed_at IS NULL)`

### teaching_observations

Notes from watching a colleague teach. Access: **confidential**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `session_id` | uuid |  | Links to `class_sessions` |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `observer_id` | uuid | Yes | Links to `users` |
| `observed_on` | date | Yes |  |
| `strengths` | text | Yes |  |
| `improvements` | text |  |  |
| `rating` | integer |  | Rule `((rating >= 1) AND (rating <= 5))` |
| `lecturer_response` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `observer_id <> lecturer_id`

### teaching_evaluations

Questions put to students about the teaching of a subject. Access: **internal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `title` | text | Yes |  |
| `questions` | jsonb | Yes | Rule `(jsonb_typeof(questions) = 'array')` |
| `opens_at` | timestamp | Yes |  |
| `closes_at` | timestamp | Yes |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `closes_at > opens_at`

### evaluation_answers

Answers about teaching, kept apart from who gave them. Access: **confidential**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `evaluation_id` | uuid | Yes | Links to `teaching_evaluations` |
| `answers` | jsonb | Yes |  |

### evaluation_participants

Who has answered an evaluation, without what they said. Access: **personal**. Retention: Teaching records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `evaluation_id` | uuid | Yes | Identifier. Links to `teaching_evaluations` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |

## Learning

### course_modules

Parts of a subject's course page. Access: **internal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `position` | integer | Yes | Default `1` |
| `week` | integer |  | Rule `week > 0` |
| `title` | text | Yes |  |
| `summary` | text |  |  |
| `releases_at` | timestamp |  |  |
| `needs_previous` | boolean | Yes | Default `false` |
| `published` | boolean | Yes | Default `false` |
| `removed_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### materials

Notes, slides, links and files on a course page. Access: **internal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `module_id` | uuid | Yes | Links to `course_modules` |
| `position` | integer | Yes | Default `1` |
| `kind` | text | Yes | Rule `kind is one of 'note', 'slides', 'document', 'video', 'link', 'dataset', 'practical_file', 'reading'` |
| `title` | text | Yes |  |
| `body` | text |  |  |
| `url` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `releases_at` | timestamp |  |  |
| `is_required` | boolean | Yes | Default `true` |
| `published` | boolean | Yes | Default `true` |
| `removed_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `(num_nonnulls(body, url, file_id) > 0)`

### material_progress

What each student opened and finished. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `material_id` | uuid | Yes | Identifier. Links to `materials` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `opened_at` | timestamp | Yes | Default `now()` |
| `completed_at` | timestamp |  |  |

### file_uploads

Uploads in progress, sent in pieces. Access: **personal**. Retention: Technical records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `file_name` | text | Yes |  |
| `size_bytes` | integer | Yes | Rule `size_bytes > 0` |
| `chunk_size` | integer | Yes | Rule `chunk_size > 0` |
| `sha256` | character(64) |  |  |
| `file_id` | uuid |  | Links to `files` |
| `created_at` | timestamp | Yes | Default `now()` |

### file_upload_chunks

Pieces of an upload, removed when it is complete. Access: **personal**. Retention: Technical records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `upload_id` | uuid | Yes | Identifier. Links to `file_uploads` |
| `position` | integer | Yes | Identifier |
| `content` | bytea | Yes |  |

### assignments

Work set for a subject. Access: **internal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `lecturer_id` | uuid | Yes | Links to `users` |
| `title` | text | Yes |  |
| `description` | text |  |  |
| `due_date` | timestamp | Yes |  |
| `total_marks` | numeric(6,2) | Yes | Default `100`. Rule `(total_marks > (0))` |
| `attachment_url` | text |  |  |
| `attachment_name` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `module_id` | uuid |  | Links to `course_modules` |
| `file_id` | uuid |  | Links to `files` |
| `opens_at` | timestamp |  |  |
| `accepts_until` | timestamp |  |  |
| `late_penalty_per_day` | numeric(5,2) | Yes | Default `0`. Rule `((late_penalty_per_day >= (0)) AND (late_penalty_per_day <= (100)))` |
| `late_penalty_max` | numeric(5,2) | Yes | Default `100`. Rule `((late_penalty_max >= (0)) AND (late_penalty_max <= (100)))` |
| `rubric` | jsonb |  | Rule `(jsonb_typeof(rubric) = 'array')` |
| `max_submissions` | integer |  | Rule `max_submissions > 0` |
| `is_group_work` | boolean | Yes | Default `false` |
| `needs_originality` | boolean | Yes | Default `false` |
| `hold_marks` | boolean | Yes | Default `false` |
| `marks_released_at` | timestamp |  |  |
| `reminded_at` | timestamp |  |  |
| `cancelled_at` | timestamp |  |  |

Rules across columns:

- `accepts_until >= due_date`
- `opens_at < due_date`

### submissions

The current version of a student's work, with its mark and feedback. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `assignment_id` | uuid | Yes | Links to `assignments` |
| `student_id` | uuid | Yes | Links to `students` |
| `file_url` | text |  |  |
| `content` | text |  |  |
| `score` | numeric(6,2) |  | Rule `(score >= (0))` |
| `feedback` | text |  |  |
| `graded_by` | uuid |  | Links to `users` |
| `graded_at` | timestamp |  |  |
| `submitted_at` | timestamp | Yes | Default `now()` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `file_id` | uuid |  | Links to `files` |
| `group_id` | uuid |  | Links to `work_groups` |
| `version` | integer | Yes | Default `1` |
| `client_ref` | uuid |  |  |
| `originality_accepted_at` | timestamp |  |  |
| `raw_score` | numeric(6,2) |  | Rule `(raw_score >= (0))` |
| `penalty_percent` | numeric(5,2) | Yes | Default `0`. Rule `((penalty_percent >= (0)) AND (penalty_percent <= (100)))` |
| `rubric_scores` | jsonb |  |  |
| `returned_at` | timestamp |  |  |
| `resubmit_by` | timestamp |  |  |

Rules across columns:

- Unique together: `assignment_id`, `student_id`
- `(num_nonnulls(file_url, content, file_id) > 0)`

### submission_versions

Every version of a piece of work that was handed in. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `submission_id` | uuid | Yes | Identifier. Links to `submissions` |
| `version` | integer | Yes | Identifier |
| `submitted_by` | uuid |  | Links to `users` |
| `submitted_at` | timestamp | Yes |  |
| `file_url` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `content` | text |  |  |
| `score` | numeric(6,2) |  |  |
| `feedback` | text |  |  |

### work_groups

Groups for group work. Access: **internal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `name` | text (any case) | Yes |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `id`, `subject_id`
- Unique together: `subject_id`, `name`

### work_group_members

Students in a work group. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `group_id` | uuid | Yes |  |
| `subject_id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Identifier. Links to `students` |

Rules across columns:

- `FOREIGN KEY (group_id, subject_id) REFERENCES work_groups(id, subject_id) ON DELETE CASCADE`

### work_extensions

Extra time given to one student, with the reason. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Links to `students` |
| `assignment_id` | uuid |  | Links to `assignments` |
| `quiz_id` | uuid |  | Links to `quizzes` |
| `due_at` | timestamp | Yes |  |
| `extra_minutes` | integer | Yes | Default `0`. Rule `((extra_minutes >= 0) AND (extra_minutes <= 600))` |
| `reason` | text | Yes |  |
| `granted_by` | uuid | Yes | Links to `users` |
| `granted_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `assignment_id`, `student_id`
- Unique together: `quiz_id`, `student_id`
- `(num_nonnulls(assignment_id, quiz_id) = 1)`

### peer_reviews

Students' comments on each other's work. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `submission_id` | uuid | Yes | Links to `submissions` |
| `reviewer_id` | uuid | Yes | Links to `students` |
| `due_at` | timestamp | Yes |  |
| `rating` | integer |  | Rule `((rating >= 1) AND (rating <= 5))` |
| `comments` | text |  |  |
| `submitted_at` | timestamp |  |  |
| `hidden_at` | timestamp |  |  |

Rules across columns:

- Unique together: `submission_id`, `reviewer_id`

### similarity_checks

Work sent to an outside similarity service and its answer. Access: **confidential**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `submission_id` | uuid | Yes | Links to `submissions` |
| `version` | integer | Yes |  |
| `provider` | text | Yes |  |
| `status` | text | Yes | Default `'waiting'`. Rule `status is one of 'waiting', 'running', 'done', 'failed'` |
| `provider_reference` | text |  |  |
| `percentage` | numeric(5,2) |  | Rule `((percentage >= (0)) AND (percentage <= (100)))` |
| `report_url` | text |  |  |
| `attempts` | integer | Yes | Default `0` |
| `next_attempt_at` | timestamp | Yes | Default `now()` |
| `last_error` | text |  |  |
| `requested_by` | uuid | Yes | Links to `users` |
| `requested_at` | timestamp | Yes | Default `now()` |
| `finished_at` | timestamp |  |  |

Rules across columns:

- Unique: `(submission_id, version) WHERE (status <> 'failed')`
- `((status <> 'done') OR (percentage IS NOT NULL))`

### integrity_flags

Concerns about academic honesty and how they ended. Access: **confidential**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `student_id` | uuid | Yes | Links to `students` |
| `submission_id` | uuid |  | Links to `submissions` |
| `attempt_id` | uuid |  | Links to `quiz_attempts` |
| `concern` | text | Yes |  |
| `similarity_percentage` | numeric(5,2) |  | Rule `((similarity_percentage >= (0)) AND (similarity_percentage <= (100)))` |
| `report_url` | text |  |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'cleared', 'referred'` |
| `outcome_note` | text |  |  |
| `raised_by` | uuid | Yes | Links to `users` |
| `raised_at` | timestamp | Yes | Default `now()` |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |

Rules across columns:

- `(num_nonnulls(submission_id, attempt_id) = 1)`

### question_banks

Collections of questions for quizzes and exams. Access: **confidential**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `purpose` | text | Yes | Default `'class'`. Rule `purpose is one of 'class', 'exam'` |
| `title` | text | Yes |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### bank_questions

Questions with their answers. Access: **confidential**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `bank_id` | uuid | Yes | Links to `question_banks` |
| `type` | text | Yes | Rule `type is one of 'multiple_choice', 'true_false', 'short_answer', 'essay', 'matching', 'file'` |
| `prompt` | text | Yes |  |
| `content` | jsonb | Yes | Default `'{}'::jsonb` |
| `answer` | jsonb |  |  |
| `explanation` | text |  |  |
| `topic` | text |  |  |
| `difficulty` | text |  | Rule `difficulty is one of 'easy', 'medium', 'hard'` |
| `learning_outcome` | text |  |  |
| `marks` | numeric(6,2) | Yes | Default `1`. Rule `(marks > (0))` |
| `version` | integer | Yes | Default `1` |
| `retired_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### bank_question_versions

Earlier wording of questions. Access: **confidential**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `question_id` | uuid | Yes | Identifier. Links to `bank_questions` |
| `version` | integer | Yes | Identifier |
| `snapshot` | jsonb | Yes |  |
| `replaced_by` | uuid |  | Links to `users` |
| `replaced_at` | timestamp | Yes | Default `now()` |

### quizzes

Quizzes and online exam papers with their rules. Access: **internal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `purpose` | text | Yes | Default `'class'`. Rule `purpose is one of 'class', 'exam'` |
| `module_id` | uuid |  | Links to `course_modules` |
| `title` | text | Yes |  |
| `instructions` | text |  |  |
| `opens_at` | timestamp |  |  |
| `closes_at` | timestamp | Yes |  |
| `time_limit_minutes` | integer |  | Rule `time_limit_minutes > 0` |
| `max_attempts` | integer | Yes | Default `1`. Rule `max_attempts > 0` |
| `attempt_policy` | text | Yes | Default `'best'`. Rule `attempt_policy is one of 'best', 'latest', 'first'` |
| `shuffle_questions` | boolean | Yes | Default `true` |
| `shuffle_options` | boolean | Yes | Default `true` |
| `questions_per_attempt` | integer |  | Rule `questions_per_attempt > 0` |
| `show_answers` | text | Yes | Default `'after_close'`. Rule `show_answers is one of 'never', 'after_submit', 'after_close'` |
| `needs_originality` | boolean | Yes | Default `false` |
| `published_at` | timestamp |  |  |
| `reminded_at` | timestamp |  |  |
| `cancelled_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((opens_at IS NULL) OR (closes_at > opens_at))`

### quiz_questions

Questions chosen for a quiz. Access: **confidential**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `quiz_id` | uuid | Yes | Identifier. Links to `quizzes` |
| `question_id` | uuid | Yes | Identifier. Links to `bank_questions` |
| `position` | integer | Yes |  |
| `marks` | numeric(6,2) | Yes | Rule `(marks > (0))` |

### quiz_attempts

A student's attempt at a quiz, with the paper they were given. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `quiz_id` | uuid | Yes | Links to `quizzes` |
| `student_id` | uuid | Yes | Links to `students` |
| `number` | integer | Yes |  |
| `paper` | jsonb | Yes |  |
| `max_score` | numeric(7,2) | Yes | Rule `(max_score > (0))` |
| `started_at` | timestamp | Yes | Default `now()` |
| `ends_at` | timestamp | Yes |  |
| `originality_accepted_at` | timestamp |  |  |
| `submitted_at` | timestamp |  |  |
| `auto_submitted` | boolean | Yes | Default `false` |
| `score` | numeric(7,2) |  |  |
| `graded_by` | uuid |  | Links to `users` |
| `graded_at` | timestamp |  |  |
| `feedback` | text |  |  |

Rules across columns:

- Unique together: `quiz_id`, `student_id`, `number`
- Unique: `(quiz_id, student_id) WHERE (submitted_at IS NULL)`
- `((graded_at IS NULL) OR ((score IS NOT NULL) AND (submitted_at IS NOT NULL)))`

### quiz_answers

Answers in an attempt. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `attempt_id` | uuid | Yes | Identifier. Links to `quiz_attempts` |
| `question_id` | uuid | Yes | Identifier |
| `response` | jsonb |  |  |
| `file_id` | uuid |  | Links to `files` |
| `saved_at` | timestamp | Yes | Default `now()` |
| `score` | numeric(6,2) |  | Rule `(score >= (0))` |
| `feedback` | text |  |  |

### class_topics

Discussions and announcements of a subject. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `module_id` | uuid |  | Links to `course_modules` |
| `group_id` | uuid |  | Links to `work_groups` |
| `kind` | text | Yes | Rule `kind is one of 'announcement', 'discussion', 'question'` |
| `title` | text | Yes |  |
| `body` | text | Yes |  |
| `author_id` | uuid | Yes | Links to `users` |
| `client_ref` | uuid |  |  |
| `is_pinned` | boolean | Yes | Default `false` |
| `is_locked` | boolean | Yes | Default `false` |
| `review_posts` | boolean | Yes | Default `false` |
| `answer_post_id` | uuid |  | Links to `class_posts` |
| `hidden_at` | timestamp |  |  |
| `hidden_reason` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `last_post_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `author_id`, `client_ref`

### class_posts

Messages in a discussion. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `topic_id` | uuid | Yes | Links to `class_topics` |
| `reply_to` | uuid |  | Links to `class_posts` |
| `author_id` | uuid | Yes | Links to `users` |
| `body` | text | Yes |  |
| `client_ref` | uuid |  |  |
| `status` | text | Yes | Default `'visible'`. Rule `status is one of 'visible', 'waiting', 'hidden'` |
| `moderated_by` | uuid |  | Links to `users` |
| `moderation_note` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `edited_at` | timestamp |  |  |

Rules across columns:

- Unique together: `author_id`, `client_ref`

### post_reports

Messages reported to the lecturer. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `post_id` | uuid | Yes | Identifier. Links to `class_posts` |
| `reported_by` | uuid | Yes | Identifier. Links to `users` |
| `reason` | text | Yes |  |
| `reported_at` | timestamp | Yes | Default `now()` |

### polls

Quick polls in a subject. Access: **internal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes | Links to `subjects` |
| `question` | text | Yes |  |
| `options` | text[] | Yes | Rule `((cardinality(options) >= 2) AND (cardinality(options) <= 10))` |
| `allows_many` | boolean | Yes | Default `false` |
| `closes_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### poll_votes

Votes in a poll. Access: **personal**. Retention: Coursework and learning records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `poll_id` | uuid | Yes | Identifier. Links to `polls` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `choices` | integer[] | Yes |  |

## Exams and results

### grading_policies

Grade bands, pass marks and rules. Provisional until management approves one. Access: **internal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes | Rule `(btrim(name) <> '')` |
| `programme_id` | uuid |  | Links to `programmes` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'active', 'retired'` |
| `bands` | jsonb | Yes | Rule `(jsonb_typeof(bands) = 'array')` |
| `pass_mark` | numeric(5,2) | Yes | Rule `((pass_mark >= (0)) AND (pass_mark <= (100)))` |
| `decimals` | integer | Yes | Default `2`. Rule `((decimals >= 0) AND (decimals <= 2))` |
| `rounding` | text | Yes | Default `'half_up'`. Rule `rounding is one of 'half_up', 'down'` |
| `rules` | jsonb | Yes |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(COALESCE(programme_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE (status = 'active')`

### gradebooks

The marks of a subject in a term, from entry to release. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `subject_id` | uuid | Yes |  |
| `class_id` | uuid | Yes |  |
| `term_id` | uuid |  | Links to `academic_terms` |
| `kind` | text | Yes | Default `'main'`. Rule `kind is one of 'main', 'resit'` |
| `parent_id` | uuid |  | Links to `gradebooks` |
| `policy_id` | uuid | Yes | Links to `grading_policies` |
| `marker_id` | uuid |  | Links to `users` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'submitted', 'moderated', 'approved', 'released'` |
| `submitted_by` | uuid |  | Links to `users` |
| `submitted_at` | timestamp |  |  |
| `moderated_by` | uuid |  | Links to `users` |
| `moderated_at` | timestamp |  |  |
| `approved_by` | uuid |  | Links to `users` |
| `approved_at` | timestamp |  |  |
| `released_by` | uuid |  | Links to `users` |
| `released_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(parent_id) WHERE ((kind = 'resit') AND (status <> 'released'))`
- Unique: `(subject_id, COALESCE(term_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE (kind = 'main')`
- `FOREIGN KEY (subject_id, class_id) REFERENCES subjects(id, class_id)`
- `((kind = 'resit') = (parent_id IS NOT NULL))`
- `((status <> ALL (ARRAY['approved', 'released'])) OR (approved_by IS NOT NULL))`
- `((status = 'open') OR (submitted_by IS NOT NULL))`
- `((status = 'released') = (released_by IS NOT NULL))`
- `((status = ANY (ARRAY['open', 'submitted'])) OR (moderated_by IS NOT NULL))`
- `approved_by <> submitted_by`
- `moderated_by <> submitted_by`

### gradebook_components

Parts of the assessment plan and their weight. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `gradebook_id` | uuid | Yes | Links to `gradebooks` |
| `position` | integer | Yes |  |
| `title` | text | Yes | Rule `(btrim(title) <> '')` |
| `kind` | text | Yes | Rule `kind is one of 'quiz', 'assignment', 'practical', 'project', 'midterm', 'final_exam', 'presentation', 'attendance', 'other'` |
| `weight` | numeric(5,2) | Yes | Rule `((weight > (0)) AND (weight <= (100)))` |
| `max_marks` | numeric(6,2) | Yes | Rule `(max_marks > (0))` |
| `min_percent` | numeric(5,2) |  | Rule `((min_percent >= (0)) AND (min_percent <= (100)))` |
| `best_of` | integer |  | Rule `best_of > 0` |

Rules across columns:

- Unique together: `id`, `gradebook_id`

### component_sources

Which coursework feeds a component. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `component_id` | uuid | Yes | Identifier. Links to `gradebook_components` |
| `source_type` | text | Yes | Identifier |
| `source_id` | uuid | Yes | Identifier |

### component_marks

A student's mark in one component. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `component_id` | uuid | Yes | Identifier |
| `gradebook_id` | uuid | Yes |  |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `state` | text | Yes | Default `'marked'`. Rule `state is one of 'marked', 'absent', 'excused'` |
| `score` | numeric(6,2) |  | Rule `(score >= (0))` |
| `note` | text |  |  |
| `from_source` | boolean | Yes | Default `false` |
| `entered_by` | uuid | Yes | Links to `users` |
| `change_approval_id` | uuid |  | Links to `approval_requests` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `FOREIGN KEY (component_id, gradebook_id) REFERENCES gradebook_components(id, gradebook_id)`
- `((state <> 'excused') OR (btrim(note) <> ''))`
- `((state = 'marked') = (score IS NOT NULL))`

### gradebook_candidates

Students allowed into a resit. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `gradebook_id` | uuid | Yes | Identifier. Links to `gradebooks` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `attempt` | integer | Yes | Rule `attempt > 1` |
| `capped` | boolean | Yes | Default `true` |

### gradebook_events

Steps of a gradebook: submitted, moderated, approved, released. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `gradebook_id` | uuid | Yes | Links to `gradebooks` |
| `from_status` | text |  |  |
| `to_status` | text | Yes |  |
| `note` | text |  |  |
| `statistics` | jsonb |  |  |
| `by_user` | uuid | Yes | Links to `users` |
| `at` | timestamp | Yes | Default `now()` |

### results

Final results. Students see them only once published. Access: **personal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Links to `students` |
| `subject_id` | uuid | Yes |  |
| `class_id` | uuid | Yes |  |
| `term_id` | uuid |  | Links to `academic_terms` |
| `marks_obtained` | numeric(6,2) | Yes | Rule `(marks_obtained >= (0))` |
| `grade` | text | Yes |  |
| `entered_by` | uuid | Yes | Links to `users` |
| `published_by` | uuid |  | Links to `users` |
| `published_at` | timestamp |  |  |
| `change_approval_id` | uuid |  | Links to `approval_requests` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `gradebook_id` | uuid | Yes | Links to `gradebooks` |
| `enrolment_id` | uuid |  | Links to `enrolments` |
| `percent` | numeric(5,2) | Yes | Rule `((percent >= (0)) AND (percent <= (100)))` |
| `grade_point` | numeric(4,2) |  |  |
| `passed` | boolean | Yes |  |
| `complete` | boolean | Yes |  |
| `attempt` | integer | Yes | Default `1` |
| `withheld_at` | timestamp |  |  |
| `withheld_by` | uuid |  | Links to `users` |
| `withheld_reason` | text |  |  |

Rules across columns:

- Unique: `gradebook_id, student_id`
- `FOREIGN KEY (subject_id, class_id) REFERENCES subjects(id, class_id)`
- `(((withheld_at IS NULL) = (withheld_by IS NULL)) AND ((withheld_at IS NULL) OR (btrim(withheld_reason) <> '')))`
- `((published_at IS NULL) OR complete)`
- `((published_by IS NULL) = (published_at IS NULL))`
- `published_by <> entered_by`

### prior_results

Results from before this system, as they were recorded then. Access: **personal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `course_id` | uuid | Yes | Links to `courses` |
| `term_id` | uuid | Yes | Links to `academic_terms` |
| `attempt` | integer | Yes | Default `1`. Rule `attempt > 0` |
| `percent` | numeric(5,2) |  | Rule `((percent >= (0)) AND (percent <= (100)))` |
| `grade` | text | Yes | Rule `(btrim(grade) <> '')` |
| `grade_point` | numeric(4,2) |  | Rule `(grade_point >= (0))` |
| `credits` | numeric(5,1) |  | Rule `(credits >= (0))` |
| `passed` | boolean | Yes |  |
| `source_reference` | text |  |  |
| `import_batch_id` | uuid | Yes | Links to `import_batches` |
| `withdrawn_at` | timestamp |  |  |
| `withdrawal_approval_id` | uuid |  | Links to `approval_requests` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(enrolment_id, course_id, term_id, attempt) WHERE (withdrawn_at IS NULL)`
- `((withdrawn_at IS NULL) = (withdrawal_approval_id IS NULL))`

### exam_periods

Periods in which exams are held. Access: **internal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes | Rule `(btrim(name) <> '')` |
| `term_id` | uuid |  | Links to `academic_terms` |
| `campus_id` | uuid |  | Links to `campuses` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'published'` |
| `published_by` | uuid |  | Links to `users` |
| `published_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status = 'published') = (published_at IS NOT NULL))`

### exams

Exams, with their times. Access: **internal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `period_id` | uuid | Yes | Links to `exam_periods` |
| `gradebook_id` | uuid | Yes | Links to `gradebooks` |
| `component_id` | uuid |  |  |
| `title` | text | Yes | Rule `(btrim(title) <> '')` |
| `starts_at` | timestamp | Yes |  |
| `ends_at` | timestamp | Yes |  |
| `instructions` | text |  |  |
| `status` | text | Yes | Default `'scheduled'`. Rule `status is one of 'scheduled', 'cancelled'` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `FOREIGN KEY (component_id, gradebook_id) REFERENCES gradebook_components(id, gradebook_id)`
- `ends_at > starts_at`

### exam_sittings

An exam in one room. Access: **internal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `exam_id` | uuid | Yes | Links to `exams` |
| `booking_id` | uuid | Yes | Links to `room_bookings` |
| `capacity` | integer | Yes | Rule `capacity > 0` |

Rules across columns:

- Unique together: `exam_id`, `booking_id`
- Unique together: `id`, `exam_id`

### exam_invigilators

Staff who watch over a sitting. Access: **internal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `sitting_id` | uuid | Yes | Identifier. Links to `exam_sittings` |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `is_lead` | boolean | Yes | Default `false` |

### exam_candidates

Students entered for an exam, their seat, attendance and arrangements. Access: **personal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `exam_id` | uuid | Yes | Identifier. Links to `exams` |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `sitting_id` | uuid |  |  |
| `seat` | integer |  | Rule `seat > 0` |
| `eligible` | boolean | Yes | Default `true` |
| `eligibility_note` | text |  |  |
| `arrangements` | text |  | **Confidential** |
| `extra_minutes` | integer | Yes | Default `0`. Rule `((extra_minutes >= 0) AND (extra_minutes <= 240))`. **Confidential** |
| `attendance` | text |  | Rule `attendance is one of 'present', 'late', 'absent'` |
| `attendance_by` | uuid |  | Links to `users` |
| `attendance_at` | timestamp |  |  |

Rules across columns:

- Unique: `sitting_id, seat`
- `FOREIGN KEY (sitting_id, exam_id) REFERENCES exam_sittings(id, exam_id)`
- `((sitting_id IS NULL) = (seat IS NULL))`
- `(eligible OR (btrim(eligibility_note) <> ''))`

### exam_incidents

What went wrong in an exam. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `exam_id` | uuid | Yes | Links to `exams` |
| `student_id` | uuid |  | Links to `students` |
| `kind` | text | Yes | Rule `kind is one of 'misconduct', 'illness', 'disruption', 'late_arrival', 'paper_error', 'other'` |
| `description` | text | Yes | Rule `(btrim(description) <> '')` |
| `occurred_at` | timestamp | Yes |  |
| `reported_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### exam_papers

Online exam papers and their moderation. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `exam_id` | uuid | Yes | Unique. Links to `exams` |
| `quiz_id` | uuid | Yes | Unique. Links to `quizzes` |
| `attendance_required` | boolean | Yes | Default `true` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'approved'` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `submitted_by` | uuid |  | Links to `users` |
| `submitted_at` | timestamp |  |  |
| `moderated_by` | uuid |  | Links to `users` |
| `moderated_at` | timestamp |  |  |
| `moderation_note` | text |  |  |

Rules across columns:

- `((status <> 'approved') OR ((moderated_by IS NOT NULL) AND (moderated_by <> submitted_by) AND (btrim(moderation_note) <> '')))`
- `((status = 'draft') OR (submitted_by IS NOT NULL))`

### exam_bank_setters

Who may read a secret question bank. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `bank_id` | uuid | Yes | Identifier. Links to `question_banks` |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `added_by` | uuid | Yes | Links to `users` |
| `added_at` | timestamp | Yes | Default `now()` |
| `removed_at` | timestamp |  |  |

### exam_attempt_events

What happened during an online exam attempt. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `attempt_id` | uuid | Yes | Links to `quiz_attempts` |
| `event` | text | Yes | Rule `event is one of 'started', 'resumed', 'saved', 'submitted', 'auto_submitted', 'time_added', 'reopened', 'marked', 'left_page', 'returned', 'connection_lost', 'connection_restored'` |
| `details` | jsonb |  |  |
| `by_user` | uuid |  | Links to `users` |
| `ip` | text |  |  |
| `user_agent` | text |  |  |
| `client_at` | timestamp |  |  |
| `at` | timestamp | Yes | Default `clock_timestamp()` |

### exam_boards

Board meetings that decide on progression and awards. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `title` | text | Yes | Rule `(btrim(title) <> '')` |
| `programme_id` | uuid | Yes | Links to `programmes` |
| `campus_id` | uuid |  | Links to `campuses` |
| `cohort_id` | uuid |  | Links to `cohorts` |
| `term_id` | uuid |  | Links to `academic_terms` |
| `ends_stage` | boolean | Yes | Default `false` |
| `held_on` | date |  |  |
| `members` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(members) = 'array')` |
| `minutes` | text |  |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'confirmed'` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `confirmed_by` | uuid |  | Links to `users` |
| `confirmed_at` | timestamp |  |  |

Rules across columns:

- `((status = 'confirmed') = (confirmed_by IS NOT NULL))`
- `((status = 'draft') OR ((held_on IS NOT NULL) AND (btrim(minutes) <> '')))`
- `confirmed_by <> created_by`

### board_decisions

The board's decision on each student. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `board_id` | uuid | Yes | Identifier. Links to `exam_boards` |
| `enrolment_id` | uuid | Yes | Identifier. Links to `enrolments` |
| `stage` | integer | Yes | Rule `stage > 0` |
| `next_stage` | integer | Yes | Rule `next_stage > 0` |
| `suggested` | text | Yes |  |
| `decision` | text | Yes | Rule `decision is one of 'proceed', 'proceed_with_carry', 'probation', 'resit', 'repeat', 'pending', 'withdraw', 'complete'` |
| `reason` | text |  |  |
| `standing` | jsonb | Yes |  |
| `decided_by` | uuid |  | Links to `users` |

Rules across columns:

- `((decision = suggested) OR (btrim(reason) <> ''))`

### academic_cases

Appeals and misconduct cases. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `kind` | text | Yes | Rule `kind is one of 'appeal', 'misconduct', 'special_consideration'` |
| `student_id` | uuid | Yes | Links to `students` |
| `gradebook_id` | uuid |  | Links to `gradebooks` |
| `result_id` | uuid |  | Links to `results` |
| `incident_id` | uuid |  | Unique. Links to `exam_incidents` |
| `grounds` | text | Yes | Rule `(btrim(grounds) <> '')` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'under_review', 'decided', 'withdrawn'` |
| `assigned_to` | uuid |  | Links to `users` |
| `opened_by` | uuid | Yes | Links to `users` |
| `opened_at` | timestamp | Yes | Default `now()` |
| `outcome` | text |  | Rule `outcome is one of 'upheld', 'partly_upheld', 'rejected', 'proven', 'not_proven', 'granted', 'refused'` |
| `remedy` | text |  |  |
| `decision_note` | text |  |  |
| `decided_by` | uuid |  | Links to `users` |
| `decided_at` | timestamp |  |  |

Rules across columns:

- Unique: `(result_id) WHERE ((kind = 'appeal') AND (status = ANY (ARRAY['open', 'under_review'])))`
- `((kind <> 'appeal') OR (result_id IS NOT NULL))`
- `((outcome IS NULL) OR (outcome = ANY ( CASE kind WHEN 'appeal' THEN ARRAY['upheld', 'partly_upheld', 'rejected'] WHEN 'misconduct' THEN ARRAY['proven', 'not_proven'] ELSE ARRAY['granted', 'refused'] END)))`
- `((status <> 'decided') OR ((outcome IS NOT NULL) AND (btrim(decision_note) <> '')))`
- `((status = 'decided') = (decided_by IS NOT NULL))`
- `decided_by <> opened_by`

### academic_case_events

Steps and evidence in a case. Access: **confidential**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `case_id` | uuid | Yes | Links to `academic_cases` |
| `body` | text | Yes | Rule `(btrim(body) <> '')` |
| `file_id` | uuid |  | Links to `files` |
| `visible_to_student` | boolean | Yes |  |
| `by_user` | uuid | Yes | Links to `users` |
| `at` | timestamp | Yes | Default `now()` |

### academic_documents

Transcripts, certificates and letters issued. Access: **personal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes | Rule `kind is one of 'transcript', 'certificate'` |
| `serial` | text | Yes | Unique |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `content` | jsonb | Yes |  |
| `verification_token` | text | Yes | Unique. **Confidential** |
| `issued_by` | uuid | Yes | Links to `users` |
| `issued_at` | timestamp | Yes | Default `now()` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `replaces_id` | uuid |  | Unique. Links to `academic_documents` |
| `revoked_by` | uuid |  | Links to `users` |
| `revoked_at` | timestamp |  |  |
| `revoke_reason` | text |  |  |

Rules across columns:

- Unique: `(enrolment_id) WHERE ((kind = 'certificate') AND (revoked_at IS NULL))`
- `(((revoked_at IS NULL) = (revoked_by IS NULL)) AND ((revoked_at IS NULL) OR (btrim(revoke_reason) <> '')))`
- `((kind = 'transcript') OR (approval_id IS NOT NULL))`

### document_verifications

Checks of a document by its code. Access: **internal**. Retention: Academic results.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `document_id` | uuid | Yes | Links to `academic_documents` |
| `valid` | boolean | Yes |  |
| `at` | timestamp | Yes | Default `now()` |

## Student accounts and payments

### fee_types

Kinds of fee and the income account of each. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `code` | text | Yes | Identifier. Rule `code ~ '^[a-z][a-z0-9_]{1,40}$'` |
| `name` | text | Yes |  |
| `income_account_id` | uuid | Yes | Links to `ledger_accounts` |
| `is_active` | boolean | Yes | Default `true` |

### fee_items

Fee items of the original screens. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `title` | text (any case) | Yes | Unique |
| `amount` | numeric(14,2) | Yes | Rule `(amount >= (0))` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### class_fees

Fees of a class, used once approved. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `class_id` | uuid | Yes | Identifier. Links to `class_groups` |
| `fee_item_id` | uuid | Yes | Identifier. Links to `fee_items` |
| `amount` | numeric(14,2) | Yes | Rule `(amount >= (0))` |
| `approval_id` | uuid |  | Links to `approval_requests` |

### fee_structures

Fee schedules with their lines and instalments, used once approved. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `category` | text | Yes | Rule `category is one of 'all', 'class', 'student', 'schedule'` |
| `class_id` | uuid |  | Links to `class_groups` |
| `student_id` | uuid |  | Links to `students` |
| `particulars` | jsonb | Yes | Rule `(jsonb_typeof(particulars) = 'array')` |
| `total_amount` | numeric(14,2) | Yes | Rule `(total_amount >= (0))` |
| `created_by` | uuid |  | Links to `users` |
| `archived_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `name` | text |  |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'active', 'retired'` |
| `programme_id` | uuid |  | Links to `programmes` |
| `intake_id` | uuid |  | Links to `intakes` |
| `campus_id` | uuid |  | Links to `campuses` |
| `course_id` | uuid |  | Links to `courses` |
| `academic_year_id` | uuid |  | Links to `academic_years` |
| `student_category` | text |  |  |
| `instalments` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(instalments) = 'array')` |
| `approval_id` | uuid |  | Links to `approval_requests` |

Rules across columns:

- `(((category = 'class') = (class_id IS NOT NULL)) AND ((category = 'student') = (student_id IS NOT NULL)))`
- `((category <> 'schedule') OR ((name IS NOT NULL) AND ((status <> ALL (ARRAY['active', 'retired'])) OR (approval_id IS NOT NULL))))`
- `((status <> 'active') OR (approval_id IS NOT NULL))`

### student_finance_profiles

The fee category of a student. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `category` | text | Yes | Default `'standard'` |
| `updated_at` | timestamp | Yes | Default `now()` |

### student_invoices

Invoices, including balances brought forward. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `invoice_number` | text | Yes | Unique |
| `student_id` | uuid | Yes | Links to `students` |
| `class_id` | uuid |  | Links to `class_groups` |
| `fee_structure_id` | uuid |  | Links to `fee_structures` |
| `term_id` | uuid |  | Links to `academic_terms` |
| `lines` | jsonb | Yes | Rule `(jsonb_typeof(lines) = 'array')` |
| `total_amount` | numeric(14,2) | Yes | Rule `(total_amount > (0))` |
| `currency` | character(3) | Yes | Default `'SLE'::bpchar` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `kind` | text | Yes | Default `'fees'`. Rule `kind is one of 'fees', 'penalty', 'other', 'opening'` |
| `note` | text |  |  |
| `enrolment_id` | uuid |  | Links to `enrolments` |
| `campus_id` | uuid |  | Links to `campuses` |
| `programme_id` | uuid |  | Links to `programmes` |
| `intake_id` | uuid |  | Links to `intakes` |
| `course_id` | uuid |  | Links to `courses` |
| `academic_year_id` | uuid |  | Links to `academic_years` |
| `penalty_for_id` | uuid |  | Unique. Links to `plan_instalments` |
| `import_batch_id` | uuid |  | Links to `import_batches` |

Rules across columns:

- Unique: `(student_id, COALESCE(fee_structure_id, class_id), COALESCE(term_id, '00000000-0000-0000-0000-000000000000'::uuid))`
- `((kind <> 'opening') OR (import_batch_id IS NOT NULL))`

### payment_plans

The instalment plan in force for an invoice, and earlier ones. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `invoice_id` | uuid | Yes | Links to `student_invoices` |
| `kind` | text | Yes | Rule `kind is one of 'standard', 'agreed'` |
| `settled_before` | numeric(14,2) | Yes | Default `0` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_at` | timestamp | Yes | Default `now()` |
| `superseded_at` | timestamp |  |  |

Rules across columns:

- Unique: `(invoice_id) WHERE (superseded_at IS NULL)`
- `((kind = 'standard') OR (approval_id IS NOT NULL))`

### plan_instalments

Instalments of a plan. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `plan_id` | uuid | Yes | Links to `payment_plans` |
| `seq` | integer | Yes | Rule `seq > 0` |
| `label` | text |  |  |
| `due_on` | date | Yes |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |

Rules across columns:

- Unique together: `plan_id`, `seq`

### student_credits

Discounts, waivers, scholarships, credit notes and write-offs. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `credit_number` | text | Yes | Unique |
| `kind` | text | Yes | Rule `kind is one of 'credit_note', 'discount', 'waiver', 'write_off', 'scholarship', 'opening'` |
| `student_id` | uuid | Yes | Links to `students` |
| `invoice_id` | uuid |  | Links to `student_invoices` |
| `award_id` | uuid |  | Links to `scholarship_awards` |
| `amount` | numeric(14,2) | Yes | Rule `(amount <> (0))` |
| `breakdown` | jsonb | Yes | Rule `(jsonb_typeof(breakdown) = 'array')` |
| `reason` | text | Yes |  |
| `reverses_id` | uuid |  | Unique. Links to `student_credits` |
| `approval_id` | uuid | Yes | Links to `approval_requests` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `import_batch_id` | uuid |  | Links to `import_batches` |

Rules across columns:

- `((amount < (0)) = (reverses_id IS NOT NULL))`
- `((kind <> 'opening') OR (import_batch_id IS NOT NULL))`
- `((kind = 'opening') = (invoice_id IS NULL))`
- `((kind = 'scholarship') = (award_id IS NOT NULL))`

### payments

Every attempt to pay, by any method. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `student_id` | uuid |  | Links to `students` |
| `application_id` | uuid |  | Links to `applications` |
| `invoice_id` | uuid |  | Links to `student_invoices` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `currency` | character(3) | Yes | Default `'SLE'::bpchar` |
| `method` | text | Yes | Rule `method is one of 'cash', 'bank_transfer', 'card', 'mobile_money', 'cheque'` |
| `status` | text | Yes | Rule `status is one of 'initiated', 'pending', 'successful', 'failed', 'cancelled', 'reversed', 'refunded', 'disputed'` |
| `provider_code` | text |  | Links to `payment_providers` |
| `provider_reference` | text |  |  |
| `checkout_url` | text |  |  |
| `idempotency_key` | text |  |  |
| `reported_amount` | numeric(14,2) |  |  |
| `exception` | text |  | Rule `exception is one of 'amount_mismatch', 'currency_mismatch', 'invoice_already_settled', 'reversed_by_provider'` |
| `external_reference` | text |  |  |
| `bank_account_id` | uuid |  | Links to `bank_accounts` |
| `paid_on` | date |  |  |
| `proof_file_id` | uuid |  | Links to `files` |
| `cashier_session_id` | uuid |  | Links to `cashier_sessions` |
| `refunded_amount` | numeric(14,2) | Yes | Default `0` |
| `note` | text |  |  |
| `initiated_by` | uuid |  | Links to `users` |
| `initiated_at` | timestamp | Yes | Default `now()` |
| `verified_by` | uuid |  | Links to `users` |
| `settled_at` | timestamp |  |  |
| `updated_at` | timestamp | Yes | Default `now()` |
| `application_fee_payment_id` | uuid |  | Unique. Links to `application_fee_payments` |

Rules across columns:

- Unique: `(initiated_by, idempotency_key) WHERE (idempotency_key IS NOT NULL)`
- Unique: `(method, lower(external_reference)) WHERE ((external_reference IS NOT NULL) AND (provider_code IS NULL) AND (method <> 'cash') AND (status <> ALL (ARRAY['failed', 'cancelled'])))`
- Unique: `(provider_code, provider_reference) WHERE (provider_reference IS NOT NULL)`
- `((cashier_session_id IS NULL) OR (method = 'cash'))`
- `((method <> 'cash') OR (cashier_session_id IS NOT NULL) OR (application_fee_payment_id IS NOT NULL))`
- `((provider_code IS NULL) OR (method = ANY (ARRAY['card', 'mobile_money', 'bank_transfer'])))`
- `((refunded_amount >= (0)) AND (refunded_amount <= amount))`
- `((status <> ALL (ARRAY['successful', 'refunded', 'disputed', 'reversed'])) OR (method = 'cash') OR (provider_code IS NOT NULL) OR (verified_by IS NOT NULL))`
- `(num_nonnulls(student_id, application_id) = 1)`
- `verified_by <> initiated_by`

### payment_events

Each change of state of a payment. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `payment_id` | uuid | Yes | Links to `payments` |
| `from_status` | text |  |  |
| `to_status` | text | Yes |  |
| `source` | text | Yes | Rule `source is one of 'person', 'callback', 'status_check', 'system'` |
| `callback_id` | uuid |  | Links to `payment_callbacks` |
| `note` | text |  |  |
| `actor_id` | uuid |  | Links to `users` |
| `at` | timestamp | Yes | Default `now()` |

### payment_callbacks

Messages received from payment providers. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `provider_code` | text | Yes | Links to `payment_providers` |
| `event_id` | text | Yes |  |
| `event_type` | text | Yes |  |
| `provider_reference` | text |  |  |
| `reference` | text |  |  |
| `amount` | numeric(14,2) |  |  |
| `currency` | text |  |  |
| `payload` | jsonb | Yes |  |
| `outcome` | text | Yes | Default `'received'`. Rule `outcome is one of 'received', 'applied', 'ignored', 'unmatched', 'matched'` |
| `payment_id` | uuid |  | Links to `payments` |
| `deliveries` | integer | Yes | Default `1` |
| `matched_by` | uuid |  | Links to `users` |
| `received_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `provider_code`, `event_id`

### payment_providers

Payment providers and the evidence that they were tested. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `code` | text | Yes | Identifier. Rule `code ~ '^[a-z][a-z0-9_]{1,40}$'` |
| `name` | text | Yes |  |
| `is_simulator` | boolean | Yes | Default `false` |
| `mode` | text | Yes | Default `'sandbox'`. Rule `mode is one of 'sandbox', 'production'` |
| `is_enabled` | boolean | Yes | Default `false` |
| `sandbox_tested_at` | timestamp |  |  |
| `sandbox_evidence` | text |  |  |
| `production_tested_at` | timestamp |  |  |
| `production_evidence` | text |  |  |
| `bank_account_id` | uuid |  | Links to `bank_accounts` |

Rules across columns:

- `(((sandbox_tested_at IS NULL) = (sandbox_evidence IS NULL)) AND ((production_tested_at IS NULL) = (production_evidence IS NULL)))`
- `((NOT is_simulator) OR (mode = 'sandbox'))`
- `((NOT is_simulator) OR (production_tested_at IS NULL))`
- `((mode = 'sandbox') OR (sandbox_tested_at IS NOT NULL))`

### provider_settlements

Money a provider paid to the bank. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `provider_code` | text | Yes | Links to `payment_providers` |
| `settlement_reference` | text | Yes |  |
| `settled_on` | date | Yes |  |
| `bank_account_id` | uuid | Yes | Links to `bank_accounts` |
| `gross` | numeric(14,2) | Yes |  |
| `fees` | numeric(14,2) | Yes | Rule `(fees >= (0))` |
| `net` | numeric(14,2) | Yes |  |
| `status` | text | Yes | Default `'loaded'`. Rule `status is one of 'loaded', 'posted'` |
| `loaded_by` | uuid | Yes | Links to `users` |
| `loaded_at` | timestamp | Yes | Default `now()` |
| `posted_by` | uuid |  | Links to `users` |

Rules across columns:

- Unique together: `provider_code`, `settlement_reference`
- `((net = (gross - fees)) AND (net > (0)))`

### provider_settlement_lines

Payments inside a settlement. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `settlement_id` | uuid | Yes | Links to `provider_settlements` |
| `provider_reference` | text | Yes |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount <> (0))` |
| `fee` | numeric(14,2) | Yes | Default `0`. Rule `(fee >= (0))` |
| `payment_id` | uuid |  | Links to `payments` |
| `result` | text | Yes | Rule `result is one of 'matched', 'unknown_payment', 'amount_differs', 'not_successful', 'already_settled'` |

Rules across columns:

- Unique together: `settlement_id`, `provider_reference`, `amount`

### simulator_charges

Pretend payments for development and staging. Access: **confidential**. Retention: Technical records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `provider_reference` | text | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `amount` | numeric(14,2) | Yes |  |
| `currency` | text | Yes |  |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'successful', 'failed', 'cancelled', 'reversed'` |
| `refunds` | jsonb | Yes | Default `'{}'::jsonb` |
| `created_at` | timestamp | Yes | Default `now()` |

### fee_payments

Receipts and their reversals. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `receipt_number` | text | Yes | Unique |
| `invoice_id` | uuid |  | Links to `student_invoices` |
| `amount` | numeric(14,2) | Yes | Rule `(amount <> (0))` |
| `method` | text | Yes | Rule `method is one of 'cash', 'bank_transfer', 'card', 'mobile_money', 'cheque'` |
| `reference` | text |  |  |
| `notes` | text |  |  |
| `reverses_id` | uuid |  | Unique. Links to `fee_payments` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `recorded_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `student_id` | uuid |  | Links to `students` |
| `application_id` | uuid |  | Links to `applications` |
| `payment_id` | uuid |  | Links to `payments` |

Rules across columns:

- Unique: `(payment_id) WHERE (reverses_id IS NULL)`
- `(((amount < (0)) = (reverses_id IS NOT NULL)) AND ((reverses_id IS NULL) = (approval_id IS NULL)))`
- `(num_nonnulls(student_id, application_id) = 1)`

### payment_allocations

Which invoices a receipt or credit settled. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `invoice_id` | uuid | Yes | Links to `student_invoices` |
| `fee_payment_id` | uuid |  | Links to `fee_payments` |
| `credit_id` | uuid |  | Links to `student_credits` |
| `amount` | numeric(14,2) | Yes | Rule `(amount <> (0))` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `(num_nonnulls(fee_payment_id, credit_id) = 1)`

### refunds

Refunds from request to payment. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `refund_number` | text | Yes | Unique |
| `student_id` | uuid |  | Links to `students` |
| `application_id` | uuid |  | Links to `applications` |
| `payment_id` | uuid |  | Links to `payments` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `reason` | text | Yes |  |
| `payee_details` | text | Yes |  |
| `status` | text | Yes | Default `'requested'`. Rule `status is one of 'requested', 'awaiting_approval', 'approved', 'processing', 'paid', 'rejected', 'cancelled'` |
| `review_note` | text |  |  |
| `reviewed_by` | uuid |  | Links to `users` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `approved_by` | uuid |  | Links to `users` |
| `method` | text |  | Rule `method is one of 'cash', 'bank_transfer', 'mobile_money', 'cheque', 'provider'` |
| `reference` | text |  |  |
| `bank_account_id` | uuid |  | Links to `bank_accounts` |
| `cashier_session_id` | uuid |  | Links to `cashier_sessions` |
| `failure_note` | text |  |  |
| `paid_by` | uuid |  | Links to `users` |
| `paid_at` | timestamp |  |  |
| `requested_by` | uuid | Yes | Links to `users` |
| `requested_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((application_id IS NULL) OR (payment_id IS NOT NULL))`
- `((status <> 'paid') OR ((paid_at IS NOT NULL) AND (method IS NOT NULL) AND (reference IS NOT NULL)))`
- `((status <> ALL (ARRAY['approved', 'processing', 'paid'])) OR ((approval_id IS NOT NULL) AND (approved_by IS NOT NULL)))`
- `(num_nonnulls(student_id, application_id) = 1)`
- `paid_by <> approved_by`

### fee_reminders

Reminders already sent for an instalment. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `instalment_id` | uuid | Yes | Identifier. Links to `plan_instalments` |
| `kind` | text | Yes | Identifier. Rule `kind is one of 'due_soon', 'overdue'` |
| `sent_at` | timestamp | Yes | Default `now()` |

### financial_holds

Services held back because of money owed. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `student_id` | uuid | Yes | Links to `students` |
| `services` | text[] | Yes | Rule `(cardinality(services) > 0)` |
| `reason` | text | Yes |  |
| `approval_id` | uuid | Yes | Links to `approval_requests` |
| `placed_at` | timestamp | Yes | Default `now()` |
| `released_by` | uuid |  | Links to `users` |
| `released_at` | timestamp |  |  |
| `release_note` | text |  |  |

### cashier_sessions

A cashier's day: float, cash counted and difference. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `cashier_id` | uuid | Yes | Links to `users` |
| `campus_id` | uuid |  | Links to `campuses` |
| `opening_float` | numeric(14,2) | Yes | Default `0`. Rule `(opening_float >= (0))` |
| `opened_at` | timestamp | Yes | Default `now()` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'closed', 'reviewed'` |
| `closed_at` | timestamp |  |  |
| `expected_cash` | numeric(14,2) |  |  |
| `counted_cash` | numeric(14,2) |  | Rule `(counted_cash >= (0))` |
| `count_detail` | jsonb |  |  |
| `difference_reason` | text |  |  |
| `reviewed_by` | uuid |  | Links to `users` |
| `reviewed_at` | timestamp |  |  |
| `review_note` | text |  |  |

Rules across columns:

- Unique: `(cashier_id) WHERE (status = 'open')`
- `((status = 'open') OR ((counted_cash IS NOT NULL) AND ((counted_cash = expected_cash) OR (difference_reason IS NOT NULL))))`
- `((status = 'reviewed') = (reviewed_by IS NOT NULL))`
- `reviewed_by <> cashier_id`

### cash_deposits

Cash taken to the bank. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `bank_account_id` | uuid | Yes | Links to `bank_accounts` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `deposited_on` | date | Yes |  |
| `reference` | text | Yes |  |
| `recorded_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `bank_account_id`, `reference`

### sponsors

Organisations and people who fund scholarships. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text (any case) | Yes | Unique |
| `contact_name` | text |  |  |
| `email` | text |  |  |
| `phone` | text |  |  |
| `address` | text |  |  |
| `reporting_obligations` | text |  |  |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |

### sponsor_payments

Money received from sponsors. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `sponsor_id` | uuid | Yes | Links to `sponsors` |
| `scheme_id` | uuid |  | Links to `scholarship_schemes` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `method` | text | Yes | Rule `method is one of 'cash', 'bank_transfer', 'card', 'mobile_money', 'cheque'` |
| `reference` | text | Yes |  |
| `bank_account_id` | uuid |  | Links to `bank_accounts` |
| `received_on` | date | Yes |  |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'verified', 'rejected'` |
| `recorded_by` | uuid | Yes | Links to `users` |
| `recorded_at` | timestamp | Yes | Default `now()` |
| `verified_by` | uuid |  | Links to `users` |
| `verified_at` | timestamp |  |  |

Rules across columns:

- Unique: `(method, lower(reference)) WHERE (status <> 'rejected')`
- `((status = 'pending') = (verified_by IS NULL))`
- `verified_by <> recorded_by`

### scholarship_schemes

Scholarship schemes and their rules. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes |  |
| `sponsor_id` | uuid |  | Links to `sponsors` |
| `award_type` | text | Yes | Rule `award_type is one of 'percentage', 'fixed'` |
| `award_value` | numeric(14,2) | Yes | Rule `(award_value > (0))` |
| `covered_fee_types` | text[] | Yes | Default `'{}'` |
| `can_combine` | boolean | Yes | Default `false` |
| `academic_year_id` | uuid |  | Links to `academic_years` |
| `programme_ids` | uuid[] | Yes | Default `'{}'::uuid[]` |
| `eligibility` | text | Yes |  |
| `documents` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(documents) = 'array')` |
| `rubric` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(rubric) = 'array')` |
| `panel_size` | integer | Yes | Default `2`. Rule `panel_size > 0` |
| `funding_limit` | numeric(14,2) |  | Rule `(funding_limit > (0))` |
| `max_awards` | integer |  | Rule `max_awards > 0` |
| `renewal_conditions` | text |  |  |
| `opens_at` | timestamp | Yes |  |
| `closes_at` | timestamp | Yes |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'open', 'closed'` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((award_type = 'fixed') OR (award_value <= (100)))`
- `closes_at > opens_at`

### scholarship_applications

Applications for a scholarship, with the circumstances given. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `scheme_id` | uuid | Yes | Links to `scholarship_schemes` |
| `student_id` | uuid | Yes | Links to `students` |
| `statement` | text | Yes |  |
| `circumstances` | text |  |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'shortlisted', 'proposed', 'awarded', 'declined', 'withdrawn'` |
| `eligibility_confirmed_by` | uuid |  | Links to `users` |
| `decision_note` | text |  |  |
| `submitted_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `scheme_id`, `student_id`

### scholarship_documents

Documents with a scholarship application. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `application_id` | uuid | Yes | Links to `scholarship_applications` |
| `doc_type` | text | Yes |  |
| `file_id` | uuid | Yes | Links to `files` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `application_id`, `doc_type`

### scholarship_scores

Scores given by the panel. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `application_id` | uuid | Yes | Identifier. Links to `scholarship_applications` |
| `reviewer_id` | uuid | Yes | Identifier. Links to `users` |
| `scores` | jsonb | Yes |  |
| `total` | numeric(8,2) | Yes |  |
| `note` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

### scholarship_awards

Scholarships awarded. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `scheme_id` | uuid | Yes | Links to `scholarship_schemes` |
| `application_id` | uuid |  | Links to `scholarship_applications` |
| `student_id` | uuid | Yes | Links to `students` |
| `award_type` | text | Yes | Rule `award_type is one of 'percentage', 'fixed'` |
| `award_value` | numeric(14,2) | Yes | Rule `(award_value > (0))` |
| `academic_year_id` | uuid |  | Links to `academic_years` |
| `renews_id` | uuid |  | Links to `scholarship_awards` |
| `letter_number` | text |  | Unique |
| `status` | text | Yes | Default `'proposed'`. Rule `status is one of 'proposed', 'active', 'ended', 'rejected'` |
| `end_reason` | text |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `proposed_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(scheme_id, student_id, COALESCE(academic_year_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE (status = ANY (ARRAY['proposed', 'active']))`
- `((award_type = 'fixed') OR (award_value <= (100)))`
- `((status = ANY (ARRAY['proposed', 'rejected'])) OR ((approval_id IS NOT NULL) AND (letter_number IS NOT NULL)))`

## Accounting, payables and payroll

### ledger_accounts

Chart of accounts. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text | Yes | Unique. Rule `code ~ '^[0-9A-Za-z.-]{1,20}$'` |
| `name` | text | Yes | Rule `(btrim(name) <> '')` |
| `type` | text | Yes | Rule `type is one of 'asset', 'liability', 'equity', 'income', 'expense'` |
| `system_key` | text |  | Unique |
| `is_cash` | boolean | Yes | Default `false` |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((NOT is_cash) OR (type = 'asset'))`

### financial_periods

Periods open or closed for posting. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes | Unique |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'closed'` |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `ends_on >= starts_on`
- `EXCLUDE USING gist (daterange(starts_on, ends_on, '[]') WITH &&)`

### cost_centres

Cost centres and projects. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `kind` | text | Yes | Default `'cost_centre'`. Rule `kind is one of 'cost_centre', 'project'` |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |

### journal_entries

Entries in the double-entry ledger. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `entry_number` | text | Yes | Unique |
| `entry_date` | date | Yes |  |
| `description` | text | Yes |  |
| `source_type` | text | Yes |  |
| `source_id` | uuid |  |  |
| `event` | text | Yes | Default `'posted'` |
| `total` | numeric(16,2) | Yes | Rule `(total > (0))` |
| `status` | text | Yes | Default `'posted'`. Rule `status is one of 'pending', 'posted', 'rejected'` |
| `reverses_id` | uuid |  | Unique. Links to `journal_entries` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `posted_at` | timestamp |  |  |

Rules across columns:

- Unique: `(source_type, source_id, event) WHERE (source_id IS NOT NULL)`
- `((source_type <> 'manual') OR (status <> 'posted') OR (approval_id IS NOT NULL))`
- `((source_type = 'manual') OR (source_id IS NOT NULL))`

### journal_lines

Debits and credits of an entry. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `entry_id` | uuid | Yes | Links to `journal_entries` |
| `account_id` | uuid | Yes | Links to `ledger_accounts` |
| `debit` | numeric(16,2) | Yes | Default `0`. Rule `(debit >= (0))` |
| `credit` | numeric(16,2) | Yes | Default `0`. Rule `(credit >= (0))` |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `programme_id` | uuid |  | Links to `programmes` |
| `cost_centre_id` | uuid |  | Links to `cost_centres` |
| `memo` | text |  |  |

Rules across columns:

- `((debit = (0)) <> (credit = (0)))`

### ledger_exports

Exports made for QuickBooks or Xero. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `format` | text | Yes | Rule `format is one of 'quickbooks', 'xero', 'generic'` |
| `from_date` | date | Yes |  |
| `to_date` | date | Yes |  |
| `entries` | integer | Yes |  |
| `total` | numeric(16,2) | Yes |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### ledger_export_entries

Entries inside an export. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `entry_id` | uuid | Yes | Identifier. Links to `journal_entries` |
| `export_id` | uuid | Yes | Links to `ledger_exports` |

### bank_accounts

The College's bank accounts. Students see those they may pay into. Access: **internal**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `bank_name` | text | Yes |  |
| `bank_address` | text | Yes |  |
| `bank_no` | text | Yes | Unique |
| `bank_logo` | text | Yes | Default `''` |
| `instructions` | text | Yes | Default `''` |
| `account_holder_name` | text |  |  |
| `routing_number` | text |  |  |
| `swift_code` | text |  |  |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |
| `ledger_account_id` | uuid |  | Unique. Links to `ledger_accounts` |

### bank_statement_lines

Lines of bank statements. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `bank_account_id` | uuid | Yes | Links to `bank_accounts` |
| `line_date` | date | Yes |  |
| `description` | text | Yes |  |
| `reference` | text |  |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount <> (0))` |
| `fingerprint` | text | Yes |  |
| `loaded_by` | uuid | Yes | Links to `users` |
| `loaded_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `bank_account_id`, `fingerprint`

### bank_matches

Statement lines matched to the ledger. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `statement_line_id` | uuid | Yes | Identifier. Links to `bank_statement_lines` |
| `journal_line_id` | uuid | Yes | Identifier. Unique. Links to `journal_lines` |
| `matched_by` | uuid | Yes | Links to `users` |
| `matched_at` | timestamp | Yes | Default `now()` |

### bank_reconciliations

Completed reconciliations. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `bank_account_id` | uuid | Yes | Links to `bank_accounts` |
| `statement_date` | date | Yes |  |
| `statement_balance` | numeric(16,2) | Yes |  |
| `ledger_balance` | numeric(16,2) | Yes |  |
| `unmatched_ledger` | numeric(16,2) | Yes |  |
| `unmatched_statement` | numeric(16,2) | Yes |  |
| `note` | text |  |  |
| `completed_by` | uuid | Yes | Links to `users` |
| `completed_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `bank_account_id`, `statement_date`
- `(statement_balance = ((ledger_balance - unmatched_ledger) + unmatched_statement))`

### budgets

Budgets. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text | Yes | Unique |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'approved', 'retired'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status = ANY (ARRAY['draft', 'submitted'])) OR (approval_id IS NOT NULL))`
- `ends_on > starts_on`

### budget_lines

Budgeted amounts by account. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `budget_id` | uuid | Yes | Links to `budgets` |
| `account_id` | uuid | Yes | Links to `ledger_accounts` |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `cost_centre_id` | uuid |  | Links to `cost_centres` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `explanation` | text |  |  |

Rules across columns:

- Unique together: `budget_id`, `account_id`, `campus_id`, `department_id`, `cost_centre_id`

### suppliers

Suppliers and how they are paid. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text (any case) | Yes | Unique |
| `tax_number` | text |  |  |
| `contact_name` | text |  |  |
| `email` | text |  |  |
| `phone` | text |  |  |
| `address` | text |  |  |
| `payment_details` | text |  |  |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### purchase_orders

Orders to suppliers. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `po_number` | text | Yes | Unique |
| `supplier_id` | uuid | Yes | Links to `suppliers` |
| `ordered_on` | date | Yes |  |
| `note` | text |  |  |
| `total` | numeric(14,2) | Yes | Rule `(total > (0))` |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'closed'` |
| `budget_warning` | text |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status = ANY (ARRAY['awaiting_approval', 'rejected'])) OR (approval_id IS NOT NULL))`

### purchase_order_lines

How an order is charged to accounts. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `parent_id` | uuid | Yes | Links to `purchase_orders` |
| `account_id` | uuid | Yes | Links to `ledger_accounts` |
| `description` | text | Yes |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `cost_centre_id` | uuid |  | Links to `cost_centres` |

### payables

Supplier bills and staff expense claims. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `payable_number` | text | Yes | Unique |
| `kind` | text | Yes | Rule `kind is one of 'supplier_bill', 'expense_claim'` |
| `supplier_id` | uuid |  | Links to `suppliers` |
| `claimant_id` | uuid |  | Links to `users` |
| `purchase_order_id` | uuid |  | Links to `purchase_orders` |
| `supplier_reference` | text |  |  |
| `billed_on` | date | Yes |  |
| `due_on` | date | Yes |  |
| `note` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `total` | numeric(14,2) | Yes | Rule `(total > (0))` |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'voided'` |
| `budget_warning` | text |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `match_warning` | text |  |  |

Rules across columns:

- Unique: `(supplier_id, lower(supplier_reference)) WHERE (status = ANY (ARRAY['awaiting_approval', 'approved']))`
- `(((kind = 'supplier_bill') = (supplier_id IS NOT NULL)) AND ((kind = 'expense_claim') = (claimant_id IS NOT NULL)))`
- `((kind = 'expense_claim') OR (supplier_reference IS NOT NULL))`
- `((status = ANY (ARRAY['awaiting_approval', 'rejected'])) OR (approval_id IS NOT NULL))`

### payable_lines

How a bill is charged to accounts. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `parent_id` | uuid | Yes | Links to `payables` |
| `account_id` | uuid | Yes | Links to `ledger_accounts` |
| `description` | text | Yes |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `cost_centre_id` | uuid |  | Links to `cost_centres` |

### payment_vouchers

Payments to suppliers and staff, prepared, approved and paid. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `voucher_number` | text | Yes | Unique |
| `supplier_id` | uuid |  | Links to `suppliers` |
| `claimant_id` | uuid |  | Links to `users` |
| `total` | numeric(14,2) | Yes | Rule `(total > (0))` |
| `method` | text | Yes | Rule `method is one of 'cash', 'bank_transfer', 'mobile_money', 'cheque'` |
| `bank_account_id` | uuid |  | Links to `bank_accounts` |
| `note` | text |  |  |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'paid', 'cancelled'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `approved_by` | uuid |  | Links to `users` |
| `reference` | text |  |  |
| `paid_by` | uuid |  | Links to `users` |
| `paid_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `(((status = 'paid') = (paid_by IS NOT NULL)) AND ((status <> 'paid') OR ((reference IS NOT NULL) AND (approval_id IS NOT NULL))))`
- `((method = 'cash') OR (bank_account_id IS NOT NULL))`
- `(num_nonnulls(supplier_id, claimant_id) = 1)`
- `paid_by <> approved_by`

### voucher_lines

Bills a voucher pays. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `voucher_id` | uuid | Yes | Identifier. Links to `payment_vouchers` |
| `payable_id` | uuid | Yes | Identifier. Links to `payables` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |

### salaries

A month's pay of one member of staff. Access: **confidential**. Retention: Payroll records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `role` | text | Yes | Rule `role is one of 'lecturer', 'admin'` |
| `salary_month` | text | Yes | Rule `(salary_month ~ '^[0-9]{4}-(0[1-9]\|1[0-2])$')` |
| `date` | date | Yes |  |
| `salary` | numeric(14,2) | Yes | Rule `(salary >= (0))` |
| `bonus` | numeric(14,2) | Yes | Default `0`. Rule `(bonus >= (0))` |
| `deduction` | numeric(14,2) | Yes | Default `0`. Rule `(deduction >= (0))` |
| `total_amount` | numeric(14,2) | Yes | Default `((salary + bonus) - deduction)`. Rule `(total_amount >= (0))` |
| `remarks` | text | Yes | Default `''` |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'paid', 'cancelled'` |
| `prepared_by` | uuid | Yes | Links to `users` |
| `paid_by` | uuid |  | Links to `users` |
| `paid_date` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(user_id, salary_month) WHERE (status <> 'cancelled')`
- `((status = 'paid') = (paid_by IS NOT NULL))`
- `paid_by <> prepared_by`

### salary_components

Allowances and deductions in a month's pay. Access: **confidential**. Retention: Payroll records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `salary_id` | uuid | Yes | Identifier. Links to `salaries` |
| `component_id` | uuid | Yes | Identifier. Links to `payroll_components` |
| `amount` | numeric(14,2) | Yes | Rule `(amount >= (0))` |

### payroll_components

Kinds of allowance and deduction. Access: **internal**. Retention: Payroll records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text (any case) | Yes |  |
| `kind` | text | Yes | Rule `kind is one of 'allowance', 'deduction'` |
| `basis` | text | Yes | Rule `basis is one of 'fixed', 'percent_of_salary'` |
| `value` | numeric(14,2) | Yes | Rule `(value > (0))` |
| `is_statutory` | boolean | Yes | Default `false` |
| `effective_from` | text | Yes | Rule `(effective_from ~ '^[0-9]{4}-(0[1-9]\|1[0-2])$')` |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'retired'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(name) WHERE (status = ANY (ARRAY['awaiting_approval', 'approved']))`
- `((basis = 'fixed') OR (value <= (100)))`
- `((status = ANY (ARRAY['awaiting_approval', 'rejected'])) OR (approval_id IS NOT NULL))`

## Staff

### staff_profiles

The employment record of a member of staff. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `employee_id` | text |  | Unique |
| `department` | text |  |  |
| `position` | text |  |  |
| `date_of_joining` | date |  |  |
| `marital_status` | text |  |  |
| `blood_group` | text |  |  |
| `campus_id` | uuid |  | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `line_manager_id` | uuid |  | Links to `users` |
| `employment_type` | text |  | Rule `employment_type is one of 'full_time', 'part_time', 'adjunct', 'volunteer', 'intern'` |
| `employment_status` | text | Yes | Default `'active'`. Rule `employment_status is one of 'active', 'leaving', 'left'` |
| `left_on` | date |  |  |
| `biography` | text |  |  |
| `biography_approval_id` | uuid |  | Links to `approval_requests` |

Rules across columns:

- `((biography IS NULL) = (biography_approval_id IS NULL))`
- `((employment_status = 'left') = (left_on IS NOT NULL))`
- `line_manager_id <> user_id`

### staff_contracts

Contracts and their end. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `contract_number` | text | Yes | Unique |
| `user_id` | uuid | Yes | Links to `users`. Rule `EXCLUDE USING gist (user_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&) WHERE (((kind = 'contract') AND (status = ANY (ARRAY['awaiting_approval', 'approved']))))` |
| `kind` | text | Yes | Rule `kind is one of 'contract', 'engagement_letter'` |
| `position` | text | Yes |  |
| `employment_type` | text | Yes | Rule `employment_type is one of 'full_time', 'part_time', 'adjunct', 'volunteer', 'intern'` |
| `starts_on` | date | Yes |  |
| `ends_on` | date |  |  |
| `pay_basis` | text | Yes | Rule `pay_basis is one of 'monthly', 'hourly', 'fixed_sum', 'unpaid'` |
| `pay_amount` | numeric(14,2) |  | Rule `(pay_amount > (0))` |
| `weekly_hours` | numeric(5,1) |  | Rule `(weekly_hours > (0))` |
| `terms` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'cancelled', 'ended'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `accepted_at` | timestamp |  |  |
| `ended_on` | date |  |  |
| `end_reason` | text |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((pay_basis = 'unpaid') = (pay_amount IS NULL))`
- `((status <> ALL (ARRAY['approved', 'ended'])) OR (approval_id IS NOT NULL))`
- `((status = 'ended') = (ended_on IS NOT NULL))`
- `ends_on >= starts_on`

### staff_documents

Documents on a staff file. Only HR opens them. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `kind` | text | Yes | Rule `kind is one of 'identity', 'credential', 'licence', 'work_permit', 'contract', 'medical', 'reference', 'disciplinary', 'other'` |
| `title` | text | Yes |  |
| `file_id` | uuid | Yes | Links to `files` |
| `issued_on` | date |  |  |
| `expires_on` | date |  |  |
| `uploaded_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `withdrawn_at` | timestamp |  |  |
| `withdrawn_by` | uuid |  | Links to `users` |

Rules across columns:

- `expires_on > issued_on`

### staff_background

Qualifications, experience and training. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `kind` | text | Yes | Rule `kind is one of 'qualification', 'experience', 'development'` |
| `title` | text | Yes |  |
| `organisation` | text | Yes |  |
| `detail` | text |  |  |
| `started_on` | date |  |  |
| `ended_on` | date |  |  |
| `hours` | numeric(6,1) |  | Rule `(hours > (0))` |
| `document_id` | uuid |  | Links to `staff_documents` |
| `verified_by` | uuid |  | Links to `users` |
| `verified_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((verified_by IS NULL) = (verified_at IS NULL))`
- `ended_on >= started_on`
- `verified_by <> user_id`

### staff_moves

Changes of post, department or campus. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `before` | jsonb | Yes |  |
| `after` | jsonb | Yes |  |
| `reason` | text | Yes |  |
| `roles_revoked` | text[] | Yes | Default `'{}'` |
| `moved_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### staff_checklists

Joining and leaving checklists. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `kind` | text | Yes | Rule `kind is one of 'onboarding', 'offboarding'` |
| `last_working_day` | date |  |  |
| `reason` | text |  |  |
| `access_ended_at` | timestamp |  |  |
| `completed_at` | timestamp |  |  |
| `cancelled_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(user_id) WHERE ((completed_at IS NULL) AND (cancelled_at IS NULL))`
- `((kind <> 'offboarding') OR (completed_at IS NULL) OR (access_ended_at IS NOT NULL))`
- `((kind = 'offboarding') = (last_working_day IS NOT NULL))`

### staff_checklist_tasks

Tasks on a checklist. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `checklist_id` | uuid | Yes | Links to `staff_checklists` |
| `position` | integer | Yes |  |
| `title` | text | Yes |  |
| `assigned_to` | uuid |  | Links to `users` |
| `due_on` | date |  |  |
| `outcome` | text |  | Rule `outcome is one of 'done', 'not_needed'` |
| `note` | text |  |  |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |

Rules across columns:

- `((outcome <> 'not_needed') OR (note IS NOT NULL))`
- `((outcome IS NULL) = (closed_at IS NULL))`

### staff_attendance

Daily attendance of staff. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `date` | date | Yes |  |
| `status` | text | Yes | Rule `status is one of 'present', 'absent', 'leave'` |
| `marked_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `user_id`, `date`

### leave_types

Kinds of leave and the days allowed. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text (any case) | Yes | Unique |
| `days_per_year` | numeric(5,1) |  | Rule `(days_per_year >= (0))` |
| `is_paid` | boolean | Yes | Default `true` |
| `needs_document` | boolean | Yes | Default `false` |
| `needs_notice` | boolean | Yes | Default `true` |
| `is_active` | boolean | Yes | Default `true` |

### leave_entitlements

Leave days of a person in a year. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `leave_type_id` | uuid | Yes | Identifier. Links to `leave_types` |
| `year` | integer | Yes | Identifier. Rule `((year >= 2000) AND (year <= 2200))` |
| `days` | numeric(5,1) | Yes | Rule `(days >= (0))` |
| `note` | text |  |  |
| `set_by` | uuid | Yes | Links to `users` |

### leave_requests

Requests for leave, with the reason. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `leave_number` | text | Yes | Unique |
| `user_id` | uuid | Yes | Links to `users`. Rule `EXCLUDE USING gist (user_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&) WHERE ((status = ANY (ARRAY['awaiting_approval', 'approved'])))` |
| `leave_type_id` | uuid | Yes | Links to `leave_types` |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |
| `half_day` | text |  | Rule `half_day is one of 'morning', 'afternoon'` |
| `days` | numeric(5,1) | Yes | Rule `(days > (0))` |
| `reason` | text |  |  |
| `cover_note` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'cancelled'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `absence_id` | uuid |  | Links to `lecturer_absences` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((half_day IS NULL) OR (starts_on = ends_on))`
- `((status <> 'approved') OR (approval_id IS NOT NULL))`
- `(date_part('year', starts_on) = date_part('year', ends_on))`
- `ends_on >= starts_on`

### performance_reviews

Appraisals. Access: **confidential**. Retention: Staff files.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid | Yes | Links to `users` |
| `reviewer_id` | uuid | Yes | Links to `users` |
| `title` | text | Yes |  |
| `period_from` | date | Yes |  |
| `period_to` | date | Yes |  |
| `criteria` | jsonb | Yes | Rule `(jsonb_typeof(criteria) = 'array')` |
| `self_assessment` | text |  |  |
| `ratings` | jsonb |  |  |
| `strengths` | text |  |  |
| `improvements` | text |  |  |
| `goals` | jsonb | Yes | Default `'[]'::jsonb`. Rule `(jsonb_typeof(goals) = 'array')` |
| `staff_response` | text |  |  |
| `status` | text | Yes | Default `'self_assessment'`. Rule `status is one of 'self_assessment', 'with_reviewer', 'shared', 'acknowledged', 'cancelled'` |
| `shared_at` | timestamp |  |  |
| `acknowledged_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> ALL (ARRAY['shared', 'acknowledged'])) OR ((ratings IS NOT NULL) AND (shared_at IS NOT NULL)))`
- `period_to > period_from`
- `reviewer_id <> user_id`

## Library

### library_items

Titles in the catalogue. Access: **public**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes | Default `'book'`. Rule `kind is one of 'book', 'journal', 'thesis', 'audio_visual', 'map', 'other'` |
| `title` | text | Yes | Rule `(btrim(title) <> '')` |
| `subtitle` | text |  |  |
| `authors` | text[] | Yes | Default `'{}'` |
| `isbn` | text |  |  |
| `publisher` | text |  |  |
| `published_year` | integer |  | Rule `((published_year >= 1000) AND (published_year <= 2200))` |
| `edition` | text |  |  |
| `language` | text |  |  |
| `subjects` | text[] | Yes | Default `'{}'` |
| `call_number` | text |  |  |
| `description` | text |  |  |
| `reference_only` | boolean | Yes | Default `false` |
| `withdrawn_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### library_copies

Copies of a title, their barcode and place. Access: **internal**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `item_id` | uuid | Yes | Links to `library_items` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `barcode` | text (any case) | Yes | Unique |
| `shelf` | text |  |  |
| `condition` | text | Yes | Default `'good'`. Rule `condition is one of 'new', 'good', 'fair', 'poor'` |
| `status` | text | Yes | Default `'in_use'`. Rule `status is one of 'in_use', 'repair', 'lost', 'withdrawn'` |
| `cost` | numeric(14,2) |  | Rule `(cost >= (0))` |
| `acquired_on` | date |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

### library_loans

Who borrowed what, and when it came back. Access: **personal**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `copy_id` | uuid | Yes | Links to `library_copies` |
| `person_id` | uuid | Yes | Links to `persons` |
| `borrower_kind` | text | Yes | Rule `borrower_kind is one of 'student', 'staff'` |
| `issued_by` | uuid | Yes | Links to `users` |
| `issued_at` | timestamp | Yes | Default `now()` |
| `due_on` | date | Yes |  |
| `renewals` | integer | Yes | Default `0` |
| `returned_at` | timestamp |  |  |
| `returned_to` | uuid |  | Links to `users` |
| `outcome` | text |  | Rule `outcome is one of 'returned', 'damaged', 'lost'` |
| `note` | text |  |  |

Rules across columns:

- Unique: `(copy_id) WHERE (returned_at IS NULL)`
- `((returned_at IS NULL) = (outcome IS NULL))`

### library_reservations

Titles people are waiting for. Access: **personal**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `item_id` | uuid | Yes | Links to `library_items` |
| `person_id` | uuid | Yes | Links to `persons` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `status` | text | Yes | Default `'waiting'`. Rule `status is one of 'waiting', 'ready', 'collected', 'expired', 'cancelled'` |
| `copy_id` | uuid |  | Links to `library_copies` |
| `keep_until` | date |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `closed_at` | timestamp |  |  |

Rules across columns:

- Unique: `(copy_id) WHERE (status = 'ready')`
- Unique: `(item_id, person_id) WHERE (status = ANY (ARRAY['waiting', 'ready']))`
- `((status <> 'ready') OR ((copy_id IS NOT NULL) AND (keep_until IS NOT NULL)))`

### library_charges

Charges for loss or damage. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `loan_id` | uuid | Yes | Links to `library_loans` |
| `reason` | text | Yes | Rule `reason is one of 'late', 'damaged', 'lost'` |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `status` | text | Yes | Default `'due'`. Rule `status is one of 'due', 'billed', 'waived'` |
| `invoice_id` | uuid |  | Links to `student_invoices` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `loan_id`, `reason`
- `((status <> 'waived') OR (approval_id IS NOT NULL))`
- `((status = 'billed') = (invoice_id IS NOT NULL))`

### overdue_notices

Notices already sent about a late item. Access: **personal**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `student_id` | uuid | Yes | Identifier. Links to `students` |
| `item_id` | uuid | Yes | Identifier |
| `sent_at` | timestamp | Yes | Default `now()` |

### digital_resources

Online journals, databases and files. Access: **internal**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `title` | text | Yes |  |
| `description` | text |  |  |
| `provider` | text |  |  |
| `url` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `licence` | text | Yes |  |
| `licence_note` | text |  |  |
| `open_to` | text[] | Yes | Default `'{student,staff}'`. Rule `((open_to <@ '{student,staff}') AND (cardinality(open_to) > 0))` |
| `programme_ids` | uuid[] | Yes | Default `'{}'::uuid[]` |
| `named_users` | integer |  | Rule `named_users > 0` |
| `starts_on` | date |  |  |
| `expires_on` | date |  |  |
| `campus_id` | uuid |  | Links to `campuses` |
| `withdrawn_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `expires_on >= starts_on`
- `(num_nonnulls(url, file_id) = 1)`

### digital_access

Who opened a digital resource. Access: **personal**. Retention: Library records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `resource_id` | uuid | Yes | Identifier. Links to `digital_resources` |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `first_opened_at` | timestamp | Yes | Default `now()` |
| `last_opened_at` | timestamp | Yes | Default `now()` |
| `times` | integer | Yes | Default `1` |

## Assets, maintenance and safety

### assets

Things the College owns, with their tag, place and state. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `asset_tag` | text (any case) | Yes | Unique |
| `name` | text | Yes | Rule `(btrim(name) <> '')` |
| `category` | text | Yes | Rule `category is one of 'computer', 'projector', 'lab_equipment', 'camera', 'software_licence', 'furniture', 'vehicle', 'generator', 'network', 'other'` |
| `brand` | text |  |  |
| `model` | text |  |  |
| `serial_number` | text |  |  |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `room_id` | uuid |  | Links to `rooms` |
| `place` | text |  |  |
| `custodian_id` | uuid |  | Links to `users` |
| `condition` | text | Yes | Default `'good'`. Rule `condition is one of 'new', 'good', 'fair', 'poor', 'broken'` |
| `status` | text | Yes | Default `'in_store'`. Rule `status is one of 'in_store', 'in_use', 'repair', 'lost', 'disposed'` |
| `supplier_id` | uuid |  | Links to `suppliers` |
| `purchase_order_id` | uuid |  | Links to `purchase_orders` |
| `acquired_on` | date |  |  |
| `cost` | numeric(14,2) |  | Rule `(cost >= (0))` |
| `warranty_until` | date |  |  |
| `licence_expires_on` | date |  |  |
| `licence_seats` | integer |  | Rule `licence_seats > 0` |
| `licence_key_encrypted` | text |  |  |
| `equipment_id` | uuid |  | Links to `equipment` |
| `note` | text |  |  |
| `disposal_approval_id` | uuid |  | Links to `approval_requests` |
| `disposed_on` | date |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(lower(serial_number)) WHERE (status <> 'disposed')`
- `(((status = 'disposed') = (disposed_on IS NOT NULL)) AND ((status <> 'disposed') OR (disposal_approval_id IS NOT NULL)))`

### asset_custody

Who holds an asset. Access: **personal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `asset_id` | uuid | Yes | Links to `assets` |
| `user_id` | uuid | Yes | Links to `users` |
| `given_by` | uuid | Yes | Links to `users` |
| `given_at` | timestamp | Yes | Default `now()` |
| `condition_out` | text | Yes |  |
| `acknowledged_at` | timestamp |  |  |
| `returned_at` | timestamp |  |  |
| `returned_to` | uuid |  | Links to `users` |
| `condition_in` | text |  |  |
| `note` | text |  |  |

Rules across columns:

- Unique: `(asset_id) WHERE (returned_at IS NULL)`
- `((returned_at IS NULL) = (condition_in IS NULL))`

### asset_events

What happened to an asset. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `asset_id` | uuid | Yes | Links to `assets` |
| `kind` | text | Yes |  |
| `detail` | jsonb | Yes | Default `'{}'::jsonb` |
| `cost` | numeric(14,2) |  |  |
| `actor_id` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### stocktakes

Counts of assets or library copies. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `area` | text | Yes | Rule `area is one of 'library', 'assets'` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `started_by` | uuid | Yes | Links to `users` |
| `started_at` | timestamp | Yes | Default `now()` |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |
| `summary` | jsonb |  |  |

Rules across columns:

- Unique: `(area, campus_id) WHERE (closed_at IS NULL)`

### stocktake_scans

What was found in a count. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `stocktake_id` | uuid | Yes | Identifier. Links to `stocktakes` |
| `subject_id` | uuid | Yes | Identifier |
| `condition` | text |  |  |
| `note` | text |  |  |
| `scanned_by` | uuid | Yes | Links to `users` |
| `scanned_at` | timestamp | Yes | Default `now()` |

### equipment_bookings

Equipment booked and lent. Access: **personal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `equipment_id` | uuid | Yes | Links to `equipment` |
| `quantity` | integer | Yes | Default `1`. Rule `quantity > 0` |
| `user_id` | uuid | Yes | Links to `users` |
| `purpose` | text | Yes |  |
| `starts_at` | timestamp | Yes |  |
| `ends_at` | timestamp | Yes |  |
| `status` | text | Yes | Default `'requested'`. Rule `status is one of 'requested', 'confirmed', 'collected', 'returned', 'declined', 'cancelled'` |
| `decided_by` | uuid |  | Links to `users` |
| `note` | text |  |  |
| `collected_at` | timestamp |  |  |
| `issued_by` | uuid |  | Links to `users` |
| `returned_at` | timestamp |  |  |
| `returned_to` | uuid |  | Links to `users` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> ALL (ARRAY['collected', 'returned'])) OR (collected_at IS NOT NULL))`
- `((status = 'returned') = (returned_at IS NOT NULL))`
- `ends_at > starts_at`

### equipment_booking_assets

Items handed out for a booking. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `booking_id` | uuid | Yes | Identifier. Links to `equipment_bookings` |
| `asset_id` | uuid | Yes | Identifier. Links to `assets` |
| `condition_out` | text | Yes |  |
| `condition_in` | text |  |  |

### maintenance_requests

Faults reported. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `request_number` | text | Yes | Unique |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `room_id` | uuid |  | Links to `rooms` |
| `place` | text |  |  |
| `asset_id` | uuid |  | Links to `assets` |
| `kind` | text | Yes | Rule `kind is one of 'building', 'electrical', 'plumbing', 'furniture', 'it', 'equipment', 'cleaning', 'security', 'other'` |
| `title` | text | Yes |  |
| `description` | text | Yes |  |
| `priority` | text | Yes | Default `'normal'`. Rule `priority is one of 'low', 'normal', 'high', 'urgent'` |
| `file_id` | uuid |  | Links to `files` |
| `due_on` | date |  |  |
| `status` | text | Yes | Default `'reported'`. Rule `status is one of 'reported', 'accepted', 'done', 'declined', 'cancelled'` |
| `decision_note` | text |  |  |
| `reported_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `closed_at` | timestamp |  |  |

Rules across columns:

- `((status <> 'declined') OR (decision_note IS NOT NULL))`

### maintenance_schedules

Planned maintenance. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `title` | text | Yes |  |
| `instructions` | text |  |  |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `room_id` | uuid |  | Links to `rooms` |
| `asset_id` | uuid |  | Links to `assets` |
| `every` | integer | Yes | Rule `every > 0` |
| `unit` | text | Yes | Rule `unit is one of 'day', 'week', 'month'` |
| `next_due_on` | date | Yes |  |
| `lead_days` | integer | Yes | Default `7`. Rule `lead_days >= 0` |
| `assigned_to` | uuid |  | Links to `users` |
| `supplier_id` | uuid |  | Links to `suppliers` |
| `is_active` | boolean | Yes | Default `true` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `(num_nonnulls(assigned_to, supplier_id) <= 1)`

### work_orders

Maintenance jobs. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `order_number` | text | Yes | Unique |
| `request_id` | uuid |  | Links to `maintenance_requests` |
| `schedule_id` | uuid |  | Links to `maintenance_schedules` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `room_id` | uuid |  | Links to `rooms` |
| `asset_id` | uuid |  | Links to `assets` |
| `title` | text | Yes |  |
| `instructions` | text |  |  |
| `assigned_to` | uuid |  | Links to `users` |
| `supplier_id` | uuid |  | Links to `suppliers` |
| `purchase_order_id` | uuid |  | Links to `purchase_orders` |
| `due_on` | date |  |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'in_progress', 'completed', 'verified', 'cancelled'` |
| `started_at` | timestamp |  |  |
| `completed_at` | timestamp |  |  |
| `completed_by` | uuid |  | Links to `users` |
| `completion_note` | text |  |  |
| `verified_by` | uuid |  | Links to `users` |
| `verified_at` | timestamp |  |  |
| `close_note` | text |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(schedule_id, due_on) WHERE (schedule_id IS NOT NULL)`
- `((status <> ALL (ARRAY['completed', 'verified'])) OR ((completed_at IS NOT NULL) AND (completion_note IS NOT NULL)))`
- `(num_nonnulls(assigned_to, supplier_id) <= 1)`
- `verified_by <> completed_by`

### work_order_costs

Costs of a job. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `work_order_id` | uuid | Yes | Links to `work_orders` |
| `kind` | text | Yes | Rule `kind is one of 'labour', 'materials', 'supplier', 'other'` |
| `description` | text | Yes |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `payable_id` | uuid |  | Unique. Links to `payables` |
| `recorded_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### work_order_evidence

Photos and papers of a job. Access: **internal**. Retention: Assets and maintenance.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `work_order_id` | uuid | Yes | Links to `work_orders` |
| `file_id` | uuid | Yes | Links to `files` |
| `note` | text |  |  |
| `uploaded_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### incidents

Accidents, security events and injuries. Access: **confidential**. Retention: Safety incidents.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `incident_number` | text | Yes | Unique |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `place` | text |  |  |
| `occurred_at` | timestamp | Yes |  |
| `kind` | text | Yes | Rule `kind is one of 'injury', 'fire', 'theft', 'security', 'safety', 'damage', 'other'` |
| `severity` | text | Yes | Rule `severity is one of 'minor', 'serious', 'critical'` |
| `description` | text | Yes |  |
| `people_involved` | text |  |  |
| `immediate_action` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'investigating', 'closed'` |
| `investigator_id` | uuid |  | Links to `users` |
| `findings` | text |  |  |
| `corrective_action` | text |  |  |
| `maintenance_request_id` | uuid |  | Links to `maintenance_requests` |
| `reported_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |

Rules across columns:

- `((status <> 'closed') OR ((findings IS NOT NULL) AND (corrective_action IS NOT NULL)))`
- `((status = 'closed') = (closed_at IS NOT NULL))`

## Stores and purchasing

### stock_items

Things kept in the stores. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text (any case) | Yes | Unique. Rule `(btrim((name)) <> '')` |
| `category` | text | Yes | Rule `category is one of 'stationery', 'learning_material', 'consumable', 'spare_part', 'other'` |
| `unit` | text | Yes | Default `'each'` |
| `is_active` | boolean | Yes | Default `true` |
| `created_at` | timestamp | Yes | Default `now()` |

### stock_balances

How many are held at each campus. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `item_id` | uuid | Yes | Identifier. Links to `stock_items` |
| `campus_id` | uuid | Yes | Identifier. Links to `campuses` |
| `quantity` | numeric(12,2) | Yes | Default `0`. Rule `(quantity >= (0))` |
| `minimum_level` | numeric(12,2) |  | Rule `(minimum_level >= (0))` |
| `place` | text |  |  |

### stock_movements

Every movement in and out. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `item_id` | uuid | Yes | Links to `stock_items` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `kind` | text | Yes | Rule `kind is one of 'opening', 'purchase', 'gift', 'issue', 'return', 'transfer_out', 'transfer_in', 'count', 'purchase_reversed'` |
| `quantity` | numeric(12,2) | Yes | Rule `(quantity <> (0))` |
| `balance` | numeric(12,2) | Yes |  |
| `source_type` | text |  |  |
| `source_id` | uuid |  |  |
| `note` | text |  |  |
| `actor_id` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `(((quantity < (0)) = (kind = ANY (ARRAY['issue', 'transfer_out', 'purchase_reversed']))) OR (kind = 'count'))`

### stock_issues

Requests to the stores and what was given. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `issue_number` | text | Yes | Unique |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `purpose` | text | Yes |  |
| `status` | text | Yes | Default `'requested'`. Rule `status is one of 'requested', 'issued', 'declined', 'cancelled'` |
| `requested_by` | uuid | Yes | Links to `users` |
| `decided_by` | uuid |  | Links to `users` |
| `decided_at` | timestamp |  |  |
| `note` | text |  |  |
| `acknowledged_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> ALL (ARRAY['issued', 'declined'])) OR (decided_by <> requested_by))`

### stock_issue_lines

Items in a request. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `issue_id` | uuid | Yes | Identifier. Links to `stock_issues` |
| `item_id` | uuid | Yes | Identifier. Links to `stock_items` |
| `requested` | numeric(12,2) | Yes | Rule `(requested > (0))` |
| `issued` | numeric(12,2) |  |  |

Rules across columns:

- `((issued >= (0)) AND (issued <= requested))`

### stock_counts

Counts of the stores. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `reason` | text | Yes |  |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'agreed', 'approved', 'rejected'` |
| `counted_by` | uuid | Yes | Links to `users` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'approved') OR (approval_id IS NOT NULL))`

### stock_count_lines

What was expected and counted. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `count_id` | uuid | Yes | Identifier. Links to `stock_counts` |
| `item_id` | uuid | Yes | Identifier. Links to `stock_items` |
| `expected` | numeric(12,2) | Yes |  |
| `counted` | numeric(12,2) | Yes | Rule `(counted >= (0))` |
| `note` | text |  |  |

### requisitions

Requests to buy, and the approvals they need. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `requisition_number` | text | Yes | Unique |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `department_id` | uuid |  | Links to `departments` |
| `title` | text | Yes |  |
| `reason` | text | Yes |  |
| `needed_by` | date |  |  |
| `estimated_total` | numeric(14,2) | Yes | Rule `(estimated_total > (0))` |
| `steps` | text[] | Yes | Rule `(cardinality(steps) > 0)` |
| `steps_done` | integer | Yes | Default `0` |
| `status` | text | Yes | Default `'awaiting_approval'`. Rule `status is one of 'awaiting_approval', 'approved', 'rejected', 'cancelled', 'closed'` |
| `close_note` | text |  |  |
| `requested_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> ALL (ARRAY['approved', 'closed'])) OR (steps_done = cardinality(steps)))`

### requisition_lines

Items in a requisition. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `requisition_id` | uuid | Yes | Links to `requisitions` |
| `description` | text | Yes |  |
| `quantity` | numeric(12,2) | Yes | Rule `(quantity > (0))` |
| `unit` | text | Yes | Default `'each'` |
| `estimated_price` | numeric(14,2) | Yes | Rule `(estimated_price > (0))` |
| `account_id` | uuid |  | Links to `ledger_accounts` |
| `cost_centre_id` | uuid |  | Links to `cost_centres` |
| `stock_item_id` | uuid |  | Links to `stock_items` |
| `asset_category` | text |  |  |

Rules across columns:

- `((asset_category IS NULL) OR (quantity = trunc(quantity)))`
- `(num_nonnulls(stock_item_id, asset_category) <= 1)`

### quotations

Offers from suppliers. Access: **confidential**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `requisition_id` | uuid | Yes | Links to `requisitions` |
| `supplier_id` | uuid | Yes | Links to `suppliers` |
| `reference` | text |  |  |
| `quoted_on` | date | Yes |  |
| `valid_until` | date |  |  |
| `delivery_days` | integer |  | Rule `delivery_days >= 0` |
| `terms` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `recorded_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `withdrawn_at` | timestamp |  |  |
| `withdrawn_reason` | text |  |  |

Rules across columns:

- Unique: `(requisition_id, supplier_id) WHERE (withdrawn_at IS NULL)`

### quotation_lines

Prices in a quotation. Access: **confidential**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `quotation_id` | uuid | Yes | Identifier. Links to `quotations` |
| `requisition_line_id` | uuid | Yes | Identifier. Links to `requisition_lines` |
| `unit_price` | numeric(14,2) | Yes | Rule `(unit_price > (0))` |

### purchase_order_items

Items ordered. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `purchase_order_id` | uuid | Yes | Links to `purchase_orders` |
| `requisition_line_id` | uuid | Yes | Links to `requisition_lines` |
| `quotation_id` | uuid | Yes | Links to `quotations` |
| `quantity` | numeric(12,2) | Yes | Rule `(quantity > (0))` |
| `unit_price` | numeric(14,2) | Yes | Rule `(unit_price > (0))` |

Rules across columns:

- Unique together: `purchase_order_id`, `requisition_line_id`

### goods_receipts

Deliveries. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `receipt_number` | text | Yes | Unique |
| `purchase_order_id` | uuid | Yes | Links to `purchase_orders` |
| `campus_id` | uuid | Yes | Links to `campuses` |
| `received_on` | date | Yes |  |
| `delivery_note` | text |  |  |
| `note` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `received_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `reversed_at` | timestamp |  |  |
| `reversed_by` | uuid |  | Links to `users` |
| `reversed_reason` | text |  |  |

Rules across columns:

- `(num_nonnulls(reversed_at, reversed_by, reversed_reason) = ANY (ARRAY[0, 3]))`

### goods_receipt_lines

Items accepted or refused in a delivery. Access: **internal**. Retention: Purchasing and stores.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `receipt_id` | uuid | Yes | Identifier. Links to `goods_receipts` |
| `order_item_id` | uuid | Yes | Identifier. Links to `purchase_order_items` |
| `accepted` | numeric(12,2) | Yes | Rule `(accepted >= (0))` |
| `rejected` | numeric(12,2) | Yes | Default `0`. Rule `(rejected >= (0))` |
| `rejected_reason` | text |  |  |

Rules across columns:

- `((accepted + rejected) > (0))`
- `((rejected = (0)) OR (rejected_reason IS NOT NULL))`

## Website and enquiries

### web_content

Pages, news, events and programmes on the website. Access: **public**. Retention: Website content.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `type` | text | Yes | Rule `type is one of 'page', 'programme', 'news', 'event', 'story', 'leader', 'faq', 'policy', 'resource', 'announcement'` |
| `slug` | text | Yes | Rule `(slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')` |
| `programme_id` | uuid |  | Links to `programmes` |
| `sort_order` | integer | Yes | Default `0` |
| `live_version_id` | uuid |  |  |
| `scheduled_version_id` | uuid |  |  |
| `scheduled_for` | timestamp |  |  |
| `expires_at` | timestamp |  |  |
| `archived_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `type`, `slug`
- Unique: `(programme_id) WHERE (archived_at IS NULL)`
- `FOREIGN KEY (live_version_id, id) REFERENCES web_content_versions(id, content_id)`
- `FOREIGN KEY (scheduled_version_id, id) REFERENCES web_content_versions(id, content_id)`
- `((scheduled_for IS NULL) = (scheduled_version_id IS NULL))`
- `((type = 'programme') = (programme_id IS NOT NULL))`

### web_content_versions

Versions of a page. Only the live one is public. Access: **internal**. Retention: Website content.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `content_id` | uuid | Yes | Links to `web_content` |
| `version` | integer | Yes |  |
| `title` | text | Yes |  |
| `summary` | text |  |  |
| `body` | text | Yes | Default `''` |
| `search_text` | text | Yes | Default `''` |
| `cover_media_id` | uuid |  | Links to `media_assets` |
| `seo_title` | text |  |  |
| `seo_description` | text |  |  |
| `no_index` | boolean | Yes | Default `false` |
| `details` | jsonb | Yes | Default `'{}'::jsonb` |
| `released_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `content_id`, `version`
- Unique together: `id`, `content_id`

### web_redirects

Old addresses and where they lead now. Access: **public**. Retention: Website content.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `from_path` | text | Yes | Identifier. Rule `from_path ~ '^/'` |
| `to_path` | text | Yes |  |
| `permanent` | boolean | Yes | Default `true` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `from_path <> to_path`

### website_settings

Contact details, links and menu of the website. Access: **public**. Retention: Website content.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `singleton` | boolean | Yes | Identifier. Rule `singleton` |
| `whatsapp_number` | text |  |  |
| `admissions_email` | text |  |  |
| `social_links` | jsonb | Yes | Default `'{}'::jsonb` |
| `navigation` | jsonb | Yes | Default `'[]'::jsonb` |
| `prospectus_media_id` | uuid |  | Links to `media_assets` |
| `updated_at` | timestamp | Yes | Default `now()` |

### media_assets

Pictures, videos and files, with the consent of people shown. Access: **internal**. Retention: Website content.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes | Rule `kind is one of 'logo', 'photo', 'flyer', 'video', 'prospectus', 'form', 'document'` |
| `title` | text | Yes |  |
| `alt_text` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `video_url` | text |  |  |
| `shows_people` | boolean | Yes | Default `false` |
| `consent_note` | text |  | **Confidential** |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `removed_at` | timestamp |  |  |

Rules across columns:

- `((removed_at IS NOT NULL) OR ((file_id IS NULL) <> (video_url IS NULL)))`

### web_events

Visits and actions on the website, without a name. Access: **internal**. Retention: Website statistics (setting retention.web_events_months).

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `type` | text | Yes | Rule `type is one of 'page_view', 'programme_view', 'whatsapp_click', 'apply_click', 'enquiry_start', 'download', 'web_vital'` |
| `path` | text | Yes |  |
| `programme_id` | uuid |  | Links to `programmes` |
| `metric` | text |  |  |
| `value` | numeric |  |  |
| `utm_source` | text |  |  |
| `utm_medium` | text |  |  |
| `utm_campaign` | text |  |  |
| `referrer_host` | text |  |  |
| `device` | text |  | Rule `device is one of 'mobile', 'tablet', 'desktop'` |
| `visit_id` | uuid |  |  |
| `occurred_at` | timestamp | Yes | Default `now()` |

### campaigns

Marketing campaigns. Access: **internal**. Retention: Enquiries (setting retention.leads_months).

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `name` | text | Yes |  |
| `channel` | text | Yes |  |
| `starts_on` | date |  |  |
| `ends_on` | date |  |  |
| `budget` | numeric(14,2) |  | Rule `(budget >= (0))` |
| `notes` | text |  |  |
| `status` | text | Yes | Default `'active'`. Rule `status is one of 'active', 'ended'` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `ends_on >= starts_on`

### leads

Enquiries from people who may apply. Access: **personal**. Retention: Enquiries (setting retention.leads_months).

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `first_name` | text | Yes |  |
| `last_name` | text | Yes |  |
| `email` | text (any case) |  |  |
| `phone` | text |  | Rule `phone ~ '^\+[0-9]{8,15}$'` |
| `interests` | text |  |  |
| `programme_id` | uuid |  | Links to `programmes` |
| `campus_id` | uuid |  | Links to `campuses` |
| `intake_id` | uuid |  | Links to `intakes` |
| `source` | text | Yes | Rule `source is one of 'website', 'whatsapp', 'phone', 'social_media', 'school_visit', 'event', 'walk_in', 'referral', 'other'` |
| `source_detail` | text |  |  |
| `campaign_id` | uuid |  | Links to `campaigns` |
| `utm` | jsonb | Yes | Default `'{}'::jsonb` |
| `stage` | text | Yes | Default `'new'`. Rule `stage is one of 'new', 'contacted', 'counselling', 'application_started', 'submitted', 'documents_pending', 'offer_made', 'offer_accepted', 'registered', 'not_proceeding'` |
| `stage_changed_at` | timestamp | Yes | Default `now()` |
| `not_proceeding_reason` | text |  |  |
| `assigned_to` | uuid |  | Links to `users` |
| `follow_up_at` | timestamp |  |  |
| `follow_up_note` | text |  |  |
| `reminded_at` | timestamp |  |  |
| `first_contacted_at` | timestamp |  |  |
| `application_id` | uuid |  | Unique. Links to `applications` |
| `possible_duplicate_of` | uuid |  | Links to `leads` |
| `merged_into` | uuid |  | Links to `leads` |
| `erased_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((email IS NOT NULL) OR (phone IS NOT NULL) OR (merged_into IS NOT NULL) OR (erased_at IS NOT NULL))`
- `merged_into <> id`

### lead_activities

Calls, messages and notes about an enquiry. Access: **personal**. Retention: Enquiries (setting retention.leads_months).

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `lead_id` | uuid | Yes | Links to `leads` |
| `type` | text | Yes | Rule `type is one of 'enquiry', 'note', 'call', 'whatsapp', 'email', 'sms', 'meeting', 'stage', 'assignment', 'merge'` |
| `direction` | text |  | Rule `direction is one of 'in', 'out'` |
| `outcome` | text |  |  |
| `body` | text |  |  |
| `created_by` | uuid |  | Links to `users` |
| `occurred_at` | timestamp | Yes | Default `now()` |

## Messages and support

### notifications

Every message to a person and whether it arrived. Codes are wiped once sent. Access: **personal**. Retention: Messages.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `user_id` | uuid |  | Links to `users` |
| `channel` | text | Yes | Default `'email'`. Rule `channel is one of 'email', 'in_app', 'sms', 'whatsapp'` |
| `recipient` | text | Yes |  |
| `template` | text | Yes |  |
| `subject` | text | Yes |  |
| `body` | text | Yes |  |
| `status` | text | Yes | Default `'queued'`. Rule `status is one of 'queued', 'sent', 'failed', 'suppressed'` |
| `attempts` | integer | Yes | Default `0` |
| `last_error` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `sent_at` | timestamp |  |  |
| `category` | text | Yes | Links to `message_categories`. Default `'service'` |
| `broadcast_id` | uuid |  | Links to `broadcasts` |
| `next_attempt_at` | timestamp | Yes | Default `now()` |
| `provider_reference` | text |  |  |
| `read_at` | timestamp |  |  |

Rules across columns:

- Unique: `(broadcast_id, channel, recipient) WHERE (broadcast_id IS NOT NULL)`

### notification_preferences

Messages a person turned off. Access: **personal**. Retention: Messages.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `category` | text | Yes | Identifier. Links to `message_categories` |
| `email` | boolean | Yes |  |
| `updated_at` | timestamp | Yes | Default `now()` |

### message_categories

Kinds of message, and whether they need consent. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `code` | text | Yes | Identifier |
| `name` | text | Yes |  |
| `can_opt_out` | boolean | Yes |  |
| `needs_consent` | boolean | Yes | Default `false` |

### message_templates

Approved wording. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text | Yes | Unique. Rule `code ~ '^[a-z][a-z0-9_]{2,59}$'` |
| `name` | text | Yes |  |
| `category` | text | Yes | Links to `message_categories` |
| `subject` | text | Yes |  |
| `body` | text | Yes |  |
| `variables` | text[] | Yes | Default `'{}'` |
| `is_system` | boolean | Yes | Default `false` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'approved', 'retired'` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### broadcasts

Messages to groups of people. Access: **internal**. Retention: Messages.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `title` | text | Yes |  |
| `category` | text | Yes | Links to `message_categories` |
| `channel` | text | Yes | Default `'email'`. Rule `channel is one of 'email', 'in_app', 'sms', 'whatsapp'` |
| `subject` | text | Yes |  |
| `body` | text | Yes |  |
| `audience` | jsonb | Yes |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'pending', 'approved', 'sent', 'cancelled'` |
| `scheduled_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `approved_by` | uuid |  | Links to `users` |
| `sent_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### reminders_sent

Reminders already sent, so they are not repeated. Access: **internal**. Retention: Messages.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `kind` | text | Yes | Identifier |
| `entity_id` | uuid | Yes | Identifier |
| `occasion` | text | Yes | Identifier |
| `sent_at` | timestamp | Yes | Default `now()` |

### support_categories

Kinds of request, who handles them and how fast. Access: **internal**. Retention: Configuration.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `code` | text | Yes | Identifier |
| `name` | text | Yes |  |
| `permission` | text | Yes | Links to `permissions` |
| `confidential` | boolean | Yes | Default `false` |
| `due_days` | integer | Yes | Rule `due_days > 0` |
| `sort_order` | integer | Yes | Default `0` |

### support_tickets

Requests and complaints. Confidential ones are open to named staff only. Access: **confidential**. Retention: Support requests and complaints.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `category` | text | Yes | Links to `support_categories` |
| `subject` | text | Yes |  |
| `requester_id` | uuid |  | Links to `users` |
| `contact_name` | text |  |  |
| `contact_email` | text (any case) |  |  |
| `contact_phone` | text |  |  |
| `campus_id` | uuid |  | Links to `campuses` |
| `programme_id` | uuid |  | Links to `programmes` |
| `priority` | text | Yes | Default `'normal'`. Rule `priority is one of 'low', 'normal', 'high', 'urgent'` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'in_progress', 'waiting', 'resolved', 'closed'` |
| `owner_id` | uuid |  | Links to `users` |
| `due_at` | timestamp | Yes |  |
| `overdue_notified_at` | timestamp |  |  |
| `escalated_at` | timestamp |  |  |
| `escalated_by` | uuid |  | Links to `users` |
| `resolution` | text |  |  |
| `resolved_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'resolved') OR (btrim(resolution) <> ''))`
- `owner_id <> requester_id`

### ticket_messages

Messages and internal notes on a request. Access: **confidential**. Retention: Support requests and complaints.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `ticket_id` | uuid | Yes | Links to `support_tickets` |
| `author_id` | uuid |  | Links to `users` |
| `body` | text | Yes |  |
| `internal` | boolean | Yes | Default `false` |
| `file_id` | uuid |  | Links to `files` |
| `created_at` | timestamp | Yes | Default `now()` |

### ticket_access

Extra people let into a confidential request. Access: **confidential**. Retention: Support requests and complaints.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `ticket_id` | uuid | Yes | Identifier. Links to `support_tickets` |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `granted_by` | uuid | Yes | Links to `users` |
| `granted_at` | timestamp | Yes | Default `now()` |

## Careers and alumni

### employers

Employers and partners, with their contact. Access: **internal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `name` | text (any case) | Yes | Unique |
| `industry` | text |  |  |
| `website` | text |  |  |
| `address` | text |  |  |
| `contact_name` | text |  |  |
| `contact_email` | text (any case) |  |  |
| `contact_phone` | text |  |  |
| `status` | text | Yes | Default `'prospect'`. Rule `status is one of 'prospect', 'approved', 'suspended'` |
| `is_partner` | boolean | Yes | Default `false` |
| `agreement_file_id` | uuid |  | Links to `files` |
| `agreement_ends_on` | date |  |  |
| `notes` | text |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### opportunities

Jobs, internships and attachments. Access: **internal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `employer_id` | uuid | Yes | Links to `employers` |
| `kind` | text | Yes | Rule `kind is one of 'internship', 'industrial_attachment', 'job', 'graduate_programme', 'volunteering'` |
| `title` | text | Yes |  |
| `description` | text | Yes |  |
| `requirements` | text |  |  |
| `location` | text |  |  |
| `terms` | text |  |  |
| `positions` | integer |  | Rule `positions > 0` |
| `audience` | text | Yes | Default `'all'`. Rule `audience is one of 'students', 'alumni', 'all'` |
| `programme_ids` | uuid[] | Yes | Default `'{}'::uuid[]` |
| `apply_url` | text |  |  |
| `closes_on` | date | Yes |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'published', 'closed'` |
| `published_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

### opportunity_applications

Applications of students and graduates. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `opportunity_id` | uuid | Yes | Links to `opportunities` |
| `person_id` | uuid | Yes | Links to `persons` |
| `statement` | text | Yes |  |
| `cv_file_id` | uuid |  | Links to `files` |
| `status` | text | Yes | Default `'submitted'`. Rule `status is one of 'submitted', 'shortlisted', 'interview', 'offered', 'accepted', 'declined', 'rejected', 'withdrawn'` |
| `interview_at` | timestamp |  |  |
| `interview_place` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `opportunity_id`, `person_id`
- `((status <> 'interview') OR (interview_at IS NOT NULL))`

### opportunity_application_events

Steps of an application. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | bigint | Yes | Identifier. Numbered by the database |
| `application_id` | uuid | Yes | Links to `opportunity_applications` |
| `status` | text | Yes |  |
| `note` | text |  |  |
| `by_user` | uuid |  | Links to `users` |
| `at` | timestamp | Yes | Default `now()` |

### placements

A student's internship or attachment. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `employer_id` | uuid | Yes | Links to `employers` |
| `opportunity_id` | uuid |  | Links to `opportunities` |
| `requirement_id` | uuid |  | Links to `curriculum_requirements` |
| `role` | text | Yes |  |
| `learning_objectives` | text | Yes |  |
| `supervisor_name` | text | Yes |  |
| `supervisor_title` | text |  |  |
| `supervisor_email` | text (any case) |  |  |
| `supervisor_phone` | text |  |  |
| `college_supervisor_id` | uuid |  | Links to `users` |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |
| `hours_expected` | numeric(7,1) |  | Rule `(hours_expected > (0))` |
| `status` | text | Yes | Default `'planned'`. Rule `status is one of 'planned', 'active', 'completed', 'ended_early', 'cancelled'` |
| `letter_number` | text |  | Unique |
| `letter_issued_at` | timestamp |  |  |
| `closing_note` | text |  |  |
| `closed_by` | uuid |  | Links to `users` |
| `closed_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> ALL (ARRAY['ended_early', 'cancelled'])) OR (closing_note IS NOT NULL))`
- `ends_on >= starts_on`

### placement_logs

Days worked on a placement. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `placement_id` | uuid | Yes | Links to `placements` |
| `log_date` | date | Yes |  |
| `attendance` | text | Yes | Rule `attendance is one of 'present', 'absent', 'excused'` |
| `hours` | numeric(4,1) | Yes | Default `0`. Rule `((hours >= (0)) AND (hours <= (24)))` |
| `activities` | text |  |  |
| `learning` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `status` | text | Yes | Default `'submitted'`. Rule `status is one of 'submitted', 'returned', 'approved'` |
| `review_note` | text |  |  |
| `reviewed_by` | uuid |  | Links to `users` |
| `reviewed_at` | timestamp |  |  |
| `requirement_record_id` | uuid |  | Unique. Links to `requirement_records` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `placement_id`, `log_date`
- `((attendance <> 'present') OR (activities IS NOT NULL))`
- `((attendance = 'present') = (hours > (0)))`
- `((status = 'submitted') OR (reviewed_by IS NOT NULL))`

### placement_evaluations

Evaluations by the employer, the College and the student. Access: **confidential**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `placement_id` | uuid | Yes | Links to `placements` |
| `source` | text | Yes | Rule `source is one of 'employer', 'college', 'student'` |
| `ratings` | jsonb | Yes |  |
| `average` | numeric(3,2) | Yes | Rule `((average >= (1)) AND (average <= (5)))` |
| `comments` | text |  |  |
| `would_host_again` | boolean |  |  |
| `given_by` | text | Yes |  |
| `recorded_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `placement_id`, `source`

### placement_evaluation_links

Private links for employers, as hashes. Access: **confidential**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `placement_id` | uuid | Yes | Links to `placements` |
| `token_hash` | character(64) | Yes | Unique |
| `sent_to` | text (any case) |  |  |
| `expires_at` | timestamp | Yes |  |
| `used_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

### career_events

Career events and workshops. Access: **internal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes | Rule `kind is one of 'career_fair', 'cv_workshop', 'employer_talk', 'entrepreneurship', 'alumni_event', 'other'` |
| `title` | text | Yes |  |
| `description` | text | Yes |  |
| `starts_at` | timestamp | Yes |  |
| `ends_at` | timestamp | Yes |  |
| `place` | text |  |  |
| `meeting_link` | text |  |  |
| `campus_id` | uuid |  | Links to `campuses` |
| `employer_id` | uuid |  | Links to `employers` |
| `audience` | text | Yes | Default `'all'`. Rule `audience is one of 'students', 'alumni', 'all'` |
| `capacity` | integer |  | Rule `capacity > 0` |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'published', 'cancelled'` |
| `cancel_reason` | text |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((place IS NOT NULL) OR (meeting_link IS NOT NULL))`
- `ends_at > starts_at`

### career_event_bookings

Who booked and came. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `event_id` | uuid | Yes | Identifier. Links to `career_events` |
| `person_id` | uuid | Yes | Identifier. Links to `persons` |
| `booked_at` | timestamp | Yes | Default `now()` |
| `attended` | boolean |  |  |

### career_support_requests

Requests for help with a CV or career. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `person_id` | uuid | Yes | Links to `persons` |
| `kind` | text | Yes | Rule `kind is one of 'cv_review', 'career_advice', 'interview_practice', 'entrepreneurship'` |
| `details` | text | Yes |  |
| `file_id` | uuid |  | Links to `files` |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'answered', 'closed'` |
| `advisor_id` | uuid |  | Links to `users` |
| `response` | text |  |  |
| `answered_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'answered') OR (response IS NOT NULL))`

### alumni_profiles

What graduates choose to tell, and whether others see it. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `person_id` | uuid | Yes | Identifier. Links to `persons` |
| `headline` | text |  |  |
| `employer_name` | text |  |  |
| `job_title` | text |  |  |
| `industry` | text |  |  |
| `location` | text |  |  |
| `linkedin_url` | text |  |  |
| `bio` | text |  |  |
| `in_directory` | boolean | Yes | Default `false` |
| `is_mentor` | boolean | Yes | Default `false` |
| `mentor_topics` | text |  |  |
| `updated_at` | timestamp | Yes | Default `now()` |

### mentorships

Mentors and the people they guide. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `mentor_id` | uuid | Yes | Links to `persons` |
| `mentee_id` | uuid | Yes | Links to `persons` |
| `goal` | text | Yes |  |
| `status` | text | Yes | Default `'requested'`. Rule `status is one of 'requested', 'active', 'declined', 'ended'` |
| `reply` | text |  |  |
| `created_at` | timestamp | Yes | Default `now()` |
| `answered_at` | timestamp |  |  |
| `ended_at` | timestamp |  |  |

Rules across columns:

- Unique: `(mentor_id, mentee_id) WHERE (status = ANY (ARRAY['requested', 'active']))`
- `mentor_id <> mentee_id`

### alumni_gifts

Gifts from alumni and friends. Access: **confidential**. Retention: Financial records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `gift_number` | text | Yes | Unique |
| `person_id` | uuid |  | Links to `persons` |
| `donor_name` | text | Yes |  |
| `purpose` | text | Yes |  |
| `amount` | numeric(14,2) | Yes | Rule `(amount > (0))` |
| `method` | text | Yes | Rule `method is one of 'cash', 'bank_transfer', 'card', 'mobile_money', 'cheque'` |
| `reference` | text | Yes |  |
| `bank_account_id` | uuid |  | Links to `bank_accounts` |
| `received_on` | date | Yes |  |
| `is_anonymous` | boolean | Yes | Default `false` |
| `status` | text | Yes | Default `'pending'`. Rule `status is one of 'pending', 'verified', 'rejected'` |
| `recorded_by` | uuid | Yes | Links to `users` |
| `recorded_at` | timestamp | Yes | Default `now()` |
| `verified_by` | uuid |  | Links to `users` |
| `verified_at` | timestamp |  |  |

Rules across columns:

- `((status = 'pending') OR (verified_by IS NOT NULL))`
- `((verified_by IS NULL) OR (verified_by <> recorded_by))`

### outcome_surveys

Surveys of graduates. Access: **internal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `title` | text | Yes |  |
| `finished_from` | date | Yes |  |
| `finished_to` | date | Yes |  |
| `opens_on` | date | Yes |  |
| `closes_on` | date | Yes |  |
| `questions` | jsonb | Yes | Default `'[]'::jsonb` |
| `invited_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((finished_to >= finished_from) AND (closes_on >= opens_on))`

### graduate_outcomes

What graduates do now. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `survey_id` | uuid | Yes | Links to `outcome_surveys` |
| `enrolment_id` | uuid | Yes | Links to `enrolments` |
| `outcome` | text | Yes | Rule `outcome is one of 'employed', 'self_employed', 'further_study', 'employed_and_studying', 'looking_for_work', 'not_looking'` |
| `employer_name` | text |  |  |
| `job_title` | text |  |  |
| `related_to_study` | boolean |  |  |
| `months_to_first_job` | integer |  | Rule `((months_to_first_job >= 0) AND (months_to_first_job <= 600))` |
| `answers` | jsonb | Yes | Default `'{}'::jsonb` |
| `recorded_by` | uuid |  | Links to `users` |
| `recorded_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `survey_id`, `enrolment_id`

### verification_requests

Requests by others to confirm a qualification, and the graduate's consent. Access: **personal**. Retention: Careers and alumni records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `access_hash` | character(64) | Yes | **Confidential** |
| `organisation` | text | Yes |  |
| `contact_name` | text | Yes |  |
| `contact_email` | text (any case) | Yes |  |
| `purpose` | text | Yes |  |
| `graduate_name` | text | Yes |  |
| `document_serial` | text |  |  |
| `programme_text` | text |  |  |
| `finished_year` | integer |  |  |
| `enrolment_id` | uuid |  | Links to `enrolments` |
| `document_id` | uuid |  | Links to `academic_documents` |
| `consent` | text | Yes | Default `'not_asked'`. Rule `consent is one of 'not_asked', 'asked', 'granted', 'refused'` |
| `consent_at` | timestamp |  |  |
| `asked_at` | timestamp |  |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'confirmed', 'not_confirmed'` |
| `released` | jsonb |  |  |
| `staff_note` | text |  |  |
| `decided_by` | uuid |  | Links to `users` |
| `decided_at` | timestamp |  |  |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'confirmed') OR ((enrolment_id IS NOT NULL) AND (consent = 'granted') AND (released IS NOT NULL)))`
- `((status = 'open') OR (decided_by IS NOT NULL))`

## Quality and regulation

### policies

College policies and whom they are for. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes | Unique |
| `title` | text | Yes |  |
| `category` | text | Yes |  |
| `owner_id` | uuid | Yes | Links to `users` |
| `access` | text | Yes | Default `'staff'`. Rule `access is one of 'everyone', 'staff', 'restricted'` |
| `role_codes` | text[] | Yes | Default `'{}'` |
| `needs_acknowledgement` | boolean | Yes | Default `false` |
| `review_months` | integer |  | Rule `((review_months >= 1) AND (review_months <= 120))` |
| `retired_at` | timestamp |  |  |
| `retired_by` | uuid |  | Links to `users` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((access <> 'restricted') OR (cardinality(role_codes) > 0))`

### policy_versions

Versions of a policy. Fixed once approved. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `policy_id` | uuid | Yes | Links to `policies` |
| `version` | integer | Yes |  |
| `body` | text |  |  |
| `file_id` | uuid |  | Links to `files` |
| `change_summary` | text | Yes |  |
| `effective_from` | date | Yes |  |
| `review_on` | date |  |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'approved'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `approved_at` | timestamp |  |  |
| `reminded_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `policy_id`, `version`
- Unique: `(policy_id) WHERE (status <> 'approved')`
- `((body IS NOT NULL) OR (file_id IS NOT NULL))`
- `((status <> 'approved') OR (approval_id IS NOT NULL))`

### policy_acknowledgements

Who confirmed that they read a policy. Access: **personal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `version_id` | uuid | Yes | Identifier. Links to `policy_versions` |
| `user_id` | uuid | Yes | Identifier. Links to `users` |
| `acknowledged_at` | timestamp | Yes | Default `now()` |

### evidence_items

Licences, accreditation papers and other evidence. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `category` | text | Yes | Rule `category is one of 'programme_approval', 'accreditation', 'staff_qualification', 'curriculum', 'moderation', 'student_outcomes', 'graduation', 'facilities', 'finance', 'other'` |
| `title` | text | Yes |  |
| `description` | text |  |  |
| `file_id` | uuid | Yes | Links to `files` |
| `programme_id` | uuid |  | Links to `programmes` |
| `campus_id` | uuid |  | Links to `campuses` |
| `issued_by` | text |  |  |
| `reference_number` | text |  |  |
| `issued_on` | date |  |  |
| `expires_on` | date |  |  |
| `is_confidential` | boolean | Yes | Default `false` |
| `replaces_id` | uuid |  | Unique. Links to `evidence_items` |
| `archived_at` | timestamp |  |  |
| `reminded_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((expires_on IS NULL) OR (issued_on IS NULL) OR (expires_on >= issued_on))`

### quality_reviews

Reviews of programmes, courses and services. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `kind` | text | Yes | Rule `kind is one of 'programme_review', 'course_evaluation', 'teaching_review', 'moderation_review', 'internal_audit', 'external_audit', 'service_review'` |
| `title` | text | Yes |  |
| `scope` | text | Yes |  |
| `programme_id` | uuid |  | Links to `programmes` |
| `course_id` | uuid |  | Links to `courses` |
| `campus_id` | uuid |  | Links to `campuses` |
| `lead_id` | uuid | Yes | Links to `users` |
| `starts_on` | date | Yes |  |
| `ends_on` | date | Yes |  |
| `status` | text | Yes | Default `'planned'`. Rule `status is one of 'planned', 'in_progress', 'completed', 'cancelled'` |
| `summary` | text |  |  |
| `indicators` | jsonb |  |  |
| `completed_at` | timestamp |  |  |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'completed') OR (summary IS NOT NULL))`
- `ends_on >= starts_on`

### quality_actions

Improvements to make, with owner and date. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `reference` | text | Yes | Unique |
| `review_id` | uuid |  | Links to `quality_reviews` |
| `finding` | text | Yes |  |
| `action` | text | Yes |  |
| `risk` | text | Yes | Rule `risk is one of 'low', 'medium', 'high', 'critical'` |
| `owner_id` | uuid | Yes | Links to `users` |
| `programme_id` | uuid |  | Links to `programmes` |
| `campus_id` | uuid |  | Links to `campuses` |
| `due_on` | date | Yes |  |
| `status` | text | Yes | Default `'open'`. Rule `status is one of 'open', 'awaiting_closure', 'closed'` |
| `closed_at` | timestamp |  |  |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `reminded_at` | timestamp |  |  |
| `overdue_notified_at` | timestamp |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'closed') OR ((approval_id IS NOT NULL) AND (closed_at IS NOT NULL)))`

### quality_action_updates

Progress on an improvement. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `action_id` | uuid | Yes | Links to `quality_actions` |
| `note` | text | Yes |  |
| `file_id` | uuid |  | Links to `files` |
| `by_user` | uuid | Yes | Links to `users` |
| `at` | timestamp | Yes | Default `now()` |

### report_templates

Layouts of regulators' reports. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `code` | text (any case) | Yes |  |
| `version` | integer | Yes |  |
| `name` | text | Yes |  |
| `agency` | text | Yes |  |
| `requirement_source` | text | Yes |  |
| `sections` | jsonb | Yes |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'approved', 'retired'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid |  | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique together: `code`, `version`
- `((status <> ALL (ARRAY['approved', 'retired'])) OR (approval_id IS NOT NULL))`

### regulatory_reports

Reports prepared for regulators. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `template_id` | uuid | Yes | Links to `report_templates` |
| `title` | text | Yes |  |
| `period_from` | date | Yes |  |
| `period_to` | date | Yes |  |
| `due_on` | date |  |  |
| `answers` | jsonb | Yes | Default `'{}'::jsonb` |
| `content` | jsonb |  |  |
| `status` | text | Yes | Default `'draft'`. Rule `status is one of 'draft', 'submitted', 'approved', 'sent'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `sent_on` | date |  |  |
| `sent_by` | uuid |  | Links to `users` |
| `sent_how` | text |  |  |
| `agency_reference` | text |  |  |
| `agency_response` | text |  |  |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |
| `updated_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'sent') OR ((sent_on IS NOT NULL) AND (sent_by IS NOT NULL) AND (sent_how IS NOT NULL)))`
- `((status <> ALL (ARRAY['approved', 'sent'])) OR (approval_id IS NOT NULL))`
- `((status = 'draft') OR (content IS NOT NULL))`
- `period_to >= period_from`

### report_evidence

Evidence attached to a report. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `report_id` | uuid | Yes | Identifier. Links to `regulatory_reports` |
| `evidence_id` | uuid | Yes | Identifier. Links to `evidence_items` |

### retention_rules

How long each type of record is kept, once approved. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `record_type` | text | Yes |  |
| `keep_months` | integer | Yes | Rule `((keep_months >= 1) AND (keep_months <= 1200))` |
| `counted_from` | text | Yes |  |
| `basis` | text | Yes |  |
| `disposal_method` | text | Yes |  |
| `setting_key` | text |  | Rule `setting_key is one of 'retention.leads_months', 'retention.web_events_months'` |
| `status` | text | Yes | Default `'proposed'`. Rule `status is one of 'proposed', 'approved', 'rejected', 'replaced'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- Unique: `(lower(record_type)) WHERE (status = 'approved')`
- `((status <> ALL (ARRAY['approved', 'replaced'])) OR (approval_id IS NOT NULL))`

### disposals

Records destroyed under a rule, with witness and method. Access: **internal**. Retention: Quality and accreditation records.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | uuid | Yes | Identifier |
| `rule_id` | uuid | Yes | Links to `retention_rules` |
| `description` | text | Yes |  |
| `records_from` | date |  |  |
| `records_to` | date | Yes |  |
| `quantity` | integer | Yes | Rule `quantity > 0` |
| `status` | text | Yes | Default `'proposed'`. Rule `status is one of 'proposed', 'approved', 'rejected', 'done'` |
| `approval_id` | uuid |  | Links to `approval_requests` |
| `done_on` | date |  |  |
| `method` | text |  |  |
| `witnessed_by` | text |  |  |
| `done_by` | uuid |  | Links to `users` |
| `created_by` | uuid | Yes | Links to `users` |
| `created_at` | timestamp | Yes | Default `now()` |

Rules across columns:

- `((status <> 'done') OR ((done_on IS NOT NULL) AND (method IS NOT NULL) AND (done_by IS NOT NULL)))`
- `((status <> ALL (ARRAY['approved', 'done'])) OR (approval_id IS NOT NULL))`
