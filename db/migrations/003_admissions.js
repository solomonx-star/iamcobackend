// Configurable application forms, applications, documents, reviews, fees and offers.
export const up = (knex) =>
  knex.raw(`
CREATE TABLE application_forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  programme_id uuid REFERENCES programmes(id),
  intake_id uuid REFERENCES intakes(id),
  fields jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(fields) = 'array'),
  documents jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(documents) = 'array'),
  requirements jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(requirements) = 'array'),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (programme_id IS NULL OR intake_id IS NULL)
);
-- One live form per intake, per programme, and one College-wide default.
CREATE UNIQUE INDEX one_active_form ON application_forms (coalesce(intake_id, programme_id, '00000000-0000-0000-0000-000000000000')) WHERE is_active;

CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  person_id uuid NOT NULL REFERENCES persons(id),
  intake_id uuid NOT NULL REFERENCES intakes(id),
  form_id uuid NOT NULL REFERENCES application_forms(id),
  delivery_mode text NOT NULL,
  admission_route text NOT NULL DEFAULT 'new' CHECK (admission_route IN ('new','transfer','readmission')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','under_review','documents_pending',
    'interview','waitlisted','deferred','offer_made','offer_accepted','offer_declined','offer_expired','rejected','withdrawn','registered')),
  answers jsonb NOT NULL DEFAULT '{}',
  fee_amount numeric(14,2) NOT NULL DEFAULT 0,
  fee_status text NOT NULL CHECK (fee_status IN ('not_required','unpaid','paid','waived')),
  duplicate_flags jsonb NOT NULL DEFAULT '[]',
  assigned_to uuid REFERENCES users(id),
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_live_application ON applications (person_id, intake_id)
  WHERE status NOT IN ('rejected','withdrawn','offer_declined','offer_expired');
CREATE INDEX ON applications (intake_id, status);
CREATE INDEX ON applications (assigned_to);
CREATE TRIGGER touch BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON applications FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE application_status_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES applications(id),
  from_status text,
  to_status text NOT NULL,
  note text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON application_status_history (application_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON application_status_history FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE application_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id),
  doc_type text NOT NULL,
  file_id uuid NOT NULL REFERENCES files(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','replaced')),
  review_note text,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_current_document ON application_documents (application_id, doc_type) WHERE status IN ('pending','accepted');
CREATE TRIGGER no_delete BEFORE DELETE ON application_documents FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE application_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  recommendation text NOT NULL CHECK (recommendation IN ('offer','conditional_offer','reject','waitlist','defer')),
  requirements_met jsonb NOT NULL DEFAULT '{}',
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON application_reviews (application_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON application_reviews FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE application_interviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id),
  kind text NOT NULL DEFAULT 'interview' CHECK (kind IN ('interview','test')),
  scheduled_at timestamptz NOT NULL,
  location text NOT NULL,
  outcome text CHECK (outcome IN ('passed','failed','no_show')),
  outcome_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON application_interviews (application_id);

-- Interim record of application fees until the finance module provides invoices and receipts.
CREATE TABLE application_fee_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL DEFAULT 'SLE',
  method text NOT NULL CHECK (method IN ('cash','bank_transfer','mobile_money','cheque')),
  external_reference text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','rejected')),
  recorded_by uuid NOT NULL REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  note text,
  CONSTRAINT payment_needs_second_person CHECK (verified_by <> recorded_by),
  CHECK ((status = 'pending') = (verified_by IS NULL))
);
CREATE UNIQUE INDEX payment_reference_once ON application_fee_payments (method, lower(external_reference)) WHERE status <> 'rejected';
CREATE INDEX ON application_fee_payments (application_id);
CREATE FUNCTION payment_is_posted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' OR (NEW.amount, NEW.currency, NEW.method, NEW.external_reference, NEW.application_id, NEW.recorded_by)
     IS DISTINCT FROM (OLD.amount, OLD.currency, OLD.method, OLD.external_reference, OLD.application_id, OLD.recorded_by) THEN
    RAISE EXCEPTION 'A recorded payment cannot be edited' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER posted BEFORE UPDATE ON application_fee_payments FOR EACH ROW EXECUTE FUNCTION payment_is_posted();
CREATE TRIGGER no_delete BEFORE DELETE ON application_fee_payments FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id),
  letter_number text NOT NULL UNIQUE,
  type text NOT NULL CHECK (type IN ('unconditional','conditional')),
  conditions text,
  accept_by timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','declined','expired','withdrawn')),
  issued_by uuid NOT NULL REFERENCES users(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  conditions_met_by uuid REFERENCES users(id),
  conditions_met_at timestamptz,
  CHECK (type = 'unconditional' OR btrim(conditions) <> '')
);
CREATE UNIQUE INDEX one_live_offer ON offers (application_id) WHERE status IN ('open','accepted');
CREATE TRIGGER no_delete BEFORE DELETE ON offers FOR EACH ROW EXECUTE FUNCTION forbid_delete();
`);

export const down = (knex) =>
  knex.raw(`
DROP TABLE offers, application_fee_payments, application_interviews, application_reviews, application_documents,
  application_status_history, applications, application_forms;
DROP FUNCTION payment_is_posted;
`);
