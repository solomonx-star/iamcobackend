// Library catalogue, copies, loans, reservations, fines, digital resources and stocktaking.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'library.manage': 'Manage the library catalogue, loans, reservations, digital resources and library stocktakes',
  'library.read': 'View library loans and reports',
  'approve.library_waiver': 'Approve cancelling a library charge',
};
const GRANTS = {
  librarian: ['library.manage', 'library.read'],
  principal: ['library.read', 'approve.library_waiver'],
  finance_manager: ['approve.library_waiver'],
  auditor: ['library.read'],
};
const SETTINGS = [
  ['library.loan_rules', { student: { days: 14, maxLoans: 3, maxRenewals: 1 }, staff: { days: 28, maxLoans: 10, maxRenewals: 2 } }, 'Loan length, most loans at once and renewals. Starting values for the College to confirm.'],
  ['library.fine_per_day', null, 'Charge in SLE for each day late. null means the College charges no fines.'],
  ['library.fine_maximum', null, 'Most one late loan can cost in SLE. null means no limit.'],
  ['library.hold_days', 3, 'Days a returned copy is kept for the person who reserved it.'],
  ['library.reminder_days', [-2, 1, 7, 14, 30], 'Days from the due date on which a reminder is sent. Negative is before it.'],
  ['library.block_when_overdue', true, 'Refuse new loans while the borrower has something overdue.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE library_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL DEFAULT 'book' CHECK (kind IN ('book','journal','thesis','audio_visual','map','other')),
  title text NOT NULL CHECK (btrim(title) <> ''),
  subtitle text,
  authors text[] NOT NULL DEFAULT '{}',
  isbn text,
  publisher text,
  published_year int CHECK (published_year BETWEEN 1000 AND 2200),
  edition text,
  language text,
  subjects text[] NOT NULL DEFAULT '{}',
  call_number text,
  description text,
  reference_only boolean NOT NULL DEFAULT false,
  withdrawn_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON library_items (isbn);
CREATE TRIGGER touch BEFORE UPDATE ON library_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE library_copies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES library_items(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  barcode citext NOT NULL UNIQUE,
  shelf text,
  condition text NOT NULL DEFAULT 'good' CHECK (condition IN ('new','good','fair','poor')),
  status text NOT NULL DEFAULT 'in_use' CHECK (status IN ('in_use','repair','lost','withdrawn')),
  cost numeric(14,2) CHECK (cost >= 0),
  acquired_on date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON library_copies (item_id);
CREATE INDEX ON library_copies (campus_id);

-- Borrowers are people, so students without an account can borrow too.
CREATE TABLE library_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  copy_id uuid NOT NULL REFERENCES library_copies(id),
  person_id uuid NOT NULL REFERENCES persons(id),
  borrower_kind text NOT NULL CHECK (borrower_kind IN ('student','staff')),
  issued_by uuid NOT NULL REFERENCES users(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  due_on date NOT NULL,
  renewals int NOT NULL DEFAULT 0,
  returned_at timestamptz,
  returned_to uuid REFERENCES users(id),
  outcome text CHECK (outcome IN ('returned','damaged','lost')),
  note text,
  CHECK ((returned_at IS NULL) = (outcome IS NULL))
);
CREATE UNIQUE INDEX one_loan_per_copy ON library_loans (copy_id) WHERE returned_at IS NULL;
CREATE INDEX ON library_loans (person_id);
CREATE INDEX ON library_loans (due_on) WHERE returned_at IS NULL;
CREATE TRIGGER no_delete BEFORE DELETE ON library_loans FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE library_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES library_items(id),
  person_id uuid NOT NULL REFERENCES persons(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','ready','collected','expired','cancelled')),
  copy_id uuid REFERENCES library_copies(id),
  keep_until date,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK (status <> 'ready' OR (copy_id IS NOT NULL AND keep_until IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_reservation ON library_reservations (item_id, person_id) WHERE status IN ('waiting','ready');
CREATE UNIQUE INDEX copy_kept_once ON library_reservations (copy_id) WHERE status = 'ready';
CREATE INDEX ON library_reservations (item_id, created_at) WHERE status = 'waiting';

CREATE TABLE library_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id uuid NOT NULL REFERENCES library_loans(id),
  reason text NOT NULL CHECK (reason IN ('late','damaged','lost')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'due' CHECK (status IN ('due','billed','waived')),
  invoice_id uuid REFERENCES student_invoices(id),
  approval_id uuid REFERENCES approval_requests(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (loan_id, reason),
  CHECK ((status = 'billed') = (invoice_id IS NOT NULL)),
  CHECK (status <> 'waived' OR approval_id IS NOT NULL)
);
CREATE TRIGGER fixed BEFORE UPDATE ON library_charges FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'invoice_id', 'approval_id');
CREATE TRIGGER no_delete BEFORE DELETE ON library_charges FOR EACH ROW EXECUTE FUNCTION forbid_delete();

-- E-books, journals and databases, with what the licence allows.
CREATE TABLE digital_resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  description text,
  provider text,
  url text,
  file_id uuid REFERENCES files(id),
  licence text NOT NULL,
  licence_note text,
  open_to text[] NOT NULL DEFAULT '{student,staff}' CHECK (open_to <@ '{student,staff}' AND cardinality(open_to) > 0),
  programme_ids uuid[] NOT NULL DEFAULT '{}',
  named_users int CHECK (named_users > 0),
  starts_on date,
  expires_on date,
  campus_id uuid REFERENCES campuses(id),
  withdrawn_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(url, file_id) = 1),
  CHECK (expires_on >= starts_on)
);
CREATE TABLE digital_access (
  resource_id uuid NOT NULL REFERENCES digital_resources(id),
  user_id uuid NOT NULL REFERENCES users(id),
  first_opened_at timestamptz NOT NULL DEFAULT now(),
  last_opened_at timestamptz NOT NULL DEFAULT now(),
  times int NOT NULL DEFAULT 1,
  PRIMARY KEY (resource_id, user_id)
);

-- Shared by the library and the asset register.
CREATE TABLE stocktakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  area text NOT NULL CHECK (area IN ('library','assets')),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  started_by uuid NOT NULL REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  summary jsonb
);
CREATE UNIQUE INDEX one_open_stocktake ON stocktakes (area, campus_id) WHERE closed_at IS NULL;
CREATE TABLE stocktake_scans (
  stocktake_id uuid NOT NULL REFERENCES stocktakes(id),
  subject_id uuid NOT NULL,
  condition text,
  note text,
  scanned_by uuid NOT NULL REFERENCES users(id),
  scanned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stocktake_id, subject_id)
);

CREATE VIEW report_library AS
  SELECT c.campus_id, count(*) AS copies, count(l.id) AS on_loan, count(l.id) FILTER (WHERE l.due_on < current_date) AS overdue
    FROM library_copies c LEFT JOIN library_loans l ON l.copy_id = c.id AND l.returned_at IS NULL WHERE c.status <> 'withdrawn' GROUP BY 1;
`);
  const { id } = await knex('ledger_accounts').where({ system_key: 'other_income' }).first('id');
  await knex('fee_types').insert({ code: 'library_charge', name: 'Library charge', income_account_id: id });
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex('fee_types').where({ code: 'library_charge' }).del();
  await knex.raw(`
DROP VIEW report_library;
DROP TABLE stocktake_scans, stocktakes, digital_access, digital_resources, library_charges, library_reservations, library_loans, library_copies, library_items;
`);
};
