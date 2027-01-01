// Classes, teaching, results, fees and payroll: the template's original modules.
const PERMISSIONS = {
  'classes.manage': 'Manage class groups, subjects and who teaches them',
  'classes.read': 'View any class and its students',
  'attendance.mark': 'Mark attendance for any class',
  'attendance.correct': 'Correct a saved attendance register',
  'results.enter': 'Enter marks for any subject',
  'results.publish': 'Publish results entered by someone else',
  'approve.result_change': 'Approve a change to a published result',
  'staff.manage': 'Manage lecturer profiles and staff attendance',
  'fees.read': 'View student fees and payments',
  'fees.manage': 'Manage fee items, fee structures, bank accounts and invoices',
  'fees.record_payment': 'Record student fee payments',
  'approve.payment_reversal': 'Approve the reversal of a payment',
  'payroll.manage': 'Prepare salary records',
  'payroll.pay': 'Mark salaries prepared by someone else as paid',
};
const GRANTS = {
  super_admin: ['classes.manage', 'classes.read', 'staff.manage'],
  principal: ['classes.read', 'results.publish', 'approve.result_change', 'fees.read', 'approve.payment_reversal', 'payroll.pay'],
  registrar: ['classes.manage', 'classes.read', 'attendance.mark', 'attendance.correct'],
  hod: ['classes.manage', 'classes.read', 'attendance.mark', 'attendance.correct', 'results.enter', 'results.publish'],
  examinations_officer: ['classes.read', 'results.enter', 'results.publish', 'approve.result_change'],
  finance_manager: ['classes.read', 'fees.read', 'fees.manage', 'fees.record_payment', 'approve.payment_reversal', 'payroll.manage', 'payroll.pay'],
  cashier: ['fees.read', 'fees.record_payment'],
  hr_officer: ['staff.manage', 'payroll.manage'],
  auditor: ['classes.read', 'fees.read'],
};
const SETTINGS = [
  ['results.grade_scale', [[70, 'A'], [60, 'B'], [50, 'C'], [40, 'D'], [0, 'F']], 'Lowest percentage for each grade, highest first. Management must approve it.'],
  ['attendance.exam_threshold', 75, 'Attendance percentage needed for exam eligibility.'],
  ['invoice.format', 'INV-{YYYY}-{SEQ:6}', 'Student invoice number format.'],
  ['receipt.format', 'RCT-{YYYY}-{SEQ:6}', 'Payment receipt number format.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE staff_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  employee_id text UNIQUE,
  department text,
  position text,
  date_of_joining date,
  marital_status text,
  blood_group text
);

CREATE TABLE student_profiles (
  student_id uuid PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
  date_of_admission date,
  blood_group text,
  religion text,
  orphan_status text,
  previous_school text,
  family_type text,
  medical_info text,
  guardian jsonb
);

-- A teaching group. Linking it to a cohort lets campus and programme limits on roles apply to it.
CREATE TABLE class_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL UNIQUE CHECK (btrim(name) <> ''),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  cohort_id uuid REFERENCES cohorts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON class_groups (lecturer_id);

CREATE TABLE class_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES class_groups(id),
  student_id uuid NOT NULL REFERENCES students(id),
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz
);
CREATE UNIQUE INDEX one_membership ON class_members (class_id, student_id) WHERE left_at IS NULL;
CREATE INDEX ON class_members (student_id);

CREATE TABLE subjects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES class_groups(id),
  name citext NOT NULL CHECK (btrim(name) <> ''),
  code citext,
  lecturer_id uuid REFERENCES users(id),
  total_marks numeric(6,2) NOT NULL DEFAULT 100 CHECK (total_marks > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (class_id, name),
  UNIQUE (class_id, code),
  UNIQUE (id, class_id)
);
CREATE INDEX ON subjects (lecturer_id);

CREATE TABLE attendance_registers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES class_groups(id),
  subject_id uuid,
  date date NOT NULL,
  marked_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (subject_id, class_id) REFERENCES subjects(id, class_id)
);
CREATE UNIQUE INDEX one_register ON attendance_registers (class_id, coalesce(subject_id, '00000000-0000-0000-0000-000000000000'), date);
CREATE TRIGGER no_delete BEFORE DELETE ON attendance_registers FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE attendance_records (
  register_id uuid NOT NULL REFERENCES attendance_registers(id),
  student_id uuid NOT NULL REFERENCES students(id),
  status text NOT NULL CHECK (status IN ('present','absent','late','excused','online')),
  PRIMARY KEY (register_id, student_id)
);
CREATE INDEX ON attendance_records (student_id);
CREATE TRIGGER no_delete BEFORE DELETE ON attendance_records FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE staff_attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  date date NOT NULL,
  status text NOT NULL CHECK (status IN ('present','absent','leave')),
  marked_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, date)
);

CREATE TABLE assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  lecturer_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL,
  description text,
  due_date timestamptz NOT NULL,
  total_marks numeric(6,2) NOT NULL DEFAULT 100 CHECK (total_marks > 0),
  attachment_url text,
  attachment_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON assignments (subject_id);

CREATE TABLE submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL REFERENCES assignments(id),
  student_id uuid NOT NULL REFERENCES students(id),
  file_url text,
  content text,
  score numeric(6,2) CHECK (score >= 0),
  feedback text,
  graded_by uuid REFERENCES users(id),
  graded_at timestamptz,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assignment_id, student_id),
  CHECK (file_url IS NOT NULL OR content IS NOT NULL)
);

CREATE TABLE results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id),
  subject_id uuid NOT NULL,
  class_id uuid NOT NULL,
  term_id uuid REFERENCES academic_terms(id),
  marks_obtained numeric(6,2) NOT NULL CHECK (marks_obtained >= 0),
  grade text NOT NULL,
  entered_by uuid NOT NULL REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  change_approval_id uuid REFERENCES approval_requests(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (subject_id, class_id) REFERENCES subjects(id, class_id),
  CONSTRAINT result_needs_second_person CHECK (published_by <> entered_by),
  CHECK ((published_by IS NULL) = (published_at IS NULL))
);
CREATE UNIQUE INDEX one_result ON results (student_id, subject_id, coalesce(term_id, '00000000-0000-0000-0000-000000000000'));
CREATE INDEX ON results (class_id);
CREATE FUNCTION published_result_is_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL AND (NEW.published_at IS NULL OR (NEW.marks_obtained, NEW.grade) IS DISTINCT FROM (OLD.marks_obtained, OLD.grade))
     AND NEW.change_approval_id IS NOT DISTINCT FROM OLD.change_approval_id THEN
    RAISE EXCEPTION 'A published result can only change through an approval' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER locked BEFORE UPDATE ON results FOR EACH ROW EXECUTE FUNCTION published_result_is_locked();
CREATE TRIGGER no_delete BEFORE DELETE ON results FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE fee_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title citext NOT NULL UNIQUE,
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE class_fees (
  class_id uuid NOT NULL REFERENCES class_groups(id),
  fee_item_id uuid NOT NULL REFERENCES fee_items(id),
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (class_id, fee_item_id)
);
CREATE TABLE fee_structures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL CHECK (category IN ('all','class','student')),
  class_id uuid REFERENCES class_groups(id),
  student_id uuid REFERENCES students(id),
  particulars jsonb NOT NULL CHECK (jsonb_typeof(particulars) = 'array'),
  total_amount numeric(14,2) NOT NULL CHECK (total_amount >= 0),
  created_by uuid REFERENCES users(id),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((category = 'class') = (class_id IS NOT NULL) AND (category = 'student') = (student_id IS NOT NULL))
);

-- What a student owes. Fixed once issued: later changes to fee items or structures do not reach it.
CREATE TABLE student_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number text NOT NULL UNIQUE,
  student_id uuid NOT NULL REFERENCES students(id),
  class_id uuid REFERENCES class_groups(id),
  fee_structure_id uuid REFERENCES fee_structures(id),
  term_id uuid REFERENCES academic_terms(id),
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  total_amount numeric(14,2) NOT NULL CHECK (total_amount > 0),
  currency char(3) NOT NULL DEFAULT 'SLE',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX billed_once ON student_invoices
  (student_id, coalesce(fee_structure_id, class_id), coalesce(term_id, '00000000-0000-0000-0000-000000000000'));
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON student_invoices FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A reversal is a second row with a negative amount, so the original always stays visible.
CREATE TABLE fee_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_number text NOT NULL UNIQUE,
  invoice_id uuid NOT NULL REFERENCES student_invoices(id),
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  method text NOT NULL CHECK (method IN ('cash','bank_transfer','card','mobile_money','cheque')),
  reference text,
  notes text,
  reverses_id uuid UNIQUE REFERENCES fee_payments(id),
  approval_id uuid REFERENCES approval_requests(id),
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((amount < 0) = (reverses_id IS NOT NULL) AND (reverses_id IS NULL) = (approval_id IS NULL))
);
CREATE INDEX ON fee_payments (invoice_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON fee_payments FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_name text NOT NULL,
  bank_address text NOT NULL,
  bank_no text NOT NULL UNIQUE,
  bank_logo text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  account_holder_name text,
  routing_number text,
  swift_code text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE salaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('lecturer','admin')),
  salary_month text NOT NULL CHECK (salary_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  date date NOT NULL,
  salary numeric(14,2) NOT NULL CHECK (salary >= 0),
  bonus numeric(14,2) NOT NULL DEFAULT 0 CHECK (bonus >= 0),
  deduction numeric(14,2) NOT NULL DEFAULT 0 CHECK (deduction >= 0),
  total_amount numeric(14,2) NOT NULL GENERATED ALWAYS AS (salary + bonus - deduction) STORED CHECK (total_amount >= 0),
  remarks text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','cancelled')),
  prepared_by uuid NOT NULL REFERENCES users(id),
  paid_by uuid REFERENCES users(id),
  paid_date timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salary_needs_second_person CHECK (paid_by <> prepared_by),
  CHECK ((status = 'paid') = (paid_by IS NOT NULL))
);
CREATE UNIQUE INDEX one_salary_a_month ON salaries (user_id, salary_month) WHERE status <> 'cancelled';
CREATE FUNCTION settled_salary_is_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' THEN RAISE EXCEPTION 'Only a pending salary can change' USING ERRCODE = 'restrict_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER locked BEFORE UPDATE ON salaries FOR EACH ROW EXECUTE FUNCTION settled_salary_is_locked();
CREATE TRIGGER no_delete BEFORE DELETE ON salaries FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE themes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  "primary" text NOT NULL DEFAULT '#007bff',
  secondary text NOT NULL DEFAULT '#6c757d',
  accent text NOT NULL DEFAULT '#ffc107',
  success text NOT NULL DEFAULT '#28a745',
  danger text NOT NULL DEFAULT '#dc3545',
  warning text NOT NULL DEFAULT '#ffc107',
  info text NOT NULL DEFAULT '#17a2b8',
  dark text NOT NULL DEFAULT '#343a40',
  light text NOT NULL DEFAULT '#f8f9fa',
  font_family text NOT NULL DEFAULT 'Segoe UI, Tahoma, Geneva, Verdana, sans-serif',
  font_size int NOT NULL DEFAULT 14 CHECK (font_size BETWEEN 10 AND 20),
  logo text,
  favicon text,
  background_image text,
  is_active boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_active_theme ON themes (is_active) WHERE is_active;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['class_groups','subjects','assignments','submissions','results','fee_structures','bank_accounts','salaries','themes'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
  END LOOP;
END $$;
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
DROP TABLE themes, salaries, bank_accounts, fee_payments, student_invoices, fee_structures, class_fees, fee_items, results, submissions, assignments,
  staff_attendance, attendance_records, attendance_registers, subjects, class_members, class_groups, student_profiles, staff_profiles;
DROP FUNCTION settled_salary_is_locked, published_result_is_locked;
`);
};
