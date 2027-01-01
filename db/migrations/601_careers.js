// Internships, employers, opportunities, events, alumni and controlled qualification checks (brief, section 16).
import { grant, ungrant } from '../permissions.js';

const ROLES = [['careers_officer', 'Careers officer', 'Internships, employers, careers events and alumni']];
const PERMISSIONS = {
  'careers.read': 'View employers, opportunities, events and alumni',
  'careers.manage': 'Manage employers, opportunities, events, careers support, alumni and outcome surveys',
  'placements.read': 'View student placements, logbooks and evaluations',
  'placements.manage': 'Arrange placements, check logbooks and close placements',
  'verifications.manage': 'Answer qualification checks from employers and institutions',
};
const GRANTS = {
  careers_officer: ['careers.read', 'careers.manage', 'placements.read', 'placements.manage', 'students.read', 'messages.send'],
  hod: ['careers.read', 'placements.read', 'placements.manage'],
  registrar: ['careers.read', 'placements.read', 'verifications.manage'],
  principal: ['careers.read', 'placements.read'],
  auditor: ['careers.read', 'placements.read'],
};
const CRITERIA = [['attendance', 'Attendance and punctuality'], ['quality', 'Quality of work'], ['skills', 'Practical skills'], ['teamwork', 'Working with others'], ['initiative', 'Initiative']];
const SETTINGS = [
  ['placement_letter.format', 'PLC-{YYYY}-{SEQ:5}', 'Placement introduction letter number format.'],
  ['verification_request.format', 'VRF-{YYYY}-{SEQ:5}', 'Qualification check reference format.'],
  ['alumni_gift.format', 'GFT-{YYYY}-{SEQ:5}', 'Alumni gift number format.'],
  ['placements.max_daily_hours', 12, 'Most hours a student may log for one placement day.'],
  ['placements.log_within_days', 14, 'Days after a placement day in which the student may still log it. null means no limit.'],
  ['placements.evaluation_criteria', CRITERIA.map(([key, label]) => ({ key, label })), 'What placements are rated on, each from 1 to 5: [{"key": "", "label": ""}].'],
  ['placements.evaluation_link_days', 30, 'Days an employer may use the link to evaluate a student.'],
  ['verifications.student_consent_days', 14, 'Days a graduate has to answer before staff may close a qualification check without them.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE employers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL UNIQUE,
  industry text,
  website text,
  address text,
  contact_name text,
  contact_email citext,
  contact_phone text,
  status text NOT NULL DEFAULT 'prospect' CHECK (status IN ('prospect','approved','suspended')),
  is_partner boolean NOT NULL DEFAULT false,
  agreement_file_id uuid REFERENCES files(id),
  agreement_ends_on date,
  notes text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employer_id uuid NOT NULL REFERENCES employers(id),
  kind text NOT NULL CHECK (kind IN ('internship','industrial_attachment','job','graduate_programme','volunteering')),
  title text NOT NULL,
  description text NOT NULL,
  requirements text,
  location text,
  terms text,
  positions int CHECK (positions > 0),
  audience text NOT NULL DEFAULT 'all' CHECK (audience IN ('students','alumni','all')),
  programme_ids uuid[] NOT NULL DEFAULT '{}',
  apply_url text,
  closes_on date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','closed')),
  published_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON opportunities (status, closes_on);

CREATE TABLE opportunity_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id),
  person_id uuid NOT NULL REFERENCES persons(id),
  statement text NOT NULL,
  cv_file_id uuid REFERENCES files(id),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','shortlisted','interview','offered','accepted','declined','rejected','withdrawn')),
  interview_at timestamptz,
  interview_place text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (opportunity_id, person_id),
  CHECK (status <> 'interview' OR interview_at IS NOT NULL)
);
CREATE INDEX ON opportunity_applications (person_id);
CREATE TABLE opportunity_application_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES opportunity_applications(id),
  status text NOT NULL,
  note text,
  by_user uuid REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON opportunity_application_events (application_id);

CREATE TABLE placements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  employer_id uuid NOT NULL REFERENCES employers(id),
  opportunity_id uuid REFERENCES opportunities(id),
  requirement_id uuid REFERENCES curriculum_requirements(id),
  role text NOT NULL,
  learning_objectives text NOT NULL,
  supervisor_name text NOT NULL,
  supervisor_title text,
  supervisor_email citext,
  supervisor_phone text,
  college_supervisor_id uuid REFERENCES users(id),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  hours_expected numeric(7,1) CHECK (hours_expected > 0),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed','ended_early','cancelled')),
  letter_number text UNIQUE,
  letter_issued_at timestamptz,
  closing_note text,
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  CHECK (status NOT IN ('ended_early','cancelled') OR closing_note IS NOT NULL)
);
CREATE INDEX ON placements (enrolment_id);
CREATE INDEX ON placements (employer_id);
CREATE INDEX ON placements (college_supervisor_id);

-- One line a day: attendance, hours and what was learned. Approved hours count towards the curriculum requirement.
CREATE TABLE placement_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  placement_id uuid NOT NULL REFERENCES placements(id),
  log_date date NOT NULL,
  attendance text NOT NULL CHECK (attendance IN ('present','absent','excused')),
  hours numeric(4,1) NOT NULL DEFAULT 0 CHECK (hours >= 0 AND hours <= 24),
  activities text,
  learning text,
  file_id uuid REFERENCES files(id),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','returned','approved')),
  review_note text,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  requirement_record_id uuid UNIQUE REFERENCES requirement_records(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (placement_id, log_date),
  CHECK ((attendance = 'present') = (hours > 0)),
  CHECK (attendance <> 'present' OR activities IS NOT NULL),
  CHECK (status = 'submitted' OR reviewed_by IS NOT NULL)
);

CREATE TABLE placement_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  placement_id uuid NOT NULL REFERENCES placements(id),
  source text NOT NULL CHECK (source IN ('employer','college','student')),
  ratings jsonb NOT NULL,
  average numeric(3,2) NOT NULL CHECK (average BETWEEN 1 AND 5),
  comments text,
  would_host_again boolean,
  given_by text NOT NULL,
  recorded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (placement_id, source)
);
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON placement_evaluations FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Only the hash is kept, so reading the database does not give working links.
CREATE TABLE placement_evaluation_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  placement_id uuid NOT NULL REFERENCES placements(id),
  token_hash char(64) NOT NULL UNIQUE,
  sent_to citext,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE career_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('career_fair','cv_workshop','employer_talk','entrepreneurship','alumni_event','other')),
  title text NOT NULL,
  description text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  place text,
  meeting_link text,
  campus_id uuid REFERENCES campuses(id),
  employer_id uuid REFERENCES employers(id),
  audience text NOT NULL DEFAULT 'all' CHECK (audience IN ('students','alumni','all')),
  capacity int CHECK (capacity > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','cancelled')),
  cancel_reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (place IS NOT NULL OR meeting_link IS NOT NULL)
);
CREATE TABLE career_event_bookings (
  event_id uuid NOT NULL REFERENCES career_events(id),
  person_id uuid NOT NULL REFERENCES persons(id),
  booked_at timestamptz NOT NULL DEFAULT now(),
  attended boolean,
  PRIMARY KEY (event_id, person_id)
);

CREATE TABLE career_support_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES persons(id),
  kind text NOT NULL CHECK (kind IN ('cv_review','career_advice','interview_practice','entrepreneurship')),
  details text NOT NULL,
  file_id uuid REFERENCES files(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','closed')),
  advisor_id uuid REFERENCES users(id),
  response text,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'answered' OR response IS NOT NULL)
);

CREATE TABLE alumni_profiles (
  person_id uuid PRIMARY KEY REFERENCES persons(id),
  headline text,
  employer_name text,
  job_title text,
  industry text,
  location text,
  linkedin_url text,
  bio text,
  in_directory boolean NOT NULL DEFAULT false,
  is_mentor boolean NOT NULL DEFAULT false,
  mentor_topics text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mentorships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mentor_id uuid NOT NULL REFERENCES persons(id),
  mentee_id uuid NOT NULL REFERENCES persons(id),
  goal text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','active','declined','ended')),
  reply text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz,
  CHECK (mentor_id <> mentee_id)
);
CREATE UNIQUE INDEX one_open_mentorship ON mentorships (mentor_id, mentee_id) WHERE status IN ('requested','active');

CREATE TABLE outcome_surveys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  finished_from date NOT NULL,
  finished_to date NOT NULL,
  opens_on date NOT NULL,
  closes_on date NOT NULL,
  questions jsonb NOT NULL DEFAULT '[]',
  invited_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (finished_to >= finished_from AND closes_on >= opens_on)
);
CREATE TABLE graduate_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  survey_id uuid NOT NULL REFERENCES outcome_surveys(id),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  outcome text NOT NULL CHECK (outcome IN ('employed','self_employed','further_study','employed_and_studying','looking_for_work','not_looking')),
  employer_name text,
  job_title text,
  related_to_study boolean,
  months_to_first_job int CHECK (months_to_first_job BETWEEN 0 AND 600),
  answers jsonb NOT NULL DEFAULT '{}',
  recorded_by uuid REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (survey_id, enrolment_id)
);

-- Gifts reach the ledger only after a second person confirms the money arrived.
CREATE TABLE alumni_gifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gift_number text NOT NULL UNIQUE,
  person_id uuid REFERENCES persons(id),
  donor_name text NOT NULL,
  purpose text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN ('cash','bank_transfer','card','mobile_money','cheque')),
  reference text NOT NULL,
  bank_account_id uuid REFERENCES bank_accounts(id),
  received_on date NOT NULL,
  is_anonymous boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','rejected')),
  recorded_by uuid NOT NULL REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  CHECK (verified_by IS NULL OR verified_by <> recorded_by),
  CHECK (status = 'pending' OR verified_by IS NOT NULL)
);

-- An employer asks, the graduate agrees, staff confirm. What is released is frozen with the answer.
CREATE TABLE verification_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  access_hash char(64) NOT NULL,
  organisation text NOT NULL,
  contact_name text NOT NULL,
  contact_email citext NOT NULL,
  purpose text NOT NULL,
  graduate_name text NOT NULL,
  document_serial text,
  programme_text text,
  finished_year int,
  enrolment_id uuid REFERENCES enrolments(id),
  document_id uuid REFERENCES academic_documents(id),
  consent text NOT NULL DEFAULT 'not_asked' CHECK (consent IN ('not_asked','asked','granted','refused')),
  consent_at timestamptz,
  asked_at timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','confirmed','not_confirmed')),
  released jsonb,
  staff_note text,
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'open' OR decided_by IS NOT NULL),
  CHECK (status <> 'confirmed' OR (enrolment_id IS NOT NULL AND consent = 'granted' AND released IS NOT NULL))
);
CREATE INDEX ON verification_requests (status, created_at);
`);
  for (const t of ['employers', 'opportunities', 'opportunity_applications', 'placements', 'placement_logs', 'career_events', 'alumni_profiles']) {
    await knex.raw(`CREATE TRIGGER touch BEFORE UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION touch_updated_at()`);
  }
  for (const t of ['placements', 'placement_logs', 'alumni_gifts', 'verification_requests', 'graduate_outcomes']) {
    await knex.raw(`CREATE TRIGGER no_delete BEFORE DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION forbid_delete()`);
  }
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
  await knex.raw(`DROP TABLE verification_requests, alumni_gifts, graduate_outcomes, outcome_surveys, mentorships, alumni_profiles, career_support_requests, career_event_bookings, career_events,
    placement_evaluation_links, placement_evaluations, placement_logs, placements, opportunity_application_events, opportunity_applications, opportunities, employers`);
};
