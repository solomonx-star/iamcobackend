// Policies, evidence, quality reviews and actions, learning-outcome mapping, regulatory reports and retention (brief, section 19).
import { grant, ungrant } from '../permissions.js';

const ROLES = [['quality_officer', 'Quality officer', 'Policies, quality reviews, evidence and regulatory reports']];
const PERMISSIONS = {
  'policies.manage': 'Write policies, send new versions for approval and follow acknowledgements',
  'approve.policy': 'Approve policy versions prepared by someone else',
  'quality.read': 'View evidence, quality reviews, actions and regulatory reports',
  'quality.manage': 'Manage evidence, quality reviews, actions, outcome mapping, report templates and regulatory reports',
  'approve.quality_closure': 'Approve closing a quality action',
  'approve.regulatory_report': 'Approve report templates and the extracts sent to regulators',
  'retention.manage': 'Propose retention rules and record secure disposal',
  'approve.retention': 'Approve retention rules and disposals',
};
const GRANTS = {
  quality_officer: ['policies.manage', 'quality.read', 'quality.manage', 'approve.quality_closure', 'retention.manage', 'boards.read', 'teaching.read'],
  principal: ['approve.policy', 'quality.read', 'approve.quality_closure', 'approve.regulatory_report', 'approve.retention'],
  registrar: ['quality.read', 'quality.manage', 'retention.manage'],
  hod: ['quality.read'],
  auditor: ['quality.read'],
};
const SETTINGS = [
  ['quality_action.format', 'QA-{YYYY}-{SEQ:5}', 'Quality action reference format.'],
  ['quality.remind_days', 14, 'Days before a policy review, evidence expiry or action deadline that its owner is reminded.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  title text NOT NULL,
  category text NOT NULL,
  owner_id uuid NOT NULL REFERENCES users(id),
  access text NOT NULL DEFAULT 'staff' CHECK (access IN ('everyone','staff','restricted')),
  role_codes text[] NOT NULL DEFAULT '{}',
  needs_acknowledgement boolean NOT NULL DEFAULT false,
  review_months int CHECK (review_months BETWEEN 1 AND 120),
  retired_at timestamptz,
  retired_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (access <> 'restricted' OR cardinality(role_codes) > 0)
);
CREATE TABLE policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id uuid NOT NULL REFERENCES policies(id),
  version int NOT NULL,
  body text,
  file_id uuid REFERENCES files(id),
  change_summary text NOT NULL,
  effective_from date NOT NULL,
  review_on date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved')),
  approval_id uuid REFERENCES approval_requests(id),
  approved_at timestamptz,
  reminded_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (policy_id, version),
  CHECK (body IS NOT NULL OR file_id IS NOT NULL),
  CHECK (status <> 'approved' OR approval_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_open_policy_draft ON policy_versions (policy_id) WHERE status <> 'approved';
-- What people agreed to must stay what it was.
CREATE FUNCTION approved_policy_is_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'approved' AND (TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'reminded_at') IS DISTINCT FROM (to_jsonb(OLD) - 'reminded_at')) THEN
    RAISE EXCEPTION 'An approved policy version cannot be changed. Create a new version' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON policy_versions FOR EACH ROW EXECUTE FUNCTION approved_policy_is_fixed();
-- The version in force today. A later version takes over by itself on its date.
CREATE VIEW policies_in_force AS
  SELECT DISTINCT ON (p.id) p.id, p.code, p.title, p.category, p.owner_id, p.access, p.role_codes, p.needs_acknowledgement, v.id AS version_id, v.version, v.effective_from, v.review_on, v.approved_at
  FROM policies p JOIN policy_versions v ON v.policy_id = p.id
  WHERE p.retired_at IS NULL AND v.status = 'approved' AND v.effective_from <= current_date ORDER BY p.id, v.effective_from DESC, v.version DESC;
-- Who a policy is for. Used for reading, for acknowledgements and for the dashboard, so they cannot differ.
CREATE FUNCTION policy_is_for(access text, role_codes text[], user_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE access WHEN 'everyone' THEN true
    WHEN 'staff' THEN EXISTS (SELECT 1 FROM users u WHERE u.id = $3 AND u.portal_role IN ('super_admin','admin','lecturer'))
    ELSE EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = $3 AND r.role_code = ANY($2) AND r.revoked_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > now())) END $$;
CREATE TABLE policy_acknowledgements (
  version_id uuid NOT NULL REFERENCES policy_versions(id),
  user_id uuid NOT NULL REFERENCES users(id),
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version_id, user_id)
);
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON policy_acknowledgements FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE evidence_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL CHECK (category IN ('programme_approval','accreditation','staff_qualification','curriculum','moderation','student_outcomes','graduation','facilities','finance','other')),
  title text NOT NULL,
  description text,
  file_id uuid NOT NULL REFERENCES files(id),
  programme_id uuid REFERENCES programmes(id),
  campus_id uuid REFERENCES campuses(id),
  issued_by text,
  reference_number text,
  issued_on date,
  expires_on date,
  is_confidential boolean NOT NULL DEFAULT false,
  replaces_id uuid UNIQUE REFERENCES evidence_items(id),
  archived_at timestamptz,
  reminded_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on)
);
CREATE INDEX ON evidence_items (category);
CREATE INDEX ON evidence_items (expires_on) WHERE archived_at IS NULL;

CREATE TABLE quality_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('programme_review','course_evaluation','teaching_review','moderation_review','internal_audit','external_audit','service_review')),
  title text NOT NULL,
  scope text NOT NULL,
  programme_id uuid REFERENCES programmes(id),
  course_id uuid REFERENCES courses(id),
  campus_id uuid REFERENCES campuses(id),
  lead_id uuid NOT NULL REFERENCES users(id),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','completed','cancelled')),
  summary text,
  indicators jsonb,
  completed_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  CHECK (status <> 'completed' OR summary IS NOT NULL)
);
CREATE TABLE quality_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  review_id uuid REFERENCES quality_reviews(id),
  finding text NOT NULL,
  action text NOT NULL,
  risk text NOT NULL CHECK (risk IN ('low','medium','high','critical')),
  owner_id uuid NOT NULL REFERENCES users(id),
  programme_id uuid REFERENCES programmes(id),
  campus_id uuid REFERENCES campuses(id),
  due_on date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','awaiting_closure','closed')),
  closed_at timestamptz,
  approval_id uuid REFERENCES approval_requests(id),
  reminded_at timestamptz,
  overdue_notified_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'closed' OR (approval_id IS NOT NULL AND closed_at IS NOT NULL))
);
CREATE INDEX ON quality_actions (status, due_on);
CREATE TABLE quality_action_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_id uuid NOT NULL REFERENCES quality_actions(id),
  note text NOT NULL,
  file_id uuid REFERENCES files(id),
  by_user uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON quality_action_updates (action_id);
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON quality_action_updates FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE programme_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  curriculum_version_id uuid NOT NULL REFERENCES curriculum_versions(id),
  code text NOT NULL,
  description text NOT NULL,
  UNIQUE (curriculum_version_id, code)
);
CREATE TABLE outcome_courses (
  outcome_id uuid NOT NULL REFERENCES programme_outcomes(id) ON DELETE CASCADE,
  course_id uuid NOT NULL REFERENCES courses(id),
  level text NOT NULL CHECK (level IN ('introduced','developed','assessed')),
  how_assessed text,
  PRIMARY KEY (outcome_id, course_id)
);

-- Names of agencies and what they ask for are entered by staff, because the official ones must be confirmed.
CREATE TABLE report_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL,
  version int NOT NULL,
  name text NOT NULL,
  agency text NOT NULL,
  requirement_source text NOT NULL,
  sections jsonb NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','retired')),
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (code, version),
  CHECK (status NOT IN ('approved','retired') OR approval_id IS NOT NULL)
);
CREATE TABLE regulatory_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES report_templates(id),
  title text NOT NULL,
  period_from date NOT NULL,
  period_to date NOT NULL,
  due_on date,
  answers jsonb NOT NULL DEFAULT '{}',
  content jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','sent')),
  approval_id uuid REFERENCES approval_requests(id),
  sent_on date,
  sent_by uuid REFERENCES users(id),
  sent_how text,
  agency_reference text,
  agency_response text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_to >= period_from),
  CHECK (status = 'draft' OR content IS NOT NULL),
  CHECK (status NOT IN ('approved','sent') OR approval_id IS NOT NULL),
  CHECK (status <> 'sent' OR (sent_on IS NOT NULL AND sent_by IS NOT NULL AND sent_how IS NOT NULL))
);
-- The figures that were approved are the figures that are sent.
CREATE FUNCTION approved_report_is_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('approved','sent') AND (NEW.content, NEW.answers, NEW.template_id, NEW.period_from, NEW.period_to, NEW.approval_id) IS DISTINCT FROM (OLD.content, OLD.answers, OLD.template_id, OLD.period_from, OLD.period_to, OLD.approval_id) THEN
    RAISE EXCEPTION 'An approved report cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fixed BEFORE UPDATE ON regulatory_reports FOR EACH ROW EXECUTE FUNCTION approved_report_is_fixed();
CREATE TABLE report_evidence (
  report_id uuid NOT NULL REFERENCES regulatory_reports(id),
  evidence_id uuid NOT NULL REFERENCES evidence_items(id),
  PRIMARY KEY (report_id, evidence_id)
);

CREATE TABLE retention_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  record_type text NOT NULL,
  keep_months int NOT NULL CHECK (keep_months BETWEEN 1 AND 1200),
  counted_from text NOT NULL,
  basis text NOT NULL,
  disposal_method text NOT NULL,
  setting_key text CHECK (setting_key IN ('retention.leads_months','retention.web_events_months')),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected','replaced')),
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('approved','replaced') OR approval_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_rule_in_force ON retention_rules (lower(record_type)) WHERE status = 'approved';
CREATE TABLE disposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id uuid NOT NULL REFERENCES retention_rules(id),
  description text NOT NULL,
  records_from date,
  records_to date NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected','done')),
  approval_id uuid REFERENCES approval_requests(id),
  done_on date,
  method text,
  witnessed_by text,
  done_by uuid REFERENCES users(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'done' OR (done_on IS NOT NULL AND method IS NOT NULL AND done_by IS NOT NULL)),
  CHECK (status NOT IN ('approved','done') OR approval_id IS NOT NULL)
);
`);
  for (const t of ['policies', 'quality_reviews', 'quality_actions', 'report_templates', 'regulatory_reports']) await knex.raw(`CREATE TRIGGER touch BEFORE UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION touch_updated_at()`);
  for (const t of ['policies', 'evidence_items', 'quality_reviews', 'quality_actions', 'regulatory_reports', 'retention_rules', 'disposals']) await knex.raw(`CREATE TRIGGER no_delete BEFORE DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION forbid_delete()`);
  await knex('roles').insert(ROLES.map(([code, name, description]) => ({ code, name, description, mfa_required: true })));
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await ungrant(knex, PERMISSIONS);
  const codes = ROLES.map(([c]) => c);
  await knex('role_permissions').whereIn('role_code', codes).del();
  await knex('user_roles').whereIn('role_code', codes).del();
  await knex('roles').whereIn('code', codes).del();
  await knex.raw(`DROP TABLE disposals, retention_rules, report_evidence, regulatory_reports, report_templates, outcome_courses, programme_outcomes, quality_action_updates, quality_actions, quality_reviews, evidence_items, policy_acknowledgements;
DROP VIEW policies_in_force;
DROP TABLE policy_versions, policies;
DROP FUNCTION policy_is_for, approved_report_is_fixed, approved_policy_is_fixed;`);
};
