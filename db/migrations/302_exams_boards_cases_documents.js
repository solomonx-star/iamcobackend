// Board of Examiners, appeals and misconduct, transcripts and certificates.
const PERMISSIONS = {
  'boards.manage': 'Prepare Board of Examiners meetings, minutes and decisions',
  'boards.read': 'View Board of Examiners meetings and decisions',
  'boards.confirm': 'Confirm Board of Examiners decisions prepared by someone else',
  'academic_cases.manage': 'Handle appeals, misconduct and special consideration cases',
  'academic_cases.decide': 'Decide appeals, misconduct and special consideration cases',
  'academic_documents.issue': 'Issue transcripts, request certificates and revoke either',
  'academic_documents.read': 'View issued transcripts and certificates',
  'approve.certificate': 'Approve certificates',
};
const GRANTS = {
  principal: ['boards.read', 'boards.confirm', 'academic_cases.decide', 'academic_documents.read', 'approve.certificate'],
  registrar: ['boards.manage', 'boards.read', 'academic_cases.manage', 'academic_documents.issue', 'academic_documents.read'],
  hod: ['boards.read'],
  examinations_officer: ['boards.manage', 'boards.read', 'academic_cases.manage'],
  auditor: ['boards.read', 'academic_documents.read'],
};
const SETTINGS = [
  ['transcript.format', 'TRN-{YYYY}-{SEQ:6}', 'Transcript serial number format.'],
  ['certificate.format', 'CRT-{YYYY}-{SEQ:6}', 'Certificate serial number format.'],
  ['academic_case.format', 'CASE-{YYYY}-{SEQ:5}', 'Reference format for appeals, misconduct and special consideration.'],
  ['documents.signatories', [], 'Approved signatories printed on transcripts and certificates: [{"name": "", "title": ""}]. None can be issued while this is empty.'],
  ['documents.verify_url', '', 'Web page the QR code opens, for example https://example.org/verify/. The token is added to the end. Empty uses this API.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE exam_boards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (btrim(title) <> ''),
  programme_id uuid NOT NULL REFERENCES programmes(id),
  campus_id uuid REFERENCES campuses(id),
  cohort_id uuid REFERENCES cohorts(id),
  term_id uuid REFERENCES academic_terms(id),
  ends_stage boolean NOT NULL DEFAULT false,
  held_on date,
  members jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(members) = 'array'),
  minutes text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_by uuid REFERENCES users(id),
  confirmed_at timestamptz,
  CONSTRAINT board_needs_second_person CHECK (confirmed_by <> created_by),
  CHECK ((status = 'confirmed') = (confirmed_by IS NOT NULL)),
  CHECK (status = 'draft' OR (held_on IS NOT NULL AND btrim(minutes) <> ''))
);
CREATE TABLE board_decisions (
  board_id uuid NOT NULL REFERENCES exam_boards(id),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  stage int NOT NULL CHECK (stage > 0),
  next_stage int NOT NULL CHECK (next_stage > 0),
  suggested text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('proceed','proceed_with_carry','probation','resit','repeat','pending','withdraw','complete')),
  reason text,
  standing jsonb NOT NULL,
  decided_by uuid REFERENCES users(id),
  PRIMARY KEY (board_id, enrolment_id),
  CHECK (decision = suggested OR btrim(reason) <> '')
);
CREATE INDEX ON board_decisions (enrolment_id);
CREATE FUNCTION board_is_confirmed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'exam_boards' THEN
    IF OLD.status = 'confirmed' THEN RAISE EXCEPTION 'A confirmed board cannot be changed' USING ERRCODE = 'restrict_violation'; END IF;
  ELSIF EXISTS (SELECT 1 FROM exam_boards b WHERE b.status = 'confirmed' AND b.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.board_id ELSE NEW.board_id END) THEN
    RAISE EXCEPTION 'A confirmed board cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER confirmed BEFORE UPDATE OR DELETE ON exam_boards FOR EACH ROW EXECUTE FUNCTION board_is_confirmed();
CREATE TRIGGER confirmed BEFORE INSERT OR UPDATE OR DELETE ON board_decisions FOR EACH ROW EXECUTE FUNCTION board_is_confirmed();

CREATE TABLE academic_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('appeal','misconduct','special_consideration')),
  student_id uuid NOT NULL REFERENCES students(id),
  gradebook_id uuid REFERENCES gradebooks(id),
  result_id uuid REFERENCES results(id),
  incident_id uuid UNIQUE REFERENCES exam_incidents(id),
  grounds text NOT NULL CHECK (btrim(grounds) <> ''),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','under_review','decided','withdrawn')),
  assigned_to uuid REFERENCES users(id),
  opened_by uuid NOT NULL REFERENCES users(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  outcome text CHECK (outcome IN ('upheld','partly_upheld','rejected','proven','not_proven','granted','refused')),
  remedy text,
  decision_note text,
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  CONSTRAINT case_needs_second_person CHECK (decided_by <> opened_by),
  CHECK ((status = 'decided') = (decided_by IS NOT NULL)),
  CHECK (status <> 'decided' OR (outcome IS NOT NULL AND btrim(decision_note) <> '')),
  CHECK (kind <> 'appeal' OR result_id IS NOT NULL),
  CHECK (outcome IS NULL OR outcome = ANY (CASE kind WHEN 'appeal' THEN ARRAY['upheld','partly_upheld','rejected']
    WHEN 'misconduct' THEN ARRAY['proven','not_proven'] ELSE ARRAY['granted','refused'] END))
);
CREATE UNIQUE INDEX one_open_appeal ON academic_cases (result_id) WHERE kind = 'appeal' AND status IN ('open','under_review');
CREATE INDEX ON academic_cases (student_id);
CREATE FUNCTION case_is_closed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('decided','withdrawn') THEN RAISE EXCEPTION 'A closed case cannot be changed' USING ERRCODE = 'restrict_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER closed BEFORE UPDATE ON academic_cases FOR EACH ROW EXECUTE FUNCTION case_is_closed();
CREATE TRIGGER no_delete BEFORE DELETE ON academic_cases FOR EACH ROW EXECUTE FUNCTION forbid_delete();
CREATE TABLE academic_case_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL REFERENCES academic_cases(id),
  body text NOT NULL CHECK (btrim(body) <> ''),
  file_id uuid REFERENCES files(id),
  visible_to_student boolean NOT NULL,
  by_user uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON academic_case_events (case_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON academic_case_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- The content is frozen in the row at issue, so a later mark change cannot alter a document already handed out.
CREATE TABLE academic_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('transcript','certificate')),
  serial text NOT NULL UNIQUE,
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  content jsonb NOT NULL,
  verification_token text NOT NULL UNIQUE,
  issued_by uuid NOT NULL REFERENCES users(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  approval_id uuid REFERENCES approval_requests(id),
  replaces_id uuid UNIQUE REFERENCES academic_documents(id),
  revoked_by uuid REFERENCES users(id),
  revoked_at timestamptz,
  revoke_reason text,
  CHECK (kind = 'transcript' OR approval_id IS NOT NULL),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL) AND (revoked_at IS NULL OR btrim(revoke_reason) <> ''))
);
CREATE UNIQUE INDEX one_live_certificate ON academic_documents (enrolment_id) WHERE kind = 'certificate' AND revoked_at IS NULL;
CREATE INDEX ON academic_documents (enrolment_id);
CREATE FUNCTION document_is_issued() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL OR (to_jsonb(NEW) - ARRAY['revoked_at','revoked_by','revoke_reason']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['revoked_at','revoked_by','revoke_reason']) THEN
    RAISE EXCEPTION 'An issued document cannot be changed, only revoked' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER issued BEFORE UPDATE ON academic_documents FOR EACH ROW EXECUTE FUNCTION document_is_issued();
CREATE TRIGGER no_delete BEFORE DELETE ON academic_documents FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- Who checked is not recorded, only that a check happened.
CREATE TABLE document_verifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES academic_documents(id),
  valid boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON document_verifications (document_id);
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
DROP TABLE document_verifications, academic_documents, academic_case_events, academic_cases, board_decisions, exam_boards;
DROP FUNCTION document_is_issued, case_is_closed, board_is_confirmed;
`);
};
