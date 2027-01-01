// What a student lets a parent or sponsor see, checked mobile numbers, similarity checks, and who made an online class.
export const up = async (knex) => {
  await knex.raw(`
-- One row per invitation. Nothing is shared until the person accepts, and nothing after it ends or expires.
CREATE TABLE sponsor_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id),
  name text NOT NULL,
  email citext NOT NULL,
  relationship text NOT NULL CHECK (relationship IN ('parent','guardian','sponsor','other')),
  shares text[] NOT NULL CHECK (cardinality(shares) > 0 AND shares <@ ARRAY['account','results','attendance']),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','ended')),
  code_hash char(64) UNIQUE,
  code_expires_at timestamptz,
  user_id uuid REFERENCES users(id),
  expires_on date,
  invited_by uuid NOT NULL REFERENCES users(id),
  accepted_at timestamptz,
  ended_at timestamptz,
  ended_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR (user_id IS NOT NULL AND accepted_at IS NOT NULL)),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
  CHECK ((status = 'invited') = (code_hash IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_sponsor_access ON sponsor_access (student_id, email) WHERE status <> 'ended';
CREATE INDEX ON sponsor_access (user_id) WHERE status = 'active';
CREATE TRIGGER touch BEFORE UPDATE ON sponsor_access FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON sponsor_access FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- A number counts as checked only while it is still the person's number.
ALTER TABLE users ADD COLUMN verified_phone text;
ALTER TABLE user_tokens DROP CONSTRAINT user_tokens_purpose_check, ADD CONSTRAINT user_tokens_purpose_check CHECK (purpose IN ('verify_email','reset_password','verify_phone'));

-- Work sent to an outside similarity service. The result is information for the lecturer and decides nothing.
CREATE TABLE similarity_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL REFERENCES submissions(id),
  version int NOT NULL,
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','running','done','failed')),
  provider_reference text,
  percentage numeric(5,2) CHECK (percentage BETWEEN 0 AND 100),
  report_url text,
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  requested_by uuid NOT NULL REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK (status <> 'done' OR percentage IS NOT NULL)
);
CREATE UNIQUE INDEX one_similarity_check ON similarity_checks (submission_id, version) WHERE status <> 'failed';
CREATE INDEX ON similarity_checks (next_attempt_at) WHERE status IN ('waiting','running');

ALTER TABLE class_sessions ADD COLUMN meeting_provider text, ADD COLUMN meeting_reference text;
`);
};

export const down = async (knex) => {
  await knex.raw(`
ALTER TABLE class_sessions DROP COLUMN meeting_provider, DROP COLUMN meeting_reference;
DROP TABLE similarity_checks;
DELETE FROM user_tokens WHERE purpose = 'verify_phone';
ALTER TABLE user_tokens DROP CONSTRAINT user_tokens_purpose_check, ADD CONSTRAINT user_tokens_purpose_check CHECK (purpose IN ('verify_email','reset_password'));
ALTER TABLE users DROP COLUMN verified_phone;
DROP TABLE sponsor_access;
`);
};
