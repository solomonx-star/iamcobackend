// Approved fee schedules, instalments, credits, refunds, holds and scholarships. Extends the invoices and receipts of 006.
const FEE_TYPES = [
  ['application', 'Application fee', 'application_income'], ['registration', 'Registration fee', 'registration_income'],
  ['tuition', 'Tuition, course or module fee', 'fee_income'], ['exam', 'Examination or resit fee', 'exam_income'],
  ['id_card', 'ID card', 'id_card_income'], ['materials', 'Laboratory and materials', 'materials_income'],
  ['penalty', 'Late payment penalty', 'penalty_income'], ['other', 'Other approved service', 'other_income'],
];
const PERMISSIONS = {
  'fees.adjust': 'Request credits, discounts, payment plans, refunds and holds',
  'approve.fee_schedule': 'Approve fee schedules prepared by someone else',
  'approve.fee_adjustment': 'Approve credits, discounts, write-offs, payment plans and holds',
  'approve.refund': 'Approve refunds',
  'scholarships.manage': 'Manage sponsors and scholarship schemes, and propose awards',
  'scholarships.review': 'Score scholarship applications and read their supporting evidence',
  'approve.scholarship': 'Approve scholarship awards',
};
const GRANTS = {
  principal: ['approve.fee_schedule', 'approve.fee_adjustment', 'approve.refund', 'scholarships.review', 'approve.scholarship'],
  finance_manager: ['fees.adjust', 'approve.fee_schedule', 'approve.fee_adjustment', 'approve.refund', 'scholarships.manage', 'scholarships.review'],
  registrar: ['scholarships.review'],
};
const SETTINGS = [
  ['credit_note.format', 'CRN-{YYYY}-{SEQ:6}', 'Credit note number format.'],
  ['refund.format', 'RFD-{YYYY}-{SEQ:6}', 'Refund number format.'],
  ['award_letter.format', 'AWD-{YYYY}-{SEQ:5}', 'Scholarship award letter number format.'],
  ['fees.student_categories', ['standard'], 'Student categories that fee schedules can price differently.'],
  ['fees.invoice_due_days', 30, 'Days until an invoice is due when its fee schedule gives no dates.'],
  ['fees.reminder_days_before', 7, 'Days before a due date that a reminder is sent. An overdue notice follows once the date has passed.'],
  ['fees.late_penalty', null, 'null means no penalty. Otherwise { "type": "fixed" or "percent", "value": number, "graceDays": number }. Needs an approved College policy.'],
  ['fees.hold_policy', null, 'null means no holds. Otherwise { "services": ["transcript", ...] } lists what a hold may cover. Needs an approved College policy.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE fee_types (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,40}$'),
  name text NOT NULL,
  income_account_id uuid NOT NULL REFERENCES ledger_accounts(id),
  is_active boolean NOT NULL DEFAULT true
);

-- A 'schedule' is the approved kind of fee structure. The template's kinds (all, class, student) stay as they were.
ALTER TABLE fee_structures DROP CONSTRAINT fee_structures_category_check,
  ADD CONSTRAINT fee_structures_category_check CHECK (category IN ('all','class','student','schedule')),
  ADD COLUMN name text,
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','submitted','active','retired')),
  ADD COLUMN programme_id uuid REFERENCES programmes(id),
  ADD COLUMN intake_id uuid REFERENCES intakes(id),
  ADD COLUMN campus_id uuid REFERENCES campuses(id),
  ADD COLUMN course_id uuid REFERENCES courses(id),
  ADD COLUMN academic_year_id uuid REFERENCES academic_years(id),
  ADD COLUMN student_category text,
  ADD COLUMN instalments jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(instalments) = 'array'),
  ADD COLUMN approval_id uuid REFERENCES approval_requests(id),
  ADD CHECK (category <> 'schedule' OR (name IS NOT NULL AND (status NOT IN ('active','retired') OR approval_id IS NOT NULL)));
CREATE TRIGGER schedule_frozen BEFORE UPDATE ON fee_structures FOR EACH ROW WHEN (OLD.category = 'schedule' AND OLD.status <> 'draft')
  EXECUTE FUNCTION only_these_change('status', 'approval_id', 'archived_at', 'updated_at');

CREATE TABLE student_finance_profiles (
  student_id uuid PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
  category text NOT NULL DEFAULT 'standard',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Where the student was when billed, so reports do not move when the student does.
ALTER TABLE student_invoices
  ADD COLUMN kind text NOT NULL DEFAULT 'fees' CHECK (kind IN ('fees','penalty','other')),
  ADD COLUMN note text,
  ADD COLUMN enrolment_id uuid REFERENCES enrolments(id),
  ADD COLUMN campus_id uuid REFERENCES campuses(id),
  ADD COLUMN programme_id uuid REFERENCES programmes(id),
  ADD COLUMN intake_id uuid REFERENCES intakes(id),
  ADD COLUMN course_id uuid REFERENCES courses(id),
  ADD COLUMN academic_year_id uuid REFERENCES academic_years(id);
CREATE INDEX ON student_invoices (student_id);

CREATE TABLE payment_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES student_invoices(id),
  kind text NOT NULL CHECK (kind IN ('standard','agreed')),
  settled_before numeric(14,2) NOT NULL DEFAULT 0,
  approval_id uuid REFERENCES approval_requests(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  CHECK (kind = 'standard' OR approval_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_current_plan ON payment_plans (invoice_id) WHERE superseded_at IS NULL;
CREATE TABLE plan_instalments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES payment_plans(id),
  seq int NOT NULL CHECK (seq > 0),
  label text,
  due_on date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  UNIQUE (plan_id, seq)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON plan_instalments FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER posted BEFORE UPDATE ON payment_plans FOR EACH ROW EXECUTE FUNCTION only_these_change('superseded_at');
CREATE TRIGGER no_delete BEFORE DELETE ON payment_plans FOR EACH ROW EXECUTE FUNCTION forbid_delete();

ALTER TABLE student_invoices ADD COLUMN penalty_for_id uuid UNIQUE REFERENCES plan_instalments(id);

INSERT INTO payment_plans (invoice_id, kind) SELECT id, 'standard' FROM student_invoices;
INSERT INTO plan_instalments (plan_id, seq, due_on, amount)
  SELECT p.id, 1, i.created_at::date, i.total_amount FROM payment_plans p JOIN student_invoices i ON i.id = p.invoice_id;

CREATE TABLE sponsors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL UNIQUE,
  contact_name text,
  email text,
  phone text,
  address text,
  reporting_obligations text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scholarship_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  sponsor_id uuid REFERENCES sponsors(id),
  award_type text NOT NULL CHECK (award_type IN ('percentage','fixed')),
  award_value numeric(14,2) NOT NULL CHECK (award_value > 0),
  covered_fee_types text[] NOT NULL DEFAULT '{}',
  can_combine boolean NOT NULL DEFAULT false,
  academic_year_id uuid REFERENCES academic_years(id),
  programme_ids uuid[] NOT NULL DEFAULT '{}',
  eligibility text NOT NULL,
  documents jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(documents) = 'array'),
  rubric jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(rubric) = 'array'),
  panel_size int NOT NULL DEFAULT 2 CHECK (panel_size > 0),
  funding_limit numeric(14,2) CHECK (funding_limit > 0),
  max_awards int CHECK (max_awards > 0),
  renewal_conditions text,
  opens_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','closed')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (closes_at > opens_at),
  CHECK (award_type = 'fixed' OR award_value <= 100)
);
-- Applicants relied on the terms once a scheme opened.
CREATE TRIGGER frozen BEFORE UPDATE ON scholarship_schemes FOR EACH ROW WHEN (OLD.status <> 'draft')
  EXECUTE FUNCTION only_these_change('status', 'closes_at', 'funding_limit', 'max_awards');

CREATE TABLE sponsor_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sponsor_id uuid NOT NULL REFERENCES sponsors(id),
  scheme_id uuid REFERENCES scholarship_schemes(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN ('cash','bank_transfer','card','mobile_money','cheque')),
  reference text NOT NULL,
  bank_account_id uuid REFERENCES bank_accounts(id),
  received_on date NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','rejected')),
  recorded_by uuid NOT NULL REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  CHECK (verified_by <> recorded_by),
  CHECK ((status = 'pending') = (verified_by IS NULL))
);
CREATE UNIQUE INDEX sponsor_payment_once ON sponsor_payments (method, lower(reference)) WHERE status <> 'rejected';
CREATE TRIGGER pending_only BEFORE UPDATE ON sponsor_payments FOR EACH ROW WHEN (OLD.status = 'pending') EXECUTE FUNCTION only_these_change('status', 'verified_by', 'verified_at');
CREATE TRIGGER posted BEFORE UPDATE ON sponsor_payments FOR EACH ROW WHEN (OLD.status <> 'pending') EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON sponsor_payments FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE scholarship_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scheme_id uuid NOT NULL REFERENCES scholarship_schemes(id),
  student_id uuid NOT NULL REFERENCES students(id),
  statement text NOT NULL,
  circumstances text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','shortlisted','proposed','awarded','declined','withdrawn')),
  eligibility_confirmed_by uuid REFERENCES users(id),
  decision_note text,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scheme_id, student_id)
);
CREATE TABLE scholarship_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES scholarship_applications(id),
  doc_type text NOT NULL,
  file_id uuid NOT NULL REFERENCES files(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_id, doc_type)
);
CREATE TABLE scholarship_scores (
  application_id uuid NOT NULL REFERENCES scholarship_applications(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  scores jsonb NOT NULL,
  total numeric(8,2) NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, reviewer_id)
);
CREATE TABLE scholarship_awards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scheme_id uuid NOT NULL REFERENCES scholarship_schemes(id),
  application_id uuid REFERENCES scholarship_applications(id),
  student_id uuid NOT NULL REFERENCES students(id),
  award_type text NOT NULL CHECK (award_type IN ('percentage','fixed')),
  award_value numeric(14,2) NOT NULL CHECK (award_value > 0),
  academic_year_id uuid REFERENCES academic_years(id),
  renews_id uuid REFERENCES scholarship_awards(id),
  letter_number text UNIQUE,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','active','ended','rejected')),
  end_reason text,
  approval_id uuid REFERENCES approval_requests(id),
  proposed_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('proposed','rejected') OR (approval_id IS NOT NULL AND letter_number IS NOT NULL)),
  CHECK (award_type = 'fixed' OR award_value <= 100)
);
CREATE UNIQUE INDEX one_live_award ON scholarship_awards (scheme_id, student_id, coalesce(academic_year_id, '00000000-0000-0000-0000-000000000000')) WHERE status IN ('proposed','active');
CREATE INDEX ON scholarship_awards (student_id);
CREATE TRIGGER posted BEFORE UPDATE ON scholarship_awards FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'end_reason', 'approval_id', 'letter_number');
CREATE TRIGGER no_delete BEFORE DELETE ON scholarship_awards FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- Anything other than money that lowers what a student owes. A reversal is a second, negative row.
CREATE TABLE student_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_number text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('credit_note','discount','waiver','write_off','scholarship')),
  student_id uuid NOT NULL REFERENCES students(id),
  invoice_id uuid NOT NULL REFERENCES student_invoices(id),
  award_id uuid REFERENCES scholarship_awards(id),
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  breakdown jsonb NOT NULL CHECK (jsonb_typeof(breakdown) = 'array'),
  reason text NOT NULL,
  reverses_id uuid UNIQUE REFERENCES student_credits(id),
  approval_id uuid NOT NULL REFERENCES approval_requests(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((amount < 0) = (reverses_id IS NOT NULL)),
  CHECK ((kind = 'scholarship') = (award_id IS NOT NULL))
);
CREATE INDEX ON student_credits (invoice_id);
CREATE INDEX ON student_credits (student_id);
CREATE INDEX ON student_credits (award_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON student_credits FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A receipt belongs to a student or an application. Which invoices it settles is in payment_allocations.
ALTER TABLE fee_payments DISABLE TRIGGER append_only;
ALTER TABLE fee_payments ADD COLUMN student_id uuid REFERENCES students(id), ADD COLUMN application_id uuid REFERENCES applications(id),
  ALTER COLUMN invoice_id DROP NOT NULL, ALTER COLUMN recorded_by DROP NOT NULL;
UPDATE fee_payments f SET student_id = i.student_id FROM student_invoices i WHERE i.id = f.invoice_id;
ALTER TABLE fee_payments ADD CHECK (num_nonnulls(student_id, application_id) = 1);
ALTER TABLE fee_payments ENABLE TRIGGER append_only;
CREATE INDEX ON fee_payments (student_id);
CREATE INDEX ON fee_payments (application_id);

CREATE TABLE payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES student_invoices(id),
  fee_payment_id uuid REFERENCES fee_payments(id),
  credit_id uuid REFERENCES student_credits(id),
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(fee_payment_id, credit_id) = 1)
);
CREATE INDEX ON payment_allocations (invoice_id);
CREATE INDEX ON payment_allocations (fee_payment_id);
CREATE INDEX ON payment_allocations (credit_id);
INSERT INTO payment_allocations (invoice_id, fee_payment_id, amount, created_by, created_at)
  SELECT invoice_id, coalesce(reverses_id, id), amount, recorded_by, created_at FROM fee_payments;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON payment_allocations FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION allocations_within_limits() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE used numeric; cap numeric;
BEGIN
  SELECT coalesce(sum(amount), 0) INTO used FROM payment_allocations WHERE invoice_id = NEW.invoice_id;
  SELECT total_amount INTO cap FROM student_invoices WHERE id = NEW.invoice_id;
  IF used < 0 OR used > cap THEN RAISE EXCEPTION 'An invoice cannot be settled beyond its total' USING ERRCODE = 'restrict_violation'; END IF;
  SELECT coalesce(sum(amount), 0) INTO used FROM payment_allocations WHERE fee_payment_id = NEW.fee_payment_id OR credit_id = NEW.credit_id;
  SELECT amount INTO cap FROM (SELECT amount FROM fee_payments WHERE id = NEW.fee_payment_id UNION ALL SELECT amount FROM student_credits WHERE id = NEW.credit_id) s;
  IF used < 0 OR used > cap THEN RAISE EXCEPTION 'A payment or credit cannot be used beyond its amount' USING ERRCODE = 'restrict_violation'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER within_limits AFTER INSERT ON payment_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION allocations_within_limits();

CREATE VIEW invoice_balances AS
  SELECT i.id AS invoice_id, i.student_id, i.total_amount, coalesce(a.paid, 0) AS paid, coalesce(a.credited, 0) AS credited,
    i.total_amount - coalesce(a.paid, 0) - coalesce(a.credited, 0) AS balance
  FROM student_invoices i LEFT JOIN (SELECT invoice_id, sum(amount) FILTER (WHERE fee_payment_id IS NOT NULL) AS paid,
    sum(amount) FILTER (WHERE credit_id IS NOT NULL) AS credited FROM payment_allocations GROUP BY invoice_id) a ON a.invoice_id = i.id;

-- Payments and credits settle the earliest instalment first. A later reversal falls back on the first instalment.
CREATE VIEW instalment_balances AS
  SELECT t.id, t.plan_id, t.invoice_id, t.student_id, t.seq, t.label, t.due_on, t.amount,
    greatest(0, least(t.amount, t.cumulative - greatest(0, t.settled - t.settled_before)))
      + CASE WHEN t.seq = 1 THEN greatest(0, t.settled_before - t.settled) ELSE 0 END AS outstanding
  FROM (SELECT n.*, p.invoice_id, p.settled_before, b.student_id, b.paid + b.credited AS settled, sum(n.amount) OVER (PARTITION BY n.plan_id ORDER BY n.seq) AS cumulative
    FROM plan_instalments n JOIN payment_plans p ON p.id = n.plan_id AND p.superseded_at IS NULL JOIN invoice_balances b ON b.invoice_id = p.invoice_id) t;

CREATE TABLE fee_reminders (
  instalment_id uuid NOT NULL REFERENCES plan_instalments(id),
  kind text NOT NULL CHECK (kind IN ('due_soon','overdue')),
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instalment_id, kind)
);

CREATE TABLE financial_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id),
  services text[] NOT NULL CHECK (cardinality(services) > 0),
  reason text NOT NULL,
  approval_id uuid NOT NULL REFERENCES approval_requests(id),
  placed_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid REFERENCES users(id),
  released_at timestamptz,
  release_note text
);
CREATE INDEX ON financial_holds (student_id) WHERE released_at IS NULL;
CREATE TRIGGER no_delete BEFORE DELETE ON financial_holds FOR EACH ROW EXECUTE FUNCTION forbid_delete();
`);
  const accounts = Object.fromEntries((await knex('ledger_accounts').whereNotNull('system_key')).map((a) => [a.system_key, a.id]));
  await knex('fee_types').insert(FEE_TYPES.map(([code, name, key]) => ({ code, name, income_account_id: accounts[key] })));
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(GRANTS).flatMap(([role_code, ps]) => ps.map((permission_code) => ({ role_code, permission_code }))));
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

// Goes back only while no receipt needs the newer columns.
export const down = async (knex) => {
  await knex('role_permissions').whereIn('permission_code', Object.keys(PERMISSIONS)).del();
  await knex('permissions').whereIn('code', Object.keys(PERMISSIONS)).del();
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP VIEW instalment_balances, invoice_balances;
DROP TABLE financial_holds, fee_reminders, payment_allocations, student_credits, scholarship_awards, scholarship_scores, scholarship_documents,
  scholarship_applications, sponsor_payments, scholarship_schemes, sponsors;
DROP FUNCTION allocations_within_limits;
ALTER TABLE fee_payments DROP COLUMN student_id, DROP COLUMN application_id, ALTER COLUMN invoice_id SET NOT NULL, ALTER COLUMN recorded_by SET NOT NULL;
ALTER TABLE student_invoices DROP COLUMN penalty_for_id;
DROP TABLE plan_instalments, payment_plans, student_finance_profiles;
ALTER TABLE student_invoices DROP COLUMN kind, DROP COLUMN note, DROP COLUMN enrolment_id, DROP COLUMN campus_id, DROP COLUMN programme_id, DROP COLUMN intake_id,
  DROP COLUMN course_id, DROP COLUMN academic_year_id;
DROP TRIGGER schedule_frozen ON fee_structures;
ALTER TABLE fee_structures DROP COLUMN name, DROP COLUMN status, DROP COLUMN programme_id, DROP COLUMN intake_id, DROP COLUMN campus_id, DROP COLUMN course_id,
  DROP COLUMN academic_year_id, DROP COLUMN student_category, DROP COLUMN instalments, DROP COLUMN approval_id,
  DROP CONSTRAINT fee_structures_category_check, ADD CONSTRAINT fee_structures_category_check CHECK (category IN ('all','class','student'));
DROP TABLE fee_types;
`);
};
