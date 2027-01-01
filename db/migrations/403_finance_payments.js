// Payments from every channel, provider callbacks, cashier sessions, refunds and settlements.
// No field here may hold a PIN, card number or bank password. Provider secrets live in environment variables.
const PERMISSIONS = {
  'payments.verify': 'Verify payments recorded by someone else and resolve payment exceptions',
  'cashier.review': 'Review cashier sessions closed by someone else',
  'providers.manage': 'Switch payment providers on or off and record their test evidence',
};
const GRANTS = {
  super_admin: ['providers.manage'],
  principal: ['cashier.review'],
  finance_manager: ['payments.verify', 'cashier.review'],
};
const SETTINGS = [
  ['payment.format', 'PAY-{YYYY}-{SEQ:6}', 'Payment reference format. Payers quote it and providers echo it back.'],
  ['payments.expire_minutes', 60, 'Minutes an online payment may stay unanswered before it is cancelled, once the provider confirms it holds no money.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE payment_providers (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,40}$'),
  name text NOT NULL,
  is_simulator boolean NOT NULL DEFAULT false,
  mode text NOT NULL DEFAULT 'sandbox' CHECK (mode IN ('sandbox','production')),
  is_enabled boolean NOT NULL DEFAULT false,
  sandbox_tested_at timestamptz,
  sandbox_evidence text,
  production_tested_at timestamptz,
  production_evidence text,
  bank_account_id uuid REFERENCES bank_accounts(id),
  CHECK (NOT is_simulator OR mode = 'sandbox'),
  CHECK (mode = 'sandbox' OR sandbox_tested_at IS NOT NULL),
  CHECK ((sandbox_tested_at IS NULL) = (sandbox_evidence IS NULL) AND (production_tested_at IS NULL) = (production_evidence IS NULL)),
  CHECK (NOT is_simulator OR production_tested_at IS NULL)
);
INSERT INTO payment_providers (code, name, is_simulator) VALUES ('simulator', 'Simulated provider (testing only, no real money)', true);

CREATE TABLE cashier_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cashier_id uuid NOT NULL REFERENCES users(id),
  campus_id uuid REFERENCES campuses(id),
  opening_float numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  opened_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','reviewed')),
  closed_at timestamptz,
  expected_cash numeric(14,2),
  counted_cash numeric(14,2) CHECK (counted_cash >= 0),
  count_detail jsonb,
  difference_reason text,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  review_note text,
  CONSTRAINT session_needs_second_person CHECK (reviewed_by <> cashier_id),
  CHECK (status = 'open' OR (counted_cash IS NOT NULL AND (counted_cash = expected_cash OR difference_reason IS NOT NULL))),
  CHECK ((status = 'reviewed') = (reviewed_by IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_session ON cashier_sessions (cashier_id) WHERE status = 'open';
CREATE TRIGGER closed BEFORE UPDATE ON cashier_sessions FOR EACH ROW WHEN (OLD.status = 'closed')
  EXECUTE FUNCTION only_these_change('status', 'reviewed_by', 'reviewed_at', 'review_note');
CREATE TRIGGER reviewed BEFORE UPDATE ON cashier_sessions FOR EACH ROW WHEN (OLD.status = 'reviewed') EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON cashier_sessions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Cash for an application fee counts towards the session it was taken in, even before it is verified.
ALTER TABLE application_fee_payments ADD COLUMN cashier_session_id uuid REFERENCES cashier_sessions(id);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  student_id uuid REFERENCES students(id),
  application_id uuid REFERENCES applications(id),
  invoice_id uuid REFERENCES student_invoices(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL DEFAULT 'SLE',
  method text NOT NULL CHECK (method IN ('cash','bank_transfer','card','mobile_money','cheque')),
  status text NOT NULL CHECK (status IN ('initiated','pending','successful','failed','cancelled','reversed','refunded','disputed')),
  provider_code text REFERENCES payment_providers(code),
  provider_reference text,
  checkout_url text,
  idempotency_key text,
  reported_amount numeric(14,2),
  exception text CHECK (exception IN ('amount_mismatch','currency_mismatch','invoice_already_settled','reversed_by_provider')),
  external_reference text,
  bank_account_id uuid REFERENCES bank_accounts(id),
  paid_on date,
  proof_file_id uuid REFERENCES files(id),
  cashier_session_id uuid REFERENCES cashier_sessions(id),
  refunded_amount numeric(14,2) NOT NULL DEFAULT 0,
  note text,
  initiated_by uuid REFERENCES users(id),
  initiated_at timestamptz NOT NULL DEFAULT now(),
  verified_by uuid REFERENCES users(id),
  settled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_needs_second_person CHECK (verified_by <> initiated_by),
  CHECK (num_nonnulls(student_id, application_id) = 1),
  CHECK (provider_code IS NULL OR method IN ('card','mobile_money','bank_transfer')),
  application_fee_payment_id uuid UNIQUE REFERENCES application_fee_payments(id),
  CHECK (cashier_session_id IS NULL OR method = 'cash'),
  CHECK (method <> 'cash' OR cashier_session_id IS NOT NULL OR application_fee_payment_id IS NOT NULL),
  -- Cash in hand is its own proof. Money from anywhere else needs the provider's word or a second person's.
  CHECK (status NOT IN ('successful','refunded','disputed','reversed') OR method = 'cash' OR provider_code IS NOT NULL OR verified_by IS NOT NULL),
  CHECK (refunded_amount >= 0 AND refunded_amount <= amount)
);
CREATE UNIQUE INDEX payment_provider_reference ON payments (provider_code, provider_reference) WHERE provider_reference IS NOT NULL;
CREATE UNIQUE INDEX payment_external_reference ON payments (method, lower(external_reference)) WHERE external_reference IS NOT NULL AND provider_code IS NULL AND method <> 'cash' AND status NOT IN ('failed','cancelled');
CREATE UNIQUE INDEX payment_idempotency ON payments (initiated_by, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX ON payments (student_id);
CREATE INDEX ON payments (application_id);
CREATE INDEX ON payments (status, initiated_at);
CREATE INDEX ON payments (cashier_session_id);
CREATE TRIGGER touch BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER fixed BEFORE UPDATE ON payments FOR EACH ROW WHEN (OLD.status IN ('initiated','pending','failed','cancelled'))
  EXECUTE FUNCTION only_these_change('status', 'amount', 'provider_reference', 'checkout_url', 'reported_amount', 'exception', 'verified_by', 'settled_at', 'updated_at', 'note');
CREATE TRIGGER posted BEFORE UPDATE ON payments FOR EACH ROW WHEN (OLD.status NOT IN ('initiated','pending','failed','cancelled'))
  EXECUTE FUNCTION only_these_change('status', 'exception', 'refunded_amount', 'updated_at');
CREATE TRIGGER no_delete BEFORE DELETE ON payments FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION payment_moves_forward() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> NEW.status AND NOT (CASE OLD.status
    WHEN 'initiated' THEN NEW.status IN ('pending','successful','failed','cancelled')
    WHEN 'pending' THEN NEW.status IN ('successful','failed','cancelled')
    WHEN 'failed' THEN NEW.status = 'successful'
    WHEN 'cancelled' THEN NEW.status = 'successful'
    WHEN 'successful' THEN NEW.status IN ('disputed','reversed','refunded')
    WHEN 'disputed' THEN NEW.status IN ('successful','reversed','refunded')
    ELSE false END) THEN
    RAISE EXCEPTION 'A % payment cannot become %', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER moves BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION payment_moves_forward();

-- Everything a provider told us, kept as received. event_id makes a repeated callback harmless.
CREATE TABLE payment_callbacks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_code text NOT NULL REFERENCES payment_providers(code),
  event_id text NOT NULL,
  event_type text NOT NULL,
  provider_reference text,
  reference text,
  amount numeric(14,2),
  currency text,
  payload jsonb NOT NULL,
  outcome text NOT NULL DEFAULT 'received' CHECK (outcome IN ('received','applied','ignored','unmatched','matched')),
  payment_id uuid REFERENCES payments(id),
  deliveries int NOT NULL DEFAULT 1,
  matched_by uuid REFERENCES users(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_code, event_id)
);
CREATE INDEX ON payment_callbacks (outcome);
CREATE TRIGGER kept BEFORE UPDATE ON payment_callbacks FOR EACH ROW EXECUTE FUNCTION only_these_change('outcome', 'payment_id', 'deliveries', 'matched_by');
CREATE TRIGGER no_delete BEFORE DELETE ON payment_callbacks FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE payment_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES payments(id),
  from_status text,
  to_status text NOT NULL,
  source text NOT NULL CHECK (source IN ('person','callback','status_check','system')),
  callback_id uuid REFERENCES payment_callbacks(id),
  note text,
  actor_id uuid REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON payment_events (payment_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON payment_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

ALTER TABLE fee_payments ADD COLUMN payment_id uuid REFERENCES payments(id);
CREATE UNIQUE INDEX one_receipt_per_payment ON fee_payments (payment_id) WHERE reverses_id IS NULL;
CREATE FUNCTION receipt_needs_verified_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p payments;
BEGIN
  SELECT * INTO p FROM payments WHERE id = NEW.payment_id;
  IF NEW.reverses_id IS NULL AND (p.id IS NULL OR p.status <> 'successful' OR p.amount <> NEW.amount) THEN
    RAISE EXCEPTION 'A receipt needs a verified payment of the same amount' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verified BEFORE INSERT ON fee_payments FOR EACH ROW EXECUTE FUNCTION receipt_needs_verified_payment();

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_number text NOT NULL UNIQUE,
  student_id uuid REFERENCES students(id),
  application_id uuid REFERENCES applications(id),
  payment_id uuid REFERENCES payments(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  payee_details text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','awaiting_approval','approved','processing','paid','rejected','cancelled')),
  review_note text,
  reviewed_by uuid REFERENCES users(id),
  approval_id uuid REFERENCES approval_requests(id),
  approved_by uuid REFERENCES users(id),
  method text CHECK (method IN ('cash','bank_transfer','mobile_money','cheque','provider')),
  reference text,
  bank_account_id uuid REFERENCES bank_accounts(id),
  cashier_session_id uuid REFERENCES cashier_sessions(id),
  failure_note text,
  paid_by uuid REFERENCES users(id),
  paid_at timestamptz,
  requested_by uuid NOT NULL REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(student_id, application_id) = 1),
  CHECK (application_id IS NULL OR payment_id IS NOT NULL),
  CONSTRAINT refund_needs_second_person CHECK (paid_by <> approved_by),
  CHECK (status NOT IN ('approved','processing','paid') OR (approval_id IS NOT NULL AND approved_by IS NOT NULL)),
  CHECK (status <> 'paid' OR (paid_at IS NOT NULL AND method IS NOT NULL AND reference IS NOT NULL))
);
CREATE INDEX ON refunds (student_id);
CREATE INDEX ON refunds (payment_id);
CREATE TRIGGER fixed BEFORE UPDATE ON refunds FOR EACH ROW WHEN (OLD.status NOT IN ('paid','rejected','cancelled'))
  EXECUTE FUNCTION only_these_change('status', 'review_note', 'reviewed_by', 'approval_id', 'approved_by', 'method', 'reference', 'bank_account_id', 'cashier_session_id', 'failure_note', 'paid_by', 'paid_at');
CREATE TRIGGER posted BEFORE UPDATE ON refunds FOR EACH ROW WHEN (OLD.status IN ('paid','rejected','cancelled')) EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON refunds FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- What a provider says it paid into the College's bank account.
CREATE TABLE provider_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_code text NOT NULL REFERENCES payment_providers(code),
  settlement_reference text NOT NULL,
  settled_on date NOT NULL,
  bank_account_id uuid NOT NULL REFERENCES bank_accounts(id),
  gross numeric(14,2) NOT NULL,
  fees numeric(14,2) NOT NULL CHECK (fees >= 0),
  net numeric(14,2) NOT NULL,
  status text NOT NULL DEFAULT 'loaded' CHECK (status IN ('loaded','posted')),
  loaded_by uuid NOT NULL REFERENCES users(id),
  loaded_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid REFERENCES users(id),
  UNIQUE (provider_code, settlement_reference),
  CHECK (net = gross - fees AND net > 0)
);
CREATE TABLE provider_settlement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL REFERENCES provider_settlements(id),
  provider_reference text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  fee numeric(14,2) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  payment_id uuid REFERENCES payments(id),
  result text NOT NULL CHECK (result IN ('matched','unknown_payment','amount_differs','not_successful','already_settled')),
  UNIQUE (settlement_id, provider_reference, amount)
);
CREATE INDEX ON provider_settlement_lines (payment_id);
CREATE TRIGGER posted BEFORE UPDATE ON provider_settlements FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'posted_by');
CREATE TRIGGER no_delete BEFORE DELETE ON provider_settlements FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- The simulated provider's own books. Used only when PAYMENT_SIMULATOR=on.
CREATE TABLE simulator_charges (
  provider_reference text PRIMARY KEY,
  reference text NOT NULL UNIQUE,
  amount numeric(14,2) NOT NULL,
  currency text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','successful','failed','cancelled','reversed')),
  refunds jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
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
DROP TABLE simulator_charges, provider_settlement_lines, provider_settlements, refunds;
DROP TRIGGER verified ON fee_payments;
ALTER TABLE fee_payments DROP COLUMN payment_id;
DROP TABLE payment_events, payment_callbacks, payments;
ALTER TABLE application_fee_payments DROP COLUMN cashier_session_id;
DROP TABLE cashier_sessions, payment_providers;
DROP FUNCTION receipt_needs_verified_payment, payment_moves_forward;
`);
};
