// Grading policies and the official gradebook. Extends `results`, which stays the one place a final mark lives.
const PERMISSIONS = {
  'grading_policy.manage': 'Draft grade scales, pass marks, resit and progression rules',
  'approve.grading_policy': 'Approve grading policies',
  'assessments.manage': 'Create gradebooks, assessment plans and resits, and choose markers',
  'results.moderate': 'Moderate submitted marks or return them to the marker',
  'results.approve': 'Approve moderated marks for release',
  'results.withhold': "Withhold or restore one student's result",
};
const GRANTS = {
  principal: ['approve.grading_policy', 'results.approve', 'results.withhold'],
  registrar: ['grading_policy.manage'],
  hod: ['assessments.manage', 'results.moderate'],
  examinations_officer: ['grading_policy.manage', 'assessments.manage', 'results.moderate', 'results.approve', 'results.withhold'],
};
const SETTINGS = [
  ['results.separate_approver', true, 'The person approving marks must differ from the person who moderated them.'],
];

export const up = async (knex) => {
  if (await knex('results').first('id')) {
    throw new Error('Marks already exist in `results`. They need an assessment plan before this migration can run; remove test data or move them by hand.');
  }
  await knex.raw(`
-- One policy for the College (programme_id is null) and, where needed, one per programme.
-- An active policy never changes: results point at the policy they were graded under.
CREATE TABLE grading_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  programme_id uuid REFERENCES programmes(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','active','retired')),
  bands jsonb NOT NULL CHECK (jsonb_typeof(bands) = 'array'),
  pass_mark numeric(5,2) NOT NULL CHECK (pass_mark BETWEEN 0 AND 100),
  decimals int NOT NULL DEFAULT 2 CHECK (decimals BETWEEN 0 AND 2),
  rounding text NOT NULL DEFAULT 'half_up' CHECK (rounding IN ('half_up','down')),
  rules jsonb NOT NULL,
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_active_policy ON grading_policies (coalesce(programme_id, '00000000-0000-0000-0000-000000000000')) WHERE status = 'active';
CREATE FUNCTION policy_is_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'draft' AND (NEW.programme_id, NEW.bands, NEW.pass_mark, NEW.decimals, NEW.rounding, NEW.rules)
     IS DISTINCT FROM (OLD.programme_id, OLD.bands, OLD.pass_mark, OLD.decimals, OLD.rounding, OLD.rules) THEN
    RAISE EXCEPTION 'Only a draft grading policy can be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fixed BEFORE UPDATE ON grading_policies FOR EACH ROW EXECUTE FUNCTION policy_is_fixed();
CREATE TRIGGER no_delete BEFORE DELETE ON grading_policies FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE gradebooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL,
  class_id uuid NOT NULL,
  term_id uuid REFERENCES academic_terms(id),
  kind text NOT NULL DEFAULT 'main' CHECK (kind IN ('main','resit')),
  parent_id uuid REFERENCES gradebooks(id),
  policy_id uuid NOT NULL REFERENCES grading_policies(id),
  marker_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','submitted','moderated','approved','released')),
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  moderated_by uuid REFERENCES users(id),
  moderated_at timestamptz,
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  released_by uuid REFERENCES users(id),
  released_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (subject_id, class_id) REFERENCES subjects(id, class_id),
  CHECK ((kind = 'resit') = (parent_id IS NOT NULL)),
  CONSTRAINT moderation_needs_second_person CHECK (moderated_by <> submitted_by),
  CONSTRAINT mark_approval_needs_second_person CHECK (approved_by <> submitted_by),
  CHECK (status = 'open' OR submitted_by IS NOT NULL),
  CHECK (status IN ('open','submitted') OR moderated_by IS NOT NULL),
  CHECK (status NOT IN ('approved','released') OR approved_by IS NOT NULL),
  CHECK ((status = 'released') = (released_by IS NOT NULL))
);
CREATE UNIQUE INDEX one_main_gradebook ON gradebooks (subject_id, coalesce(term_id, '00000000-0000-0000-0000-000000000000')) WHERE kind = 'main';
CREATE UNIQUE INDEX one_unfinished_resit ON gradebooks (parent_id) WHERE kind = 'resit' AND status <> 'released';
CREATE INDEX ON gradebooks (marker_id);
CREATE INDEX ON gradebooks (class_id);
CREATE TRIGGER no_delete BEFORE DELETE ON gradebooks FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE gradebook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  gradebook_id uuid NOT NULL REFERENCES gradebooks(id),
  from_status text,
  to_status text NOT NULL,
  note text,
  statistics jsonb,
  by_user uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON gradebook_events (gradebook_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON gradebook_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Only resits list their candidates. A main gradebook follows the subject_learners view.
CREATE TABLE gradebook_candidates (
  gradebook_id uuid NOT NULL REFERENCES gradebooks(id),
  student_id uuid NOT NULL REFERENCES students(id),
  attempt int NOT NULL CHECK (attempt > 1),
  capped boolean NOT NULL DEFAULT true,
  PRIMARY KEY (gradebook_id, student_id)
);

CREATE TABLE gradebook_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gradebook_id uuid NOT NULL REFERENCES gradebooks(id),
  position int NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> ''),
  kind text NOT NULL CHECK (kind IN ('quiz','assignment','practical','project','midterm','final_exam','presentation','attendance','other')),
  weight numeric(5,2) NOT NULL CHECK (weight > 0 AND weight <= 100),
  max_marks numeric(6,2) NOT NULL CHECK (max_marks > 0),
  min_percent numeric(5,2) CHECK (min_percent BETWEEN 0 AND 100),
  best_of int CHECK (best_of > 0),
  UNIQUE (id, gradebook_id)
);
CREATE INDEX ON gradebook_components (gradebook_id);
CREATE TABLE component_sources (
  component_id uuid NOT NULL REFERENCES gradebook_components(id) ON DELETE CASCADE,
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  PRIMARY KEY (component_id, source_type, source_id)
);

CREATE TABLE component_marks (
  component_id uuid NOT NULL,
  gradebook_id uuid NOT NULL,
  student_id uuid NOT NULL REFERENCES students(id),
  state text NOT NULL DEFAULT 'marked' CHECK (state IN ('marked','absent','excused')),
  score numeric(6,2) CHECK (score >= 0),
  note text,
  from_source boolean NOT NULL DEFAULT false,
  entered_by uuid NOT NULL REFERENCES users(id),
  change_approval_id uuid REFERENCES approval_requests(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (component_id, student_id),
  FOREIGN KEY (component_id, gradebook_id) REFERENCES gradebook_components(id, gradebook_id),
  CHECK ((state = 'marked') = (score IS NOT NULL)),
  CHECK (state <> 'excused' OR btrim(note) <> '')
);
CREATE INDEX ON component_marks (gradebook_id, student_id);

-- The plan and the marks are fixed from submission. After that a mark moves only with a new approval.
CREATE FUNCTION gradebook_is_locked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gid uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.gradebook_id ELSE NEW.gradebook_id END;
BEGIN
  IF (SELECT status FROM gradebooks WHERE id = gid) <> 'open' THEN
    IF TG_TABLE_NAME = 'component_marks' AND TG_OP <> 'DELETE' THEN
      IF NEW.change_approval_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.change_approval_id IS DISTINCT FROM OLD.change_approval_id) THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION 'Submitted marks can only change through an approval' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER locked BEFORE INSERT OR UPDATE OR DELETE ON component_marks FOR EACH ROW EXECUTE FUNCTION gradebook_is_locked();
CREATE TRIGGER locked BEFORE INSERT OR UPDATE OR DELETE ON gradebook_components FOR EACH ROW EXECUTE FUNCTION gradebook_is_locked();

DROP INDEX one_result;
ALTER TABLE results
  ADD COLUMN gradebook_id uuid NOT NULL REFERENCES gradebooks(id),
  ADD COLUMN enrolment_id uuid REFERENCES enrolments(id),
  ADD COLUMN percent numeric(5,2) NOT NULL CHECK (percent BETWEEN 0 AND 100),
  ADD COLUMN grade_point numeric(4,2),
  ADD COLUMN passed boolean NOT NULL,
  ADD COLUMN complete boolean NOT NULL,
  ADD COLUMN attempt int NOT NULL DEFAULT 1,
  ADD COLUMN withheld_at timestamptz,
  ADD COLUMN withheld_by uuid REFERENCES users(id),
  ADD COLUMN withheld_reason text,
  ADD CONSTRAINT published_result_is_complete CHECK (published_at IS NULL OR complete),
  ADD CONSTRAINT withheld_has_reason CHECK ((withheld_at IS NULL) = (withheld_by IS NULL) AND (withheld_at IS NULL OR btrim(withheld_reason) <> ''));
CREATE UNIQUE INDEX one_result ON results (gradebook_id, student_id);
CREATE INDEX ON results (student_id) WHERE published_at IS NOT NULL;
CREATE INDEX ON results (enrolment_id);
CREATE OR REPLACE FUNCTION published_result_is_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL AND (NEW.published_at IS NULL OR
     (NEW.marks_obtained, NEW.grade, NEW.percent, NEW.grade_point, NEW.passed) IS DISTINCT FROM (OLD.marks_obtained, OLD.grade, OLD.percent, OLD.grade_point, OLD.passed))
     AND NEW.change_approval_id IS NOT DISTINCT FROM OLD.change_approval_id THEN
    RAISE EXCEPTION 'A published result can only change through an approval' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER touch BEFORE UPDATE ON grading_policies FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON gradebooks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON component_marks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
`);
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(GRANTS).flatMap(([role_code, ps]) => ps.map((permission_code) => ({ role_code, permission_code }))));
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));

  // Placeholder values so the system can be tried. With no approval_id it shows as provisional, and
  // transcripts and certificates are refused until management approves a policy.
  const scale = (await knex('settings').where({ key: 'results.grade_scale' }).first()).value;
  await knex('grading_policies').insert({
    name: 'Provisional College policy', status: 'active', pass_mark: 40,
    bands: JSON.stringify(scale.map(([min, grade], i) => ({ min, grade, point: Math.max(0, 4 - i) }))),
    rules: JSON.stringify({
      averageBasis: 'gpa', attemptUsed: 'best', probationBelow: 1, maxFailedForResit: 3, maxFailedToProceed: 1, resitMaxAttempts: 2, resitMarkCap: 40,
      appealDays: 14, classifications: [{ min: 3.5, name: 'Distinction' }, { min: 2.5, name: 'Credit' }, { min: 0, name: 'Pass' }],
    }),
  });
  await knex('settings').where({ key: 'results.grade_scale' }).del();
};

export const down = async (knex) => {
  await knex('settings').insert({
    key: 'results.grade_scale', value: JSON.stringify([[70, 'A'], [60, 'B'], [50, 'C'], [40, 'D'], [0, 'F']]),
    description: 'Lowest percentage for each grade, highest first. Management must approve it.',
  });
  await knex('role_permissions').whereIn('permission_code', Object.keys(PERMISSIONS)).del();
  await knex('permissions').whereIn('code', Object.keys(PERMISSIONS)).del();
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
ALTER TABLE results DROP CONSTRAINT published_result_is_complete, DROP CONSTRAINT withheld_has_reason,
  DROP COLUMN gradebook_id, DROP COLUMN enrolment_id, DROP COLUMN percent, DROP COLUMN grade_point, DROP COLUMN passed,
  DROP COLUMN complete, DROP COLUMN attempt, DROP COLUMN withheld_at, DROP COLUMN withheld_by, DROP COLUMN withheld_reason;
CREATE UNIQUE INDEX one_result ON results (student_id, subject_id, coalesce(term_id, '00000000-0000-0000-0000-000000000000'));
CREATE OR REPLACE FUNCTION published_result_is_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL AND (NEW.published_at IS NULL OR (NEW.marks_obtained, NEW.grade) IS DISTINCT FROM (OLD.marks_obtained, OLD.grade))
     AND NEW.change_approval_id IS NOT DISTINCT FROM OLD.change_approval_id THEN
    RAISE EXCEPTION 'A published result can only change through an approval' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TABLE component_marks, component_sources, gradebook_components, gradebook_candidates, gradebook_events, gradebooks, grading_policies;
DROP FUNCTION gradebook_is_locked, policy_is_fixed;
`);
};
