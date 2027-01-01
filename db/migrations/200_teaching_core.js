// Teaching foundation shared with other modules: what links a class subject to a course offering,
// who sits in it, who teaches it, and who has which room when.
export const up = (knex) =>
  knex.raw(`
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- A subject can be the teaching side of a course offering. Course registrations then decide who is in it.
ALTER TABLE subjects ADD COLUMN offering_id uuid UNIQUE REFERENCES course_offerings(id);

CREATE VIEW subject_learners AS
  SELECT s.id AS subject_id, s.class_id, m.student_id
    FROM subjects s JOIN class_members m ON m.class_id = s.class_id AND m.left_at IS NULL
   WHERE s.offering_id IS NULL
  UNION
  SELECT s.id, s.class_id, e.student_id
    FROM subjects s JOIN course_registrations r ON r.offering_id = s.offering_id AND r.status <> 'dropped'
    JOIN enrolments e ON e.id = r.enrolment_id AND e.status IN ('active','completed','graduated','alumni');

-- subjects.lecturer_id stays the lead lecturer. This table adds co-lecturers and keeps the history.
CREATE TABLE teaching_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL DEFAULT 'lead' CHECK (role IN ('lead','co_lecturer','assistant')),
  planned_hours numeric(6,1) CHECK (planned_hours >= 0),
  allocated_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE UNIQUE INDEX one_lead ON teaching_allocations (subject_id) WHERE role = 'lead' AND ended_at IS NULL;
CREATE UNIQUE INDEX allocated_once ON teaching_allocations (subject_id, lecturer_id) WHERE ended_at IS NULL;
CREATE INDEX ON teaching_allocations (lecturer_id) WHERE ended_at IS NULL;

INSERT INTO teaching_allocations (subject_id, lecturer_id, allocated_at)
  SELECT id, lecturer_id, created_at FROM subjects WHERE lecturer_id IS NOT NULL;

CREATE FUNCTION record_lead_lecturer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.lecturer_id IS NOT DISTINCT FROM OLD.lecturer_id THEN RETURN NEW; END IF;
  UPDATE teaching_allocations SET ended_at = now()
   WHERE subject_id = NEW.id AND ended_at IS NULL AND (role = 'lead' OR lecturer_id = NEW.lecturer_id);
  IF NEW.lecturer_id IS NOT NULL THEN
    INSERT INTO teaching_allocations (subject_id, lecturer_id) VALUES (NEW.id, NEW.lecturer_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lead_history AFTER INSERT OR UPDATE ON subjects FOR EACH ROW EXECUTE FUNCTION record_lead_lecturer();

CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  code citext NOT NULL,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'classroom' CHECK (kind IN ('classroom','computer_lab','lab','workshop','hall','meeting_room','other')),
  capacity int NOT NULL CHECK (capacity > 0),
  features text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','out_of_use')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campus_id, code)
);
CREATE TRIGGER touch BEFORE UPDATE ON rooms FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Every use of a room is a row here, whichever module asked for it. reference_id points at the class
-- session or exam sitting. The constraint makes a double booking impossible.
CREATE TABLE room_bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES rooms(id),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('class','exam','event','maintenance')),
  title text NOT NULL DEFAULT '',
  reference_id uuid,
  booked_by uuid REFERENCES users(id),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CONSTRAINT room_is_free EXCLUDE USING gist (room_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (cancelled_at IS NULL)
);
CREATE INDEX ON room_bookings (reference_id);
`);

export const down = (knex) =>
  knex.raw(`
DROP TABLE room_bookings, rooms;
DROP TRIGGER lead_history ON subjects;
DROP FUNCTION record_lead_lecturer;
DROP TABLE teaching_allocations;
DROP VIEW subject_learners;
ALTER TABLE subjects DROP COLUMN offering_id;
`);
