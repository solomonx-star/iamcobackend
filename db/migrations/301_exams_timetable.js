// Exam timetable, venues, invigilators, candidates, seating, attendance and incidents.
const PERMISSIONS = {
  'exams.manage': 'Build and publish exam timetables, seating and candidate lists',
  'exams.read': 'View exam timetables, seating and incidents',
};
const GRANTS = {
  examinations_officer: ['exams.manage', 'exams.read'],
  principal: ['exams.read'], registrar: ['exams.read'], hod: ['exams.read'], auditor: ['exams.read'],
};

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE exam_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  term_id uuid REFERENCES academic_terms(id),
  campus_id uuid REFERENCES campuses(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'published') = (published_at IS NOT NULL))
);

CREATE TABLE exams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_id uuid NOT NULL REFERENCES exam_periods(id),
  gradebook_id uuid NOT NULL REFERENCES gradebooks(id),
  component_id uuid,
  title text NOT NULL CHECK (btrim(title) <> ''),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  instructions text,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (component_id, gradebook_id) REFERENCES gradebook_components(id, gradebook_id),
  CHECK (ends_at > starts_at)
);
CREATE INDEX ON exams (period_id);
CREATE INDEX ON exams (gradebook_id);
CREATE TRIGGER no_delete BEFORE DELETE ON exams FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- Exams held in one room over the same hours share a booking, and seat numbers run on between them.
CREATE TABLE exam_sittings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exam_id uuid NOT NULL REFERENCES exams(id),
  booking_id uuid NOT NULL REFERENCES room_bookings(id),
  capacity int NOT NULL CHECK (capacity > 0),
  UNIQUE (exam_id, booking_id),
  UNIQUE (id, exam_id)
);
CREATE TABLE exam_invigilators (
  sitting_id uuid NOT NULL REFERENCES exam_sittings(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  is_lead boolean NOT NULL DEFAULT false,
  PRIMARY KEY (sitting_id, user_id)
);
CREATE INDEX ON exam_invigilators (user_id);

CREATE TABLE exam_candidates (
  exam_id uuid NOT NULL REFERENCES exams(id),
  student_id uuid NOT NULL REFERENCES students(id),
  sitting_id uuid,
  seat int CHECK (seat > 0),
  eligible boolean NOT NULL DEFAULT true,
  eligibility_note text,
  arrangements text,
  extra_minutes int NOT NULL DEFAULT 0 CHECK (extra_minutes BETWEEN 0 AND 240),
  attendance text CHECK (attendance IN ('present','late','absent')),
  attendance_by uuid REFERENCES users(id),
  attendance_at timestamptz,
  PRIMARY KEY (exam_id, student_id),
  FOREIGN KEY (sitting_id, exam_id) REFERENCES exam_sittings(id, exam_id),
  CHECK ((sitting_id IS NULL) = (seat IS NULL)),
  CHECK (eligible OR btrim(eligibility_note) <> '')
);
CREATE UNIQUE INDEX one_seat ON exam_candidates (sitting_id, seat);
CREATE INDEX ON exam_candidates (student_id);

CREATE TABLE exam_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exam_id uuid NOT NULL REFERENCES exams(id),
  student_id uuid REFERENCES students(id),
  kind text NOT NULL CHECK (kind IN ('misconduct','illness','disruption','late_arrival','paper_error','other')),
  description text NOT NULL CHECK (btrim(description) <> ''),
  occurred_at timestamptz NOT NULL,
  reported_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON exam_incidents (exam_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON exam_incidents FOR EACH ROW EXECUTE FUNCTION forbid_change();
`);
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(GRANTS).flatMap(([role_code, ps]) => ps.map((permission_code) => ({ role_code, permission_code }))));
};

export const down = async (knex) => {
  await knex('role_permissions').whereIn('permission_code', Object.keys(PERMISSIONS)).del();
  await knex('permissions').whereIn('code', Object.keys(PERMISSIONS)).del();
  await knex.raw('DROP TABLE exam_incidents, exam_candidates, exam_invigilators, exam_sittings, exams, exam_periods');
};
