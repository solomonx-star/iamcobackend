// Practical requirements in the curriculum, timetable, attendance per session, coverage, workload and feedback on teaching.
const PERMISSIONS = {
  'rooms.manage': 'Manage rooms, equipment and days the College is closed',
  'rooms.book': 'Book rooms for events and maintenance',
  'timetable.manage': 'Schedule, change and cancel class sessions',
  'teaching.allocate': 'Allocate lecturers and set their teaching limits',
  'teaching.read': 'View workload, coverage, teaching feedback and observations',
  'teaching.observe': 'Record teaching observations',
  'competencies.record': 'Record practical hours and competencies for any student',
  'approve.programme': 'Approve opening a new programme',
};
const GRANTS = {
  super_admin: ['rooms.manage', 'rooms.book'],
  principal: ['teaching.read', 'teaching.observe', 'approve.programme'],
  registrar: ['rooms.manage', 'rooms.book', 'timetable.manage', 'teaching.allocate', 'teaching.read', 'competencies.record'],
  hod: ['rooms.book', 'timetable.manage', 'teaching.allocate', 'teaching.read', 'teaching.observe', 'competencies.record'],
  examinations_officer: ['rooms.book'],
  auditor: ['teaching.read'],
};
const SETTINGS = [
  ['attendance.alert_absences', 3, 'Absences in a row, in one subject, that raise an alert. null turns this off.'],
  ['attendance.alert_percentage', 75, 'Attendance below this raises an alert once enough sessions are marked. null turns this off.'],
  ['attendance.alert_minimum_sessions', 4, 'Sessions marked before the attendance percentage can raise an alert.'],
  ['attendance.mark_within_days', 7, 'Days after a session in which its lecturer may still mark the register. null means no limit.'],
  ['teaching.max_weekly_hours', null, 'Most teaching hours a week for a lecturer with no limit of their own. null means no limit.'],
  ['teaching.marking_days', 14, 'Days after the due date by which work should be marked.'],
  ['teaching.evaluation_minimum_responses', 5, 'Fewest responses before the results of a teaching evaluation are shown, so nobody can be identified.'],
  ['learning.live_class_hosts', ['meet.google.com', 'zoom.us', 'teams.microsoft.com', 'meet.jit.si'], 'Websites allowed in online class links, including their subdomains.'],
];

export const up = async (knex) => {
  await knex.raw(`
-- ---- Curriculum: practical work that is not a taught course ----
-- Belongs to a curriculum version, so it is frozen with it and each student keeps the list they started on.
CREATE TABLE curriculum_requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  curriculum_version_id uuid NOT NULL REFERENCES curriculum_versions(id),
  course_id uuid REFERENCES courses(id),
  kind text NOT NULL CHECK (kind IN ('practical_hours','lab','workshop','internship','industrial_attachment','competency','capstone')),
  title text NOT NULL,
  description text,
  hours_required numeric(7,1) CHECK (hours_required > 0),
  is_required boolean NOT NULL DEFAULT true,
  position int NOT NULL DEFAULT 1
);
CREATE INDEX ON curriculum_requirements (curriculum_version_id, position);
CREATE TRIGGER frozen BEFORE INSERT OR UPDATE OR DELETE ON curriculum_requirements
  FOR EACH ROW EXECUTE FUNCTION curriculum_is_frozen();

CREATE TABLE requirement_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  requirement_id uuid NOT NULL REFERENCES curriculum_requirements(id),
  done_on date NOT NULL,
  hours numeric(6,1) NOT NULL DEFAULT 0 CHECK (hours >= 0),
  outcome text NOT NULL CHECK (outcome IN ('hours','achieved','not_yet')),
  note text,
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id),
  void_reason text
);
CREATE INDEX ON requirement_records (enrolment_id, requirement_id);
CREATE TRIGGER no_delete BEFORE DELETE ON requirement_records FOR EACH ROW EXECUTE FUNCTION forbid_delete();

ALTER TABLE course_offerings ADD COLUMN study_pattern text
  CHECK (study_pattern IN ('morning','afternoon','evening','weekend','intensive','mixed'));

-- ---- Timetable ----
CREATE TABLE equipment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  name citext NOT NULL,
  quantity int NOT NULL CHECK (quantity >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','out_of_use')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campus_id, name)
);

-- Holidays and other days without classes. No campus means every campus.
CREATE TABLE closure_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid REFERENCES campuses(id),
  name text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  CHECK (ends_on >= starts_on)
);

CREATE TABLE class_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  series_id uuid,
  kind text NOT NULL DEFAULT 'lecture' CHECK (kind IN ('lecture','tutorial','practical','lab','workshop','field_trip','revision','other')),
  title text,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  delivery_mode text NOT NULL DEFAULT 'in_person' CHECK (delivery_mode IN ('in_person','online','blended','practical')),
  room_id uuid REFERENCES rooms(id),
  place text,
  meeting_link text,
  lecturer_id uuid NOT NULL REFERENCES users(id),
  covers_for uuid REFERENCES users(id),
  makes_up_for uuid REFERENCES class_sessions(id),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','held','cancelled')),
  cancel_reason text,
  override_reason text,
  taught_minutes int CHECK (taught_minutes BETWEEN 1 AND 1440),
  delivery_note text,
  activities text,
  recorded_by uuid REFERENCES users(id),
  recorded_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at AND ends_at - starts_at <= interval '24 hours'),
  CHECK ((status = 'cancelled') = (cancel_reason IS NOT NULL)),
  CHECK ((status = 'held') = (taught_minutes IS NOT NULL)),
  CONSTRAINT lecturer_is_free EXCLUDE USING gist (lecturer_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status <> 'cancelled')
);
CREATE INDEX ON class_sessions (subject_id, starts_at);
CREATE INDEX ON class_sessions (starts_at);
CREATE INDEX ON class_sessions (series_id);
CREATE UNIQUE INDEX one_make_up ON class_sessions (makes_up_for) WHERE status <> 'cancelled';
CREATE TRIGGER touch BEFORE UPDATE ON class_sessions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON class_sessions FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- Keeps the room booking of a session in step with the session.
CREATE FUNCTION book_session_room() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.room_id, NEW.starts_at, NEW.ends_at, NEW.status = 'cancelled') IS NOT DISTINCT FROM (OLD.room_id, OLD.starts_at, OLD.ends_at, OLD.status = 'cancelled') THEN
      RETURN NEW;
    END IF;
    UPDATE room_bookings SET cancelled_at = now() WHERE reference_id = NEW.id AND purpose = 'class' AND cancelled_at IS NULL;
  END IF;
  IF NEW.room_id IS NOT NULL AND NEW.status <> 'cancelled' THEN
    INSERT INTO room_bookings (room_id, starts_at, ends_at, purpose, title, reference_id, booked_by)
      SELECT NEW.room_id, NEW.starts_at, NEW.ends_at, 'class', s.name, NEW.id, NEW.created_by FROM subjects s WHERE s.id = NEW.subject_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER book_room AFTER INSERT OR UPDATE ON class_sessions FOR EACH ROW EXECUTE FUNCTION book_session_room();

CREATE TABLE session_equipment (
  session_id uuid NOT NULL REFERENCES class_sessions(id),
  equipment_id uuid NOT NULL REFERENCES equipment(id),
  quantity int NOT NULL DEFAULT 1 CHECK (quantity > 0),
  PRIMARY KEY (session_id, equipment_id)
);

-- Who opened the online class from the portal. Shown to students as such; it is not attendance by itself.
CREATE TABLE session_joins (
  session_id uuid NOT NULL REFERENCES class_sessions(id),
  student_id uuid NOT NULL REFERENCES students(id),
  first_joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, student_id)
);

-- ---- Attendance per session ----
ALTER TABLE attendance_registers ADD COLUMN session_id uuid UNIQUE REFERENCES class_sessions(id);
DROP INDEX one_register;
CREATE UNIQUE INDEX one_register ON attendance_registers (class_id, coalesce(subject_id, '00000000-0000-0000-0000-000000000000'), date) WHERE session_id IS NULL;

CREATE TABLE learner_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  kind text NOT NULL CHECK (kind IN ('repeated_absence','low_attendance')),
  detail jsonb NOT NULL,
  raised_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  closed_by uuid REFERENCES users(id),
  note text
);
CREATE UNIQUE INDEX one_open_alert ON learner_alerts (student_id, subject_id, kind) WHERE closed_at IS NULL;
CREATE INDEX ON learner_alerts (subject_id);

-- ---- Lesson plans and coverage ----
CREATE TABLE lesson_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  position int NOT NULL CHECK (position > 0),
  week int CHECK (week > 0),
  title text NOT NULL,
  objectives text,
  content text,
  activities text,
  planned_minutes int CHECK (planned_minutes > 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
CREATE INDEX ON lesson_plans (subject_id, position);
CREATE TRIGGER touch BEFORE UPDATE ON lesson_plans FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE session_lessons (
  session_id uuid NOT NULL REFERENCES class_sessions(id),
  lesson_id uuid NOT NULL REFERENCES lesson_plans(id),
  completed boolean NOT NULL,
  PRIMARY KEY (session_id, lesson_id)
);

-- ---- Lecturers ----
CREATE TABLE lecturer_limits (
  lecturer_id uuid PRIMARY KEY REFERENCES users(id),
  max_weekly_hours numeric(5,1) CHECK (max_weekly_hours > 0)
);
-- Weekly hours a lecturer can teach. No rows means no restriction. No campus means any campus.
CREATE TABLE lecturer_availability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  campus_id uuid REFERENCES campuses(id),
  weekday int NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  starts_at time NOT NULL,
  ends_at time NOT NULL,
  CHECK (ends_at > starts_at)
);
CREATE INDEX ON lecturer_availability (lecturer_id);
CREATE TABLE lecturer_absences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  CHECK (ends_at > starts_at)
);
CREATE INDEX ON lecturer_absences (lecturer_id);

-- ---- Feedback on teaching ----
CREATE TABLE teaching_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL,
  questions jsonb NOT NULL CHECK (jsonb_typeof(questions) = 'array'),
  opens_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (closes_at > opens_at)
);
CREATE INDEX ON teaching_evaluations (subject_id);
-- Two tables on purpose: who has answered, and what was answered. Nothing joins one to the other.
CREATE TABLE evaluation_participants (
  evaluation_id uuid NOT NULL REFERENCES teaching_evaluations(id),
  student_id uuid NOT NULL REFERENCES students(id),
  PRIMARY KEY (evaluation_id, student_id)
);
CREATE TABLE evaluation_answers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluation_id uuid NOT NULL REFERENCES teaching_evaluations(id),
  answers jsonb NOT NULL
);
CREATE INDEX ON evaluation_answers (evaluation_id);

CREATE TABLE teaching_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  session_id uuid REFERENCES class_sessions(id),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  observer_id uuid NOT NULL REFERENCES users(id),
  observed_on date NOT NULL,
  strengths text NOT NULL,
  improvements text,
  rating int CHECK (rating BETWEEN 1 AND 5),
  lecturer_response text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (observer_id <> lecturer_id)
);
CREATE INDEX ON teaching_observations (lecturer_id);
`);
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(GRANTS).flatMap(([role_code, ps]) => ps.map((permission_code) => ({ role_code, permission_code }))));
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await knex('role_permissions').whereIn('permission_code', Object.keys(PERMISSIONS)).del();
  await knex('permissions').whereIn('code', Object.keys(PERMISSIONS)).del();
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP TABLE teaching_observations, evaluation_answers, evaluation_participants, teaching_evaluations, lecturer_absences, lecturer_availability,
  lecturer_limits, session_lessons, lesson_plans, learner_alerts;
DROP INDEX one_register;
ALTER TABLE attendance_registers DROP COLUMN session_id;
CREATE UNIQUE INDEX one_register ON attendance_registers (class_id, coalesce(subject_id, '00000000-0000-0000-0000-000000000000'), date);
DROP TABLE session_joins, session_equipment, class_sessions, closure_days, equipment, requirement_records, curriculum_requirements;
DROP FUNCTION book_session_room;
ALTER TABLE course_offerings DROP COLUMN study_pattern;
`);
};
