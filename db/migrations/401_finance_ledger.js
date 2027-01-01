// Chart of accounts, cost centres, periods and the double-entry journal behind every finance record.
// The chart is a starting point. The College's accountant must confirm it before launch.
const ACCOUNTS = [
  ['1000', 'Cash on hand', 'asset', 'cash', true],
  ['1050', 'Bank, account not stated', 'asset', 'undeposited', true],
  ['1200', 'Payment provider clearing', 'asset', 'provider_clearing', false],
  ['1300', 'Student receivables', 'asset', 'receivables', false],
  ['1350', 'Sponsor receivables', 'asset', 'sponsor_receivables', false],
  ['2000', 'Supplier payables', 'liability', 'payables', false],
  ['2050', 'Staff claims payable', 'liability', 'claims_payable', false],
  ['2100', 'Receipts not yet applied', 'liability', 'unapplied', false],
  ['3000', 'Accumulated fund', 'equity', 'equity', false],
  ['4000', 'Tuition and course fees', 'income', 'fee_income', false],
  ['4010', 'Application fees', 'income', 'application_income', false],
  ['4020', 'Registration fees', 'income', 'registration_income', false],
  ['4030', 'Examination and resit fees', 'income', 'exam_income', false],
  ['4040', 'ID card fees', 'income', 'id_card_income', false],
  ['4050', 'Laboratory and materials fees', 'income', 'materials_income', false],
  ['4060', 'Late payment penalties', 'income', 'penalty_income', false],
  ['4800', 'Discounts and waivers', 'income', 'discounts', false],
  ['4810', 'Scholarships funded by the College', 'income', 'scholarships', false],
  ['4820', 'Credit notes', 'income', 'credit_notes', false],
  ['4900', 'Other income', 'income', 'other_income', false],
  ['5000', 'Salaries', 'expense', 'salaries', false],
  ['5100', 'Student debts written off', 'expense', 'bad_debts', false],
  ['5200', 'Payment provider and bank charges', 'expense', 'provider_fees', false],
  ['5300', 'Rent and utilities', 'expense', null, false],
  ['5400', 'Teaching materials', 'expense', null, false],
  ['5500', 'Repairs and maintenance', 'expense', null, false],
  ['5600', 'Office and administration', 'expense', null, false],
  ['5900', 'Cash differences', 'expense', 'cash_variance', false],
];
const PERMISSIONS = {
  'ledger.read': 'View the ledger, payables, budgets and financial reports',
  'ledger.manage': 'Manage the chart of accounts, cost centres and periods, and prepare journals',
  'approve.journal': 'Approve journals and journal reversals prepared by someone else',
};
const GRANTS = {
  principal: ['ledger.read', 'approve.journal'],
  finance_manager: ['ledger.read', 'ledger.manage', 'approve.journal'],
  auditor: ['ledger.read'],
};
const SETTINGS = [
  ['journal.format', 'JNL-{YYYY}-{SEQ:6}', 'Journal entry number format.'],
  ['accounting.xero_tax_rate', 'Tax Exempt', 'Tax rate name written on every line of a Xero export. It must match a rate in the College\'s own Xero.'],
  ['accounting.source_of_truth', 'undecided', 'undecided, portal or external (QuickBooks or Xero). With external, this system keeps operational postings for export and refuses manual journals.'],
];

export const up = async (knex) => {
  await knex.raw(`
-- Arguments name the columns that may still change. Everything else on the row is fixed.
CREATE FUNCTION only_these_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - TG_ARGV) IS DISTINCT FROM (to_jsonb(OLD) - TG_ARGV) THEN
    RAISE EXCEPTION 'A submitted or posted % record cannot be edited', replace(TG_TABLE_NAME, '_', ' ') USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE ledger_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[0-9A-Za-z.-]{1,20}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  type text NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  system_key text UNIQUE,
  is_cash boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT is_cash OR type = 'asset')
);

CREATE TABLE cost_centres (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'cost_centre' CHECK (kind IN ('cost_centre','project')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE financial_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  EXCLUDE USING gist (daterange(starts_on, ends_on, '[]') WITH &&)
);

CREATE TABLE journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_number text NOT NULL UNIQUE,
  entry_date date NOT NULL,
  description text NOT NULL,
  source_type text NOT NULL,
  source_id uuid,
  event text NOT NULL DEFAULT 'posted',
  total numeric(16,2) NOT NULL CHECK (total > 0),
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('pending','posted','rejected')),
  reverses_id uuid UNIQUE REFERENCES journal_entries(id),
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_at timestamptz,
  CHECK (source_type = 'manual' OR source_id IS NOT NULL),
  CHECK (source_type <> 'manual' OR status <> 'posted' OR approval_id IS NOT NULL)
);
-- The same event on the same record can only reach the ledger once.
CREATE UNIQUE INDEX journal_source_once ON journal_entries (source_type, source_id, event) WHERE source_id IS NOT NULL;
CREATE INDEX ON journal_entries (entry_date);

CREATE TABLE journal_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL REFERENCES journal_entries(id),
  account_id uuid NOT NULL REFERENCES ledger_accounts(id),
  debit numeric(16,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(16,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  campus_id uuid REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  programme_id uuid REFERENCES programmes(id),
  cost_centre_id uuid REFERENCES cost_centres(id),
  memo text,
  CHECK ((debit = 0) <> (credit = 0))
);
CREATE INDEX ON journal_lines (entry_id);
CREATE INDEX ON journal_lines (account_id);

CREATE FUNCTION journal_must_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE eid uuid := coalesce(to_jsonb(NEW) ->> 'entry_id', to_jsonb(NEW) ->> 'id'); d numeric; c numeric; t numeric;
BEGIN
  SELECT coalesce(sum(debit), 0), coalesce(sum(credit), 0) INTO d, c FROM journal_lines WHERE entry_id = eid;
  SELECT total INTO t FROM journal_entries WHERE id = eid;
  IF d <> c OR d <> t THEN RAISE EXCEPTION 'Debits and credits must be equal' USING ERRCODE = 'restrict_violation'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_must_balance();
CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON journal_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_must_balance();

CREATE FUNCTION period_must_be_open() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'posted' AND EXISTS (SELECT 1 FROM financial_periods WHERE status = 'closed' AND NEW.entry_date BETWEEN starts_on AND ends_on) THEN
    RAISE EXCEPTION 'The financial period for % is closed', NEW.entry_date USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER open_period BEFORE INSERT OR UPDATE ON journal_entries FOR EACH ROW EXECUTE FUNCTION period_must_be_open();
CREATE TRIGGER pending_only BEFORE UPDATE ON journal_entries FOR EACH ROW WHEN (OLD.status = 'pending')
  EXECUTE FUNCTION only_these_change('status', 'approval_id', 'posted_at');
CREATE TRIGGER posted BEFORE UPDATE ON journal_entries FOR EACH ROW WHEN (OLD.status <> 'pending') EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();

ALTER TABLE bank_accounts ADD COLUMN ledger_account_id uuid UNIQUE REFERENCES ledger_accounts(id);
-- Every bank account has its own ledger account, so each can be reconciled alone.
CREATE FUNCTION bank_account_gets_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c int;
BEGIN
  IF NEW.ledger_account_id IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('bank_ledger_code'));
    SELECT coalesce(max(substr(code, 4)::int), 0) + 1 INTO c FROM ledger_accounts WHERE code ~ '^11-[0-9]+$';
    INSERT INTO ledger_accounts (code, name, type, is_cash) VALUES ('11-' || lpad(c::text, 2, '0'), NEW.bank_name || ' ' || right(NEW.bank_no, 4), 'asset', true)
      RETURNING id INTO NEW.ledger_account_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gets_ledger BEFORE INSERT OR UPDATE ON bank_accounts FOR EACH ROW EXECUTE FUNCTION bank_account_gets_ledger();
UPDATE bank_accounts SET ledger_account_id = NULL;
`);
  await knex('ledger_accounts').insert(ACCOUNTS.map(([code, name, type, system_key, is_cash]) => ({ code, name, type, system_key, is_cash })));
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(GRANTS).flatMap(([role_code, ps]) => ps.map((permission_code) => ({ role_code, permission_code }))));
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await knex('role_permissions').whereIn('permission_code', Object.keys(PERMISSIONS)).del();
  await knex('permissions').whereIn('code', Object.keys(PERMISSIONS)).del();
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP TRIGGER gets_ledger ON bank_accounts;
ALTER TABLE bank_accounts DROP COLUMN ledger_account_id;
DROP TABLE journal_lines, journal_entries, financial_periods, cost_centres, ledger_accounts;
DROP FUNCTION bank_account_gets_ledger, period_must_be_open, journal_must_balance, only_these_change;
`);
};
