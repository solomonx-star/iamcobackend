// Moving old fee balances, grades, attendance and staff into the system (brief, section 24).
// Each file is previewed, sent to a second person with its totals, loaded, and can be undone.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = { 'approve.import': 'Approve loading or undoing an import of old staff or attendance records' };

export const up = async (knex) => {
  await knex.raw(`
ALTER TABLE import_batches
  ADD COLUMN kind text NOT NULL DEFAULT 'students' CHECK (kind IN ('students','fees','grades','attendance','staff')),
  ADD COLUMN source text,
  ADD COLUMN mapping jsonb,
  ADD COLUMN totals jsonb,
  ADD COLUMN control_totals jsonb,
  ADD COLUMN approval_id uuid REFERENCES approval_requests(id),
  ADD COLUMN rollback_approval_id uuid REFERENCES approval_requests(id),
  DROP CONSTRAINT import_batches_status_check,
  ADD CONSTRAINT import_batches_status_check CHECK (status IN ('previewed','submitted','committed','rolled_back','discarded')),
  ADD CONSTRAINT import_needs_second_person CHECK (kind = 'students' OR status NOT IN ('committed','rolled_back') OR approval_id IS NOT NULL);
CREATE INDEX ON import_batches (kind, created_at);
ALTER TABLE import_rows ADD COLUMN entity_id uuid;

-- What a student owed or was owed on the day the old books closed. Money received before then is not entered as receipts.
INSERT INTO ledger_accounts (code, name, type, system_key) VALUES ('3100', 'Opening balances brought forward', 'equity', 'opening_balances');
ALTER TABLE student_invoices ADD COLUMN import_batch_id uuid REFERENCES import_batches(id),
  DROP CONSTRAINT student_invoices_kind_check, ADD CONSTRAINT student_invoices_kind_check CHECK (kind IN ('fees','penalty','other','opening')),
  ADD CHECK (kind <> 'opening' OR import_batch_id IS NOT NULL);
ALTER TABLE student_credits ADD COLUMN import_batch_id uuid REFERENCES import_batches(id), ALTER COLUMN invoice_id DROP NOT NULL,
  DROP CONSTRAINT student_credits_kind_check, ADD CONSTRAINT student_credits_kind_check CHECK (kind IN ('credit_note','discount','waiver','write_off','scholarship','opening')),
  ADD CHECK ((kind = 'opening') = (invoice_id IS NULL)), ADD CHECK (kind <> 'opening' OR import_batch_id IS NOT NULL);
CREATE INDEX ON student_invoices (import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX ON student_credits (import_batch_id) WHERE import_batch_id IS NOT NULL;

-- Results from before this system. They keep the grade as it was given then, and are never worked out again.
CREATE TABLE prior_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrolment_id uuid NOT NULL REFERENCES enrolments(id),
  course_id uuid NOT NULL REFERENCES courses(id),
  term_id uuid NOT NULL REFERENCES academic_terms(id),
  attempt int NOT NULL DEFAULT 1 CHECK (attempt > 0),
  percent numeric(5,2) CHECK (percent BETWEEN 0 AND 100),
  grade text NOT NULL CHECK (btrim(grade) <> ''),
  grade_point numeric(4,2) CHECK (grade_point >= 0),
  credits numeric(5,1) CHECK (credits >= 0),
  passed boolean NOT NULL,
  source_reference text,
  import_batch_id uuid NOT NULL REFERENCES import_batches(id),
  withdrawn_at timestamptz,
  withdrawal_approval_id uuid REFERENCES approval_requests(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((withdrawn_at IS NULL) = (withdrawal_approval_id IS NULL))
);
CREATE UNIQUE INDEX one_prior_result ON prior_results (enrolment_id, course_id, term_id, attempt) WHERE withdrawn_at IS NULL;
CREATE INDEX ON prior_results (import_batch_id);
CREATE TRIGGER fixed BEFORE UPDATE ON prior_results FOR EACH ROW EXECUTE FUNCTION only_these_change('withdrawn_at', 'withdrawal_approval_id');
CREATE TRIGGER no_delete BEFORE DELETE ON prior_results FOR EACH ROW EXECUTE FUNCTION forbid_delete();

ALTER TABLE attendance_registers ADD COLUMN import_batch_id uuid REFERENCES import_batches(id);
CREATE INDEX ON attendance_registers (import_batch_id) WHERE import_batch_id IS NOT NULL;
`);
  await grant(knex, PERMISSIONS, { principal: ['approve.import'] });
};

// Goes back only while nothing has been imported.
export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex.raw(`
ALTER TABLE attendance_registers DROP COLUMN import_batch_id;
DROP TABLE prior_results;
ALTER TABLE student_credits DROP COLUMN import_batch_id, ALTER COLUMN invoice_id SET NOT NULL, DROP CONSTRAINT student_credits_kind_check,
  ADD CONSTRAINT student_credits_kind_check CHECK (kind IN ('credit_note','discount','waiver','write_off','scholarship'));
ALTER TABLE student_invoices DROP COLUMN import_batch_id, DROP CONSTRAINT student_invoices_kind_check,
  ADD CONSTRAINT student_invoices_kind_check CHECK (kind IN ('fees','penalty','other'));
DELETE FROM ledger_accounts WHERE system_key = 'opening_balances';
ALTER TABLE import_rows DROP COLUMN entity_id;
ALTER TABLE import_batches DROP CONSTRAINT import_needs_second_person, DROP COLUMN kind, DROP COLUMN source, DROP COLUMN mapping, DROP COLUMN totals, DROP COLUMN control_totals,
  DROP COLUMN approval_id, DROP COLUMN rollback_approval_id, DROP CONSTRAINT import_batches_status_check,
  ADD CONSTRAINT import_batches_status_check CHECK (status IN ('previewed','committed','rolled_back'));
`);
};
