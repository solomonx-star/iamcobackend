// Campaigns, prospects, contact history and the link from an enquiry to an application.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'leads.read': 'View enquiries',
  'leads.manage': 'Record enquiries, contact history and follow-ups',
  'leads.assign': 'Assign and merge enquiries',
  'leads.export': 'Export enquiries',
  'campaigns.manage': 'Manage recruitment campaigns',
};
const GRANTS = {
  principal: ['leads.read'],
  communications_officer: ['leads.read', 'campaigns.manage'],
  admissions_officer: ['leads.read', 'leads.manage'],
  admissions_manager: ['leads.read', 'leads.manage', 'leads.assign', 'leads.export', 'campaigns.manage'],
};
const TEMPLATES = [
  ['enquiry_received', 'Enquiry acknowledgement', 'admissions', 'We have received your enquiry',
    'Hello,\n\nThank you for contacting {{collegeName}}. We have received your enquiry and a member of our admissions team will contact you.\n\nIf you did not send this, ignore this message.', ['collegeName']],
  ['lead_first_contact', 'First contact with an enquirer', 'admissions', 'Your enquiry to {{collegeName}}',
    'Hello {{firstName}},\n\nThis is {{officerName}} from {{collegeName}} admissions. Thank you for your interest in {{programme}}. How can I help you with your application?', ['firstName', 'programme', 'campus', 'officerName', 'collegeName']],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name text NOT NULL,
  channel text NOT NULL,
  starts_on date,
  ends_on date,
  budget numeric(14,2) CHECK (budget >= 0),
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);

CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name text NOT NULL,
  last_name text NOT NULL,
  email citext,
  phone text CHECK (phone ~ '^\\+[0-9]{8,15}$'),
  interests text,
  programme_id uuid REFERENCES programmes(id),
  campus_id uuid REFERENCES campuses(id),
  intake_id uuid REFERENCES intakes(id),
  source text NOT NULL CHECK (source IN ('website','whatsapp','phone','social_media','school_visit','event','walk_in','referral','other')),
  source_detail text,
  campaign_id uuid REFERENCES campaigns(id),
  utm jsonb NOT NULL DEFAULT '{}',
  stage text NOT NULL DEFAULT 'new' CHECK (stage IN ('new','contacted','counselling','application_started','submitted','documents_pending','offer_made','offer_accepted','registered','not_proceeding')),
  stage_changed_at timestamptz NOT NULL DEFAULT now(),
  not_proceeding_reason text,
  assigned_to uuid REFERENCES users(id),
  follow_up_at timestamptz,
  follow_up_note text,
  reminded_at timestamptz,
  first_contacted_at timestamptz,
  application_id uuid UNIQUE REFERENCES applications(id),
  possible_duplicate_of uuid REFERENCES leads(id),
  merged_into uuid REFERENCES leads(id),
  erased_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (merged_into <> id),
  CHECK (email IS NOT NULL OR phone IS NOT NULL OR merged_into IS NOT NULL OR erased_at IS NOT NULL)
);
CREATE INDEX ON leads (email);
CREATE INDEX ON leads (phone);
CREATE INDEX ON leads (stage, created_at);
CREATE INDEX ON leads (assigned_to);
CREATE INDEX ON leads (follow_up_at) WHERE follow_up_at IS NOT NULL;
CREATE TRIGGER touch BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON leads FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE lead_activities (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lead_id uuid NOT NULL REFERENCES leads(id),
  type text NOT NULL CHECK (type IN ('enquiry','note','call','whatsapp','email','sms','meeting','stage','assignment','merge')),
  direction text CHECK (direction IN ('in','out')),
  outcome text,
  body text,
  created_by uuid REFERENCES users(id),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON lead_activities (lead_id, occurred_at DESC);

-- Once someone applies, their enquiry follows the application, so the pipeline cannot disagree with admissions.
CREATE FUNCTION lead_stage_for(application_status text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE application_status
    WHEN 'draft' THEN 'application_started' WHEN 'documents_pending' THEN 'documents_pending' WHEN 'offer_made' THEN 'offer_made'
    WHEN 'offer_accepted' THEN 'offer_accepted' WHEN 'registered' THEN 'registered'
    WHEN 'rejected' THEN 'not_proceeding' WHEN 'withdrawn' THEN 'not_proceeding' WHEN 'offer_declined' THEN 'not_proceeding' WHEN 'offer_expired' THEN 'not_proceeding'
    ELSE 'submitted' END $$;

CREATE FUNCTION leads_follow_application() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; next_stage text := lead_stage_for(NEW.status);
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Same email and same name. If the name differs, only when that email has a single enquiry.
    WITH matches AS (
      SELECT l.id, l.created_at, lower(l.first_name) = lower(p.first_name) AND lower(l.last_name) = lower(p.last_name) AS same_name, count(*) OVER () AS n
      FROM persons p LEFT JOIN users u ON u.person_id = p.id
      JOIN leads l ON l.email = coalesce(u.email, p.email)
      WHERE p.id = NEW.person_id AND l.merged_into IS NULL AND l.erased_at IS NULL AND (l.application_id IS NULL OR l.stage = 'not_proceeding'))
    SELECT id INTO target FROM matches WHERE same_name OR n = 1 ORDER BY same_name DESC, created_at DESC LIMIT 1;
  ELSE
    SELECT id INTO target FROM leads WHERE application_id = NEW.id;
  END IF;
  IF target IS NULL THEN RETURN NULL; END IF;
  INSERT INTO lead_activities (lead_id, type, body)
    SELECT id, 'stage', stage || ' -> ' || next_stage || ' (application ' || NEW.reference || ')' FROM leads WHERE id = target AND stage <> next_stage;
  UPDATE leads SET application_id = NEW.id, stage = next_stage, stage_changed_at = CASE WHEN stage <> next_stage THEN now() ELSE stage_changed_at END,
    not_proceeding_reason = CASE WHEN next_stage = 'not_proceeding' THEN 'Application ' || replace(NEW.status, '_', ' ') END WHERE id = target;
  RETURN NULL;
END $$;
CREATE TRIGGER lead_follows AFTER INSERT OR UPDATE OF status ON applications FOR EACH ROW EXECUTE FUNCTION leads_follow_application();
`);
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('message_templates').insert(TEMPLATES.map(([code, name, category, subject, body, variables]) => ({ code, name, category, subject, body, variables, is_system: true, status: 'approved' })));
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex('message_templates').whereIn('code', TEMPLATES.map(([c]) => c)).del();
  await knex.raw(`
DROP TRIGGER lead_follows ON applications;
DROP FUNCTION leads_follow_application, lead_stage_for;
DROP TABLE lead_activities, leads, campaigns;
`);
};
