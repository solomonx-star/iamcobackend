// People, accounts, scoped roles, approvals, audit trail and configuration.
export const up = (knex) =>
  knex.raw(`
CREATE EXTENSION IF NOT EXISTS citext;

-- Rows protected by this trigger can only be removed by an import rollback, which
-- sets app.allow_delete for its own transaction and writes an audit event.
CREATE FUNCTION forbid_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.allow_delete', true) = 'import_rollback' THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% rows cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;

CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

CREATE TABLE institution (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  singleton boolean NOT NULL DEFAULT true UNIQUE CHECK (singleton),
  name text NOT NULL,
  address text NOT NULL DEFAULT '',
  phone_number text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT 'Sierra Leone',
  target_line text NOT NULL DEFAULT '',
  logo text NOT NULL DEFAULT '',
  accreditation_text text,
  accreditation_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE campuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  address text,
  phone text,
  email text,
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  description text NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE number_sequences (
  key text NOT NULL,
  year int NOT NULL,
  last_value int NOT NULL,
  PRIMARY KEY (key, year)
);

CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name text NOT NULL,
  mime_type text NOT NULL,
  size_bytes int NOT NULL CHECK (size_bytes > 0),
  sha256 char(64) NOT NULL,
  content bytea NOT NULL,
  uploaded_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One row per human being, whatever they are to the College over time.
CREATE TABLE persons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name text NOT NULL CHECK (btrim(first_name) <> ''),
  middle_name text,
  last_name text NOT NULL CHECK (btrim(last_name) <> ''),
  date_of_birth date,
  gender text,
  nationality text,
  national_id text,
  email citext,
  phone text,
  address text,
  photo_file_id uuid REFERENCES files(id),
  merged_into uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (merged_into <> id)
);
CREATE INDEX persons_name_dob ON persons (lower(last_name), lower(first_name), date_of_birth);
CREATE INDEX persons_email ON persons (email);
CREATE INDEX persons_phone ON persons (phone);
CREATE INDEX persons_national_id ON persons (national_id);

CREATE TABLE emergency_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  name text NOT NULL,
  relationship text,
  phone text NOT NULL,
  address text
);
CREATE INDEX ON emergency_contacts (person_id);

CREATE TABLE education_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  institution text NOT NULL,
  qualification text,
  result text,
  from_year int,
  to_year int,
  CHECK (to_year IS NULL OR from_year IS NULL OR to_year >= from_year)
);
CREATE INDEX ON education_history (person_id);

-- portal_role picks the dashboard the front end opens. Authority comes from user_roles.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL UNIQUE REFERENCES persons(id),
  email citext NOT NULL UNIQUE,
  password_hash text NOT NULL,
  portal_role text NOT NULL CHECK (portal_role IN ('super_admin','admin','lecturer','applicant','student','parent')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended')),
  email_verified_at timestamptz,
  must_change_password boolean NOT NULL DEFAULT false,
  token_version int NOT NULL DEFAULT 0,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify_email','reset_password')),
  token_hash char(64) NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON user_tokens (user_id, purpose);

CREATE TABLE roles (
  code text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT ''
);
CREATE TABLE permissions (
  code text PRIMARY KEY,
  description text NOT NULL
);
CREATE TABLE role_permissions (
  role_code text NOT NULL REFERENCES roles(code),
  permission_code text NOT NULL REFERENCES permissions(code),
  PRIMARY KEY (role_code, permission_code)
);

CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  campus_id uuid REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  programme_id uuid,
  cohort_id uuid,
  requested_by uuid NOT NULL REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  CONSTRAINT approval_needs_second_person CHECK (status = 'cancelled' OR decided_by <> requested_by),
  CONSTRAINT approval_decision_recorded CHECK ((status = 'pending') = (decided_by IS NULL))
);
CREATE UNIQUE INDEX approval_one_pending ON approval_requests (kind, entity_id, md5(payload::text)) WHERE status = 'pending';
CREATE INDEX ON approval_requests (status, requested_at);
CREATE TRIGGER no_delete BEFORE DELETE ON approval_requests FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- A null scope column means "any". expires_at serves time-limited access such as auditors.
CREATE TABLE user_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  role_code text NOT NULL REFERENCES roles(code),
  campus_id uuid REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  programme_id uuid,
  cohort_id uuid,
  expires_at timestamptz,
  approval_id uuid REFERENCES approval_requests(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id)
);
CREATE INDEX ON user_roles (user_id) WHERE revoked_at IS NULL;

CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid,
  action text NOT NULL,
  entity_type text,
  entity_id text,
  before jsonb,
  after jsonb,
  ip text,
  user_agent text
);
CREATE INDEX ON audit_events (entity_type, entity_id);
CREATE INDEX ON audit_events (actor_id, occurred_at DESC);
CREATE INDEX ON audit_events (occurred_at DESC);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON audit_events FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id),
  channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email','sms')),
  recipient text NOT NULL,
  template text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX ON notifications (created_at) WHERE status = 'queued';

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['institution','campuses','departments','persons','users'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
  END LOOP;
END $$;
`);

export const down = (knex) =>
  knex.raw(`
DROP TABLE notifications, audit_events, user_roles, approval_requests, role_permissions, permissions, roles,
  user_tokens, users, education_history, emergency_contacts, persons, files, number_sequences, settings,
  departments, campuses, institution;
DROP FUNCTION touch_updated_at, forbid_change, forbid_delete;
`);
