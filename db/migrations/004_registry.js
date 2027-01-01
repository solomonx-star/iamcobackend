// Permanent student record, enrolments, course registration, ID cards and legacy import.
export const up = (knex) =>
  knex.raw(`
CREATE TABLE import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name text NOT NULL,
  status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed','committed','rolled_back')),
  total_rows int NOT NULL,
  error_rows int NOT NULL,
  warning_rows int NOT NULL,
  imported_rows int NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_by uuid REFERENCES users(id),
  committed_at timestamptz,
  rolled_back_by uuid REFERENCES users(id),
  rolled_back_at timestamptz
);

-- One per person, for life. Programmes come and go as enrolments.
CREATE TABLE students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL UNIQUE REFERENCES persons(id),
  student_number text NOT NULL UNIQUE,
  import_batch_id uuid REFERENCES import_batches(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER no_delete BEFORE DELETE ON students FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE enrolments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id),
  application_id uuid UNIQUE REFERENCES applications(id),
  programme_id uuid NOT NULL REFERENCES programmes(id),
  intake_id uuid NOT NULL REFERENCES intakes(id),
  cohort_id uuid REFERENCES cohorts(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  curriculum_version_id uuid NOT NULL,
  delivery_mode text NOT NULL,
  admission_route text NOT NULL DEFAULT 'new',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('admitted','active','deferred','suspended','withdrawn','completed','graduated','alumni')),
  started_on date NOT NULL,
  ended_on date,
  import_batch_id uuid REFERENCES import_batches(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (curriculum_version_id, programme_id) REFERENCES curriculum_versions(id, programme_id),
  CHECK (ended_on IS NULL OR ended_on >= started_on)
);
CREATE UNIQUE INDEX one_live_enrolment ON enrolments (student_id, programme_id) WHERE status IN ('admitted','active','deferred','suspended');
CREATE INDEX ON enrolments (intake_id, status);
CREATE INDEX ON enrolments (campus_id, status);
CREATE INDEX ON enrolments (cohort_id);
CREATE TRIGGER touch BEFORE UPDATE ON enrolments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON enrolments FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE enrolment_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  change text NOT NULL,
  before jsonb,
  after jsonb NOT NULL,
  reason text,
  approval_id uuid REFERENCES approval_requests(id),
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON enrolment_history (enrolment_id);
CREATE TRIGGER no_update BEFORE UPDATE ON enrolment_history FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON enrolment_history FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE course_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  offering_id uuid NOT NULL REFERENCES course_offerings(id),
  course_id uuid NOT NULL REFERENCES courses(id),
  term_id uuid NOT NULL REFERENCES academic_terms(id),
  credits numeric(5,1) NOT NULL,
  status text NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','dropped','completed','failed')),
  override_reason text,
  registered_by uuid NOT NULL REFERENCES users(id),
  registered_at timestamptz NOT NULL DEFAULT now(),
  dropped_by uuid REFERENCES users(id),
  dropped_at timestamptz
);
CREATE UNIQUE INDEX one_registration_per_course ON course_registrations (enrolment_id, course_id, term_id) WHERE status <> 'dropped';
CREATE INDEX ON course_registrations (offering_id) WHERE status <> 'dropped';
CREATE TRIGGER no_delete BEFORE DELETE ON course_registrations FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE student_id_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  verification_token text NOT NULL UNIQUE,
  valid_until date NOT NULL,
  issued_by uuid NOT NULL REFERENCES users(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoke_reason text
);
CREATE UNIQUE INDEX one_live_card ON student_id_cards (enrolment_id) WHERE revoked_at IS NULL;

CREATE TABLE import_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES import_batches(id),
  row_number int NOT NULL,
  raw jsonb NOT NULL,
  errors jsonb NOT NULL DEFAULT '[]',
  warnings jsonb NOT NULL DEFAULT '[]',
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','imported','skipped','rolled_back')),
  person_id uuid,
  student_id uuid,
  enrolment_id uuid,
  UNIQUE (batch_id, row_number)
);
`);

export const down = (knex) =>
  knex.raw(`
DROP TABLE import_rows, student_id_cards, course_registrations, enrolment_history, enrolments, students, import_batches;
`);
