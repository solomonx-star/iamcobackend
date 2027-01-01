// Secret exam question banks, exam papers, and a log of what happens while a student sits one online.
// The questions, papers and attempts themselves are rows with purpose 'exam' in the tables of migration 202.
const PERMISSIONS = {
  'exam_papers.manage': 'Appoint exam question setters, prepare papers and open used questions to classes',
  'exam_papers.moderate': 'Check and approve exam papers set by someone else',
};
const GRANTS = {
  examinations_officer: ['exam_papers.manage', 'exam_papers.moderate'],
  hod: ['exam_papers.moderate'], principal: ['exam_papers.moderate'],
};

export const up = async (knex) => {
  await knex.raw(`
-- Only people on this list see a bank's questions. Past setters stay listed, because they may not moderate what they saw.
CREATE TABLE exam_bank_setters (
  bank_id uuid NOT NULL REFERENCES question_banks(id),
  user_id uuid NOT NULL REFERENCES users(id),
  added_by uuid NOT NULL REFERENCES users(id),
  added_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (bank_id, user_id)
);
CREATE INDEX ON exam_bank_setters (user_id);
CREATE TRIGGER no_delete BEFORE DELETE ON exam_bank_setters FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE exam_papers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exam_id uuid NOT NULL UNIQUE REFERENCES exams(id),
  quiz_id uuid NOT NULL UNIQUE REFERENCES quizzes(id),
  attendance_required boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  moderated_by uuid REFERENCES users(id),
  moderated_at timestamptz,
  moderation_note text,
  CHECK (status = 'draft' OR submitted_by IS NOT NULL),
  CHECK (status <> 'approved' OR (moderated_by IS NOT NULL AND moderated_by <> submitted_by AND btrim(moderation_note) <> ''))
);
CREATE TRIGGER no_delete BEFORE DELETE ON exam_papers FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- What was submitted for checking is what students sit.
CREATE FUNCTION exam_paper_is_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM exam_papers WHERE quiz_id = coalesce(NEW.quiz_id, OLD.quiz_id) AND status <> 'draft') THEN
    RAISE EXCEPTION 'A paper sent for checking keeps its questions';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER exam_paper_fixed BEFORE INSERT OR UPDATE OR DELETE ON quiz_questions FOR EACH ROW EXECUTE FUNCTION exam_paper_is_fixed();
CREATE FUNCTION exam_question_is_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM quiz_questions z JOIN exam_papers p ON p.quiz_id = z.quiz_id AND p.status <> 'draft'
      JOIN exams x ON x.id = p.exam_id AND x.status = 'scheduled' AND x.ends_at + interval '4 hours' > now() WHERE z.question_id = OLD.id) THEN
    RAISE EXCEPTION 'A question on a paper sent for checking cannot change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER exam_question_fixed BEFORE UPDATE ON bank_questions FOR EACH ROW EXECUTE FUNCTION exam_question_is_fixed();

-- at is the server's clock. client_at is what the student's device reported, for events it sends later.
CREATE TABLE exam_attempt_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES quiz_attempts(id),
  event text NOT NULL CHECK (event IN ('started','resumed','saved','submitted','auto_submitted','time_added','reopened','marked',
    'left_page','returned','connection_lost','connection_restored')),
  details jsonb,
  by_user uuid REFERENCES users(id),
  ip text,
  user_agent text,
  client_at timestamptz,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON exam_attempt_events (attempt_id, id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON exam_attempt_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
`);
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(GRANTS).flatMap(([role_code, ps]) => ps.map((permission_code) => ({ role_code, permission_code }))));
};

export const down = async (knex) => {
  await knex('role_permissions').whereIn('permission_code', Object.keys(PERMISSIONS)).del();
  await knex('permissions').whereIn('code', Object.keys(PERMISSIONS)).del();
  await knex.raw(`
DROP TRIGGER exam_paper_fixed ON quiz_questions;
DROP TRIGGER exam_question_fixed ON bank_questions;
DROP TABLE exam_attempt_events, exam_papers, exam_bank_setters;
DROP FUNCTION exam_paper_is_fixed, exam_question_is_fixed;
`);
};
