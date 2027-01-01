// Suppliers, purchase orders, bills, staff claims, vouchers, budgets, bank matching, payroll components and exports.
const PERMISSIONS = {
  'payables.manage': 'Manage suppliers, purchase orders, bills and payment vouchers',
  'approve.payable': 'Approve purchase orders, bills, staff claims and payment vouchers',
  'vouchers.pay': 'Pay approved vouchers',
  'budgets.manage': 'Prepare budgets and explain variances',
  'approve.budget': 'Approve budgets',
  'bank.reconcile': 'Load bank statements and provider settlements, match them and bank cash',
  'approve.payroll_component': 'Approve payroll allowances and deductions',
};
const GRANTS = {
  principal: ['approve.payable', 'approve.budget', 'approve.payroll_component'],
  finance_manager: ['payables.manage', 'approve.payable', 'vouchers.pay', 'budgets.manage', 'approve.budget', 'bank.reconcile', 'approve.payroll_component'],
  cashier: ['vouchers.pay'],
};
const SETTINGS = [
  ['purchase_order.format', 'PO-{YYYY}-{SEQ:5}', 'Purchase order number format.'],
  ['payable.format', 'BIL-{YYYY}-{SEQ:5}', 'Number format for supplier bills and staff claims.'],
  ['voucher.format', 'PV-{YYYY}-{SEQ:5}', 'Payment voucher number format.'],
  ['budgets.control', 'warn', 'What happens when spending passes an approved budget: off, warn or block.'],
];

const DOC_LINES = (table, parent) => `
CREATE TABLE ${table} (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES ${parent}(id),
  account_id uuid NOT NULL REFERENCES ledger_accounts(id),
  description text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  campus_id uuid REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  cost_centre_id uuid REFERENCES cost_centres(id)
);
CREATE INDEX ON ${table} (parent_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION forbid_change();`;

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL UNIQUE,
  tax_number text,
  contact_name text,
  email text,
  phone text,
  address text,
  payment_details text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER touch BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_number text NOT NULL UNIQUE,
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  ordered_on date NOT NULL,
  note text,
  total numeric(14,2) NOT NULL CHECK (total > 0),
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','closed')),
  budget_warning text,
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('awaiting_approval','rejected') OR approval_id IS NOT NULL)
);
${DOC_LINES('purchase_order_lines', 'purchase_orders')}

-- Supplier bills and staff expense claims: money the College owes.
CREATE TABLE payables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payable_number text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('supplier_bill','expense_claim')),
  supplier_id uuid REFERENCES suppliers(id),
  claimant_id uuid REFERENCES users(id),
  purchase_order_id uuid REFERENCES purchase_orders(id),
  supplier_reference text,
  billed_on date NOT NULL,
  due_on date NOT NULL,
  note text,
  file_id uuid REFERENCES files(id),
  total numeric(14,2) NOT NULL CHECK (total > 0),
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','voided')),
  budget_warning text,
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'supplier_bill') = (supplier_id IS NOT NULL) AND (kind = 'expense_claim') = (claimant_id IS NOT NULL)),
  CHECK (kind = 'expense_claim' OR supplier_reference IS NOT NULL),
  CHECK (status IN ('awaiting_approval','rejected') OR approval_id IS NOT NULL)
);
CREATE UNIQUE INDEX supplier_bill_once ON payables (supplier_id, lower(supplier_reference)) WHERE status IN ('awaiting_approval','approved');
${DOC_LINES('payable_lines', 'payables')}

CREATE TABLE payment_vouchers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_number text NOT NULL UNIQUE,
  supplier_id uuid REFERENCES suppliers(id),
  claimant_id uuid REFERENCES users(id),
  total numeric(14,2) NOT NULL CHECK (total > 0),
  method text NOT NULL CHECK (method IN ('cash','bank_transfer','mobile_money','cheque')),
  bank_account_id uuid REFERENCES bank_accounts(id),
  note text,
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','paid','cancelled')),
  approval_id uuid REFERENCES approval_requests(id),
  approved_by uuid REFERENCES users(id),
  reference text,
  paid_by uuid REFERENCES users(id),
  paid_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(supplier_id, claimant_id) = 1),
  CHECK (method = 'cash' OR bank_account_id IS NOT NULL),
  CONSTRAINT voucher_needs_second_person CHECK (paid_by <> approved_by),
  CHECK ((status = 'paid') = (paid_by IS NOT NULL) AND (status <> 'paid' OR (reference IS NOT NULL AND approval_id IS NOT NULL)))
);
CREATE TABLE voucher_lines (
  voucher_id uuid NOT NULL REFERENCES payment_vouchers(id),
  payable_id uuid NOT NULL REFERENCES payables(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (voucher_id, payable_id)
);
CREATE INDEX ON voucher_lines (payable_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON voucher_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TRIGGER fixed BEFORE UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id', 'budget_warning');
CREATE TRIGGER fixed BEFORE UPDATE ON payables FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id', 'budget_warning');
CREATE TRIGGER fixed BEFORE UPDATE ON payment_vouchers FOR EACH ROW WHEN (OLD.status <> 'paid')
  EXECUTE FUNCTION only_these_change('status', 'approval_id', 'approved_by', 'reference', 'paid_by', 'paid_at');
CREATE TRIGGER posted BEFORE UPDATE ON payment_vouchers FOR EACH ROW WHEN (OLD.status = 'paid') EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON payables FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE ON payment_vouchers FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','retired')),
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on > starts_on),
  CHECK (status IN ('draft','submitted') OR approval_id IS NOT NULL)
);
CREATE TABLE budget_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  budget_id uuid NOT NULL REFERENCES budgets(id),
  account_id uuid NOT NULL REFERENCES ledger_accounts(id),
  campus_id uuid REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  cost_centre_id uuid REFERENCES cost_centres(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  explanation text,
  UNIQUE NULLS NOT DISTINCT (budget_id, account_id, campus_id, department_id, cost_centre_id)
);
CREATE FUNCTION budget_is_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r budget_lines := CASE WHEN TG_OP = 'INSERT' THEN NEW ELSE OLD END;
BEGIN
  IF (SELECT status FROM budgets WHERE id = r.budget_id) <> 'draft'
     AND NOT (TG_OP = 'UPDATE' AND to_jsonb(NEW) - 'explanation' = to_jsonb(OLD) - 'explanation') THEN
    RAISE EXCEPTION 'Only a draft budget can be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER frozen BEFORE INSERT OR UPDATE OR DELETE ON budget_lines FOR EACH ROW EXECUTE FUNCTION budget_is_frozen();
CREATE TRIGGER frozen BEFORE UPDATE ON budgets FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id');

CREATE TABLE bank_statement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_account_id uuid NOT NULL REFERENCES bank_accounts(id),
  line_date date NOT NULL,
  description text NOT NULL,
  reference text,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  fingerprint text NOT NULL,
  loaded_by uuid NOT NULL REFERENCES users(id),
  loaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bank_account_id, fingerprint)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON bank_statement_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TABLE bank_matches (
  statement_line_id uuid NOT NULL REFERENCES bank_statement_lines(id),
  journal_line_id uuid NOT NULL UNIQUE REFERENCES journal_lines(id),
  matched_by uuid NOT NULL REFERENCES users(id),
  matched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (statement_line_id, journal_line_id)
);
CREATE TABLE bank_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_account_id uuid NOT NULL REFERENCES bank_accounts(id),
  statement_date date NOT NULL,
  statement_balance numeric(16,2) NOT NULL,
  ledger_balance numeric(16,2) NOT NULL,
  unmatched_ledger numeric(16,2) NOT NULL,
  unmatched_statement numeric(16,2) NOT NULL,
  note text,
  completed_by uuid NOT NULL REFERENCES users(id),
  completed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bank_account_id, statement_date),
  CHECK (statement_balance = ledger_balance - unmatched_ledger + unmatched_statement)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON bank_reconciliations FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE cash_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_account_id uuid NOT NULL REFERENCES bank_accounts(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  deposited_on date NOT NULL,
  reference text NOT NULL,
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bank_account_id, reference)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON cash_deposits FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Empty until the College approves its payroll rules. Nothing statutory is assumed.
CREATE TABLE payroll_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL,
  kind text NOT NULL CHECK (kind IN ('allowance','deduction')),
  basis text NOT NULL CHECK (basis IN ('fixed','percent_of_salary')),
  value numeric(14,2) NOT NULL CHECK (value > 0),
  is_statutory boolean NOT NULL DEFAULT false,
  effective_from text NOT NULL CHECK (effective_from ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','retired')),
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (basis = 'fixed' OR value <= 100),
  CHECK (status IN ('awaiting_approval','rejected') OR approval_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_live_component ON payroll_components (name) WHERE status IN ('awaiting_approval','approved');
CREATE TRIGGER fixed BEFORE UPDATE ON payroll_components FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id');
CREATE TABLE salary_components (
  salary_id uuid NOT NULL REFERENCES salaries(id),
  component_id uuid NOT NULL REFERENCES payroll_components(id),
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (salary_id, component_id)
);
CREATE FUNCTION paid_salary_components_locked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r salary_components := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
BEGIN
  IF (SELECT status FROM salaries WHERE id = r.salary_id) <> 'pending' THEN
    RAISE EXCEPTION 'Only a pending salary can change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN r;
END $$;
CREATE TRIGGER locked BEFORE INSERT OR UPDATE OR DELETE ON salary_components FOR EACH ROW EXECUTE FUNCTION paid_salary_components_locked();

CREATE TABLE ledger_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  format text NOT NULL CHECK (format IN ('quickbooks','xero','generic')),
  from_date date NOT NULL,
  to_date date NOT NULL,
  entries int NOT NULL,
  total numeric(16,2) NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ledger_export_entries (
  entry_id uuid PRIMARY KEY REFERENCES journal_entries(id),
  export_id uuid NOT NULL REFERENCES ledger_exports(id)
);
CREATE INDEX ON ledger_export_entries (export_id);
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
DROP TABLE ledger_export_entries, ledger_exports, salary_components, payroll_components, cash_deposits, bank_reconciliations, bank_matches, bank_statement_lines,
  budget_lines, budgets, voucher_lines, payment_vouchers, payable_lines, payables, purchase_order_lines, purchase_orders, suppliers;
DROP FUNCTION paid_salary_components_locked, budget_is_frozen;
`);
};
