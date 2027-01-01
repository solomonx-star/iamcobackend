// Programmes, versioned curricula, calendar, intakes, cohorts and course offerings.
export const up = (knex) =>
  knex.raw(`
CREATE TABLE programmes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  award_level text NOT NULL CHECK (award_level IN ('degree','diploma','certificate','professional','short_course','workshop')),
  department_id uuid REFERENCES departments(id),
  description text,
  duration_text text,
  entry_requirements_text text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  title text NOT NULL,
  description text,
  learning_outcomes text,
  credits numeric(5,1) NOT NULL DEFAULT 0 CHECK (credits >= 0),
  contact_hours int CHECK (contact_hours >= 0),
  practical_hours int CHECK (practical_hours >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE curriculum_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  programme_id uuid NOT NULL REFERENCES programmes(id),
  version int NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','retired')),
  effective_from date,
  review_on date,
  rules jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (programme_id, version),
  UNIQUE (id, programme_id)
);

CREATE TABLE curriculum_courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  curriculum_version_id uuid NOT NULL REFERENCES curriculum_versions(id),
  course_id uuid NOT NULL REFERENCES courses(id),
  stage int NOT NULL DEFAULT 1 CHECK (stage > 0),
  term_number int NOT NULL DEFAULT 1 CHECK (term_number > 0),
  is_core boolean NOT NULL DEFAULT true,
  credits numeric(5,1) NOT NULL CHECK (credits >= 0),
  prerequisite_course_ids uuid[] NOT NULL DEFAULT '{}',
  UNIQUE (curriculum_version_id, course_id)
);

-- Once submitted for approval a curriculum's contents are fixed. Changes need a new version.
CREATE FUNCTION curriculum_is_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE vid uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.curriculum_version_id ELSE NEW.curriculum_version_id END;
BEGIN
  IF (SELECT status FROM curriculum_versions WHERE id = vid) <> 'draft'
     OR (TG_OP = 'UPDATE' AND NEW.curriculum_version_id <> OLD.curriculum_version_id) THEN
    RAISE EXCEPTION 'Only a draft curriculum can be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER frozen BEFORE INSERT OR UPDATE OR DELETE ON curriculum_courses
  FOR EACH ROW EXECUTE FUNCTION curriculum_is_frozen();

CREATE TABLE academic_years (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  CHECK (ends_on > starts_on)
);

CREATE TABLE academic_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  name text NOT NULL,
  type text NOT NULL DEFAULT 'semester' CHECK (type IN ('semester','term','short_course')),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  registration_opens_at timestamptz NOT NULL,
  registration_closes_at timestamptz NOT NULL,
  add_drop_closes_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (academic_year_id, name),
  CHECK (ends_on > starts_on),
  CHECK (registration_closes_at > registration_opens_at),
  CHECK (add_drop_closes_at >= registration_opens_at)
);

CREATE TABLE intakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  programme_id uuid NOT NULL REFERENCES programmes(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  academic_year_id uuid REFERENCES academic_years(id),
  curriculum_version_id uuid NOT NULL,
  delivery_modes text[] NOT NULL DEFAULT '{in_person}'
    CHECK (cardinality(delivery_modes) > 0 AND delivery_modes <@ ARRAY['in_person','online','blended','practical']),
  applications_open_at timestamptz NOT NULL,
  applications_close_at timestamptz NOT NULL,
  starts_on date NOT NULL,
  capacity int CHECK (capacity > 0),
  application_fee numeric(14,2) NOT NULL DEFAULT 0 CHECK (application_fee >= 0),
  currency char(3) NOT NULL DEFAULT 'SLE',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (curriculum_version_id, programme_id) REFERENCES curriculum_versions(id, programme_id),
  CHECK (applications_close_at > applications_open_at)
);
CREATE INDEX ON intakes (programme_id);
CREATE INDEX ON intakes (campus_id);

CREATE TABLE cohorts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intake_id uuid NOT NULL REFERENCES intakes(id),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  capacity int CHECK (capacity > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, intake_id)
);

CREATE TABLE course_offerings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES courses(id),
  term_id uuid NOT NULL REFERENCES academic_terms(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  cohort_id uuid REFERENCES cohorts(id),
  section text NOT NULL DEFAULT 'A',
  delivery_mode text NOT NULL DEFAULT 'in_person' CHECK (delivery_mode IN ('in_person','online','blended','practical')),
  capacity int CHECK (capacity > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_id, term_id, campus_id, section)
);
CREATE INDEX ON course_offerings (term_id);

CREATE TABLE offering_meetings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offering_id uuid NOT NULL REFERENCES course_offerings(id) ON DELETE CASCADE,
  weekday int NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  starts_at time NOT NULL,
  ends_at time NOT NULL,
  CHECK (ends_at > starts_at)
);
CREATE INDEX ON offering_meetings (offering_id);

ALTER TABLE user_roles ADD FOREIGN KEY (programme_id) REFERENCES programmes(id),
                       ADD FOREIGN KEY (cohort_id) REFERENCES cohorts(id);
ALTER TABLE approval_requests ADD FOREIGN KEY (programme_id) REFERENCES programmes(id),
                              ADD FOREIGN KEY (cohort_id) REFERENCES cohorts(id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['programmes','courses','curriculum_versions','intakes'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
  END LOOP;
END $$;
`);

export const down = (knex) =>
  knex.raw(`
ALTER TABLE user_roles DROP CONSTRAINT user_roles_programme_id_fkey, DROP CONSTRAINT user_roles_cohort_id_fkey;
ALTER TABLE approval_requests DROP CONSTRAINT approval_requests_programme_id_fkey, DROP CONSTRAINT approval_requests_cohort_id_fkey;
DROP TABLE offering_meetings, course_offerings, cohorts, intakes, academic_terms, academic_years,
  curriculum_courses, curriculum_versions, courses, programmes;
DROP FUNCTION curriculum_is_frozen;
`);
