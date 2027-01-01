// Staff files, contracts, leave, onboarding and offboarding, performance reviews and expiry alerts.
// Staff data has its own tables and permissions. No role that reads student records gains any of them here.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'hr.read': 'View staff files, contracts and leave',
  'hr.manage': 'Manage staff files, contracts, leave records, checklists and reviews',
  'hr.documents': 'Open confidential staff documents',
  'hr.revoke_access': 'Remove a member of staff\'s access at once',
  'approve.contract': 'Approve staff contracts and engagement letters',
  'approve.leave': 'Approve leave',
  'approve.biography': 'Approve staff biographies for display',
};
const GRANTS = {
  super_admin: ['hr.revoke_access'],
  principal: ['hr.read', 'hr.revoke_access', 'approve.contract', 'approve.leave', 'approve.biography'],
  hr_officer: ['hr.read', 'hr.manage', 'hr.documents', 'hr.revoke_access', 'approve.leave', 'approve.biography'],
  hod: ['approve.leave', 'approve.biography'],
};
const SETTINGS = [
  ['contract.format', 'CON-{YYYY}-{SEQ:4}', 'Staff contract number format.'],
  ['leave.format', 'LV-{YYYY}-{SEQ:5}', 'Leave request number format.'],
  ['leave.working_days', [1, 2, 3, 4, 5], 'Weekdays counted as leave, 1 is Monday. Closed days of the campus are never counted.'],
  ['leave.minimum_notice_days', 0, 'Days of notice for leave types that need it. Sick leave is an example of one that does not.'],
  ['hr.expiry_alert_days', [60, 30, 7, 0], 'Days before a staff document, contract, licence or warranty ends on which an alert is sent.'],
  ['hr.onboarding_tasks', ['Signed contract on file', 'Identity and qualification documents checked', 'Emergency contact recorded', 'Account and role set up', 'Equipment issued', 'Policies explained'],
    'Starting checklist for new staff.'],
  ['hr.offboarding_tasks', ['Handover completed', 'College property returned', 'Final pay inputs sent to Finance', 'Exit conversation held'], 'Starting checklist for staff who leave.'],
  ['hr.review_criteria', [{ key: 'delivery', label: 'Quality of work' }, { key: 'reliability', label: 'Reliability and attendance' }, { key: 'teamwork', label: 'Working with others' }, { key: 'development', label: 'Professional development' }],
    'Criteria for new performance reviews, rated 1 to 5.'],
];
const TOUCHED = ['staff_contracts', 'leave_requests', 'staff_checklists', 'performance_reviews'];

export const up = async (knex) => {
  await knex.raw(`
ALTER TABLE staff_profiles
  ADD COLUMN campus_id uuid REFERENCES campuses(id),
  ADD COLUMN department_id uuid REFERENCES departments(id),
  ADD COLUMN line_manager_id uuid REFERENCES users(id),
  ADD COLUMN employment_type text CHECK (employment_type IN ('full_time','part_time','adjunct','volunteer','intern')),
  ADD COLUMN employment_status text NOT NULL DEFAULT 'active' CHECK (employment_status IN ('active','leaving','left')),
  ADD COLUMN left_on date,
  ADD COLUMN biography text,
  ADD COLUMN biography_approval_id uuid REFERENCES approval_requests(id),
  ADD CHECK (line_manager_id <> user_id),
  ADD CHECK ((biography IS NULL) = (biography_approval_id IS NULL)),
  ADD CHECK ((employment_status = 'left') = (left_on IS NOT NULL));
CREATE INDEX ON staff_profiles (campus_id, department_id);
-- Every staff account has a staff file.
INSERT INTO staff_profiles (user_id) SELECT id FROM users WHERE portal_role IN ('super_admin','admin','lecturer') ON CONFLICT DO NOTHING;
CREATE FUNCTION staff_file_for_staff() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO staff_profiles (user_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER staff_file AFTER INSERT ON users FOR EACH ROW WHEN (NEW.portal_role IN ('super_admin','admin','lecturer')) EXECUTE FUNCTION staff_file_for_staff();

-- Someone who has left gets back in only after HR starts onboarding them again.
CREATE FUNCTION left_staff_stay_out() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM staff_profiles WHERE user_id = NEW.id AND employment_status = 'left') THEN
    RAISE EXCEPTION 'This person has left the College. Start onboarding them again first' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER left_staff BEFORE UPDATE ON users FOR EACH ROW WHEN (NEW.status = 'active' AND OLD.status <> 'active') EXECUTE FUNCTION left_staff_stay_out();

CREATE TABLE staff_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  reason text NOT NULL,
  roles_revoked text[] NOT NULL DEFAULT '{}',
  moved_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON staff_moves (user_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON staff_moves FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Withdrawn, never deleted, so that what was relied on at the time can still be shown.
CREATE TABLE staff_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('identity','credential','licence','work_permit','contract','medical','reference','disciplinary','other')),
  title text NOT NULL,
  file_id uuid NOT NULL REFERENCES files(id),
  issued_on date,
  expires_on date,
  uploaded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_by uuid REFERENCES users(id),
  CHECK (expires_on > issued_on)
);
CREATE INDEX ON staff_documents (user_id);
CREATE INDEX ON staff_documents (expires_on) WHERE withdrawn_at IS NULL;

CREATE TABLE staff_background (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('qualification','experience','development')),
  title text NOT NULL,
  organisation text NOT NULL,
  detail text,
  started_on date,
  ended_on date,
  hours numeric(6,1) CHECK (hours > 0),
  document_id uuid REFERENCES staff_documents(id),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ended_on >= started_on),
  CHECK ((verified_by IS NULL) = (verified_at IS NULL)),
  CONSTRAINT verified_by_someone_else CHECK (verified_by <> user_id)
);
CREATE INDEX ON staff_background (user_id, kind);

CREATE TABLE staff_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_number text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('contract','engagement_letter')),
  position text NOT NULL,
  employment_type text NOT NULL CHECK (employment_type IN ('full_time','part_time','adjunct','volunteer','intern')),
  starts_on date NOT NULL,
  ends_on date,
  pay_basis text NOT NULL CHECK (pay_basis IN ('monthly','hourly','fixed_sum','unpaid')),
  pay_amount numeric(14,2) CHECK (pay_amount > 0),
  weekly_hours numeric(5,1) CHECK (weekly_hours > 0),
  terms text,
  file_id uuid REFERENCES files(id),
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','cancelled','ended')),
  approval_id uuid REFERENCES approval_requests(id),
  accepted_at timestamptz,
  ended_on date,
  end_reason text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  CHECK ((pay_basis = 'unpaid') = (pay_amount IS NULL)),
  CHECK (status NOT IN ('approved','ended') OR approval_id IS NOT NULL),
  CHECK ((status = 'ended') = (ended_on IS NOT NULL)),
  CONSTRAINT one_contract_at_a_time EXCLUDE USING gist (user_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&)
    WHERE (kind = 'contract' AND status IN ('awaiting_approval','approved'))
);
CREATE INDEX ON staff_contracts (user_id);
CREATE TRIGGER fixed BEFORE UPDATE ON staff_contracts FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id', 'accepted_at', 'ended_on', 'end_reason', 'updated_at');
CREATE TRIGGER no_delete BEFORE DELETE ON staff_contracts FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE leave_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL UNIQUE,
  days_per_year numeric(5,1) CHECK (days_per_year >= 0),
  is_paid boolean NOT NULL DEFAULT true,
  needs_document boolean NOT NULL DEFAULT false,
  needs_notice boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true
);
COMMENT ON COLUMN leave_types.days_per_year IS 'Null means the College has not set an entitlement, so no balance is checked.';
CREATE TABLE leave_entitlements (
  user_id uuid NOT NULL REFERENCES users(id),
  leave_type_id uuid NOT NULL REFERENCES leave_types(id),
  year int NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  days numeric(5,1) NOT NULL CHECK (days >= 0),
  note text,
  set_by uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (user_id, leave_type_id, year)
);
CREATE TABLE leave_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  leave_number text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id),
  leave_type_id uuid NOT NULL REFERENCES leave_types(id),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  half_day text CHECK (half_day IN ('morning','afternoon')),
  days numeric(5,1) NOT NULL CHECK (days > 0),
  reason text,
  cover_note text,
  file_id uuid REFERENCES files(id),
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','cancelled')),
  approval_id uuid REFERENCES approval_requests(id),
  absence_id uuid REFERENCES lecturer_absences(id) ON DELETE SET NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  CHECK (half_day IS NULL OR starts_on = ends_on),
  CHECK (date_part('year', starts_on) = date_part('year', ends_on)),
  CHECK (status <> 'approved' OR approval_id IS NOT NULL),
  CONSTRAINT leave_does_not_overlap EXCLUDE USING gist (user_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&) WHERE (status IN ('awaiting_approval','approved'))
);
CREATE TRIGGER no_delete BEFORE DELETE ON leave_requests FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE staff_checklists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('onboarding','offboarding')),
  last_working_day date,
  reason text,
  access_ended_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'offboarding') = (last_working_day IS NOT NULL)),
  CHECK (kind <> 'offboarding' OR completed_at IS NULL OR access_ended_at IS NOT NULL)
);
CREATE UNIQUE INDEX one_open_checklist ON staff_checklists (user_id) WHERE completed_at IS NULL AND cancelled_at IS NULL;
CREATE TABLE staff_checklist_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  checklist_id uuid NOT NULL REFERENCES staff_checklists(id),
  position int NOT NULL,
  title text NOT NULL,
  assigned_to uuid REFERENCES users(id),
  due_on date,
  outcome text CHECK (outcome IN ('done','not_needed')),
  note text,
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  CHECK ((outcome IS NULL) = (closed_at IS NULL)),
  CHECK (outcome <> 'not_needed' OR note IS NOT NULL)
);
CREATE INDEX ON staff_checklist_tasks (checklist_id);
CREATE INDEX ON staff_checklist_tasks (assigned_to) WHERE outcome IS NULL;

CREATE TABLE performance_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL,
  period_from date NOT NULL,
  period_to date NOT NULL,
  criteria jsonb NOT NULL CHECK (jsonb_typeof(criteria) = 'array'),
  self_assessment text,
  ratings jsonb,
  strengths text,
  improvements text,
  goals jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(goals) = 'array'),
  staff_response text,
  status text NOT NULL DEFAULT 'self_assessment' CHECK (status IN ('self_assessment','with_reviewer','shared','acknowledged','cancelled')),
  shared_at timestamptz,
  acknowledged_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_to > period_from),
  CONSTRAINT reviewed_by_someone_else CHECK (reviewer_id <> user_id),
  CHECK (status NOT IN ('shared','acknowledged') OR (ratings IS NOT NULL AND shared_at IS NOT NULL))
);
CREATE INDEX ON performance_reviews (user_id);
CREATE INDEX ON performance_reviews (reviewer_id);
CREATE TRIGGER final BEFORE UPDATE ON performance_reviews FOR EACH ROW WHEN (OLD.status IN ('acknowledged','cancelled')) EXECUTE FUNCTION forbid_change();
CREATE TRIGGER shared BEFORE UPDATE ON performance_reviews FOR EACH ROW WHEN (OLD.status = 'shared') EXECUTE FUNCTION only_these_change('status', 'staff_response', 'acknowledged_at', 'updated_at');

-- One row per reminder that went out, so a job that runs every few minutes sends each one once.
CREATE TABLE reminders_sent (
  kind text NOT NULL,
  entity_id uuid NOT NULL,
  occasion text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, entity_id, occasion)
);

${TOUCHED.map((t) => `CREATE TRIGGER touch BEFORE UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION touch_updated_at();`).join('\n')}

-- Figures for dashboards. They hold no names, pay or leave types.
CREATE VIEW report_staff AS
  SELECT campus_id, department_id, employment_type, employment_status, count(*) AS staff FROM staff_profiles GROUP BY 1, 2, 3, 4;
CREATE VIEW report_contracts AS
  SELECT s.campus_id, s.department_id, c.kind, c.status, c.ends_on, count(*) AS contracts
    FROM staff_contracts c JOIN staff_profiles s ON s.user_id = c.user_id GROUP BY 1, 2, 3, 4, 5;
CREATE VIEW report_leave AS
  SELECT s.campus_id, s.department_id, date_trunc('month', l.starts_on)::date AS month, count(*) AS requests, sum(l.days) AS days
    FROM leave_requests l JOIN staff_profiles s ON s.user_id = l.user_id WHERE l.status = 'approved' GROUP BY 1, 2, 3;
`);
  // Names only. The College sets the days, and must check them against Sierra Leone employment law.
  await knex('leave_types').insert([
    { name: 'Annual leave' }, { name: 'Sick leave', needs_notice: false }, { name: 'Maternity leave' }, { name: 'Paternity leave' },
    { name: 'Compassionate leave', needs_notice: false }, { name: 'Study leave' }, { name: 'Unpaid leave', is_paid: false },
  ]);
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP VIEW report_leave, report_contracts, report_staff;
DROP TABLE reminders_sent, performance_reviews, staff_checklist_tasks, staff_checklists, leave_requests, leave_entitlements, leave_types, staff_contracts, staff_background, staff_documents, staff_moves;
DROP TRIGGER staff_file ON users;
DROP TRIGGER left_staff ON users;
DROP FUNCTION staff_file_for_staff, left_staff_stay_out;
ALTER TABLE staff_profiles DROP COLUMN campus_id, DROP COLUMN department_id, DROP COLUMN line_manager_id, DROP COLUMN employment_type, DROP COLUMN employment_status,
  DROP COLUMN left_on, DROP COLUMN biography, DROP COLUMN biography_approval_id;
`);
};
