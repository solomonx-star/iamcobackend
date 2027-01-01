// Helpdesk, confidential cases, and requests about personal data.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'helpdesk.admissions': 'Handle admissions requests', 'helpdesk.finance': 'Handle finance requests', 'helpdesk.academics': 'Handle academic requests',
  'helpdesk.it': 'Handle IT requests', 'helpdesk.library': 'Handle library requests', 'helpdesk.manage': 'Oversee all requests that are not confidential',
  'cases.welfare': 'Handle confidential welfare cases', 'cases.complaints': 'Handle confidential complaints, grievances and appeals',
  'privacy.manage': 'Handle requests about personal data', 'approve.privacy_erasure': 'Approve erasing personal data',
};
const GRANTS = {
  super_admin: ['helpdesk.it'],
  principal: ['helpdesk.manage', 'cases.welfare', 'cases.complaints', 'approve.privacy_erasure'],
  registrar: ['helpdesk.academics', 'privacy.manage'],
  admissions_officer: ['helpdesk.admissions'],
  admissions_manager: ['helpdesk.admissions'],
  finance_manager: ['helpdesk.finance'],
  cashier: ['helpdesk.finance'],
  hod: ['helpdesk.academics'],
  examinations_officer: ['helpdesk.academics'],
  librarian: ['helpdesk.library'],
  it_support: ['helpdesk.it'],
  welfare_officer: ['cases.welfare'],
};
const SETTINGS = [
  ['ticket_reference.format', 'TCK-{YYYY}-{SEQ:6}', 'Helpdesk reference format.'],
  ['privacy.response_days', 30, 'Days to answer a request about personal data. Management must confirm this.'],
  ['retention.leads_months', null, 'Months after which enquiries that did not proceed are erased. null keeps them until management decides.'],
  ['retention.web_events_months', null, 'Months after which website visit records are deleted. null keeps them until management decides.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE support_categories (
  code text PRIMARY KEY,
  name text NOT NULL,
  permission text NOT NULL REFERENCES permissions(code) DEFERRABLE INITIALLY DEFERRED,
  confidential boolean NOT NULL DEFAULT false,
  due_days int NOT NULL CHECK (due_days > 0),
  sort_order int NOT NULL DEFAULT 0
);
INSERT INTO support_categories (code, name, permission, confidential, due_days, sort_order) VALUES
  ('admissions','Admissions','helpdesk.admissions',false,3,1), ('finance','Fees and payments','helpdesk.finance',false,3,2), ('academics','Academic matters','helpdesk.academics',false,3,3),
  ('it','IT and sign-in','helpdesk.it',false,2,4), ('library','Library','helpdesk.library',false,3,5), ('welfare','Welfare and wellbeing','cases.welfare',true,2,6),
  ('complaint','Complaint','cases.complaints',true,10,7), ('grievance','Grievance','cases.complaints',true,10,8), ('appeal','Appeal against a service decision','cases.complaints',true,10,9);

CREATE TABLE support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  category text NOT NULL REFERENCES support_categories(code),
  subject text NOT NULL,
  requester_id uuid REFERENCES users(id),
  contact_name text,
  contact_email citext,
  contact_phone text,
  campus_id uuid REFERENCES campuses(id),
  programme_id uuid REFERENCES programmes(id),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','waiting','resolved','closed')),
  owner_id uuid REFERENCES users(id),
  due_at timestamptz NOT NULL,
  overdue_notified_at timestamptz,
  escalated_at timestamptz,
  escalated_by uuid REFERENCES users(id),
  resolution text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (owner_id <> requester_id),
  CHECK (status NOT IN ('resolved') OR btrim(resolution) <> '')
);
CREATE INDEX ON support_tickets (category, status);
CREATE INDEX ON support_tickets (requester_id);
CREATE INDEX ON support_tickets (owner_id);
CREATE TRIGGER touch BEFORE UPDATE ON support_tickets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON support_tickets FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE TABLE ticket_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES support_tickets(id),
  author_id uuid REFERENCES users(id),
  body text NOT NULL,
  internal boolean NOT NULL DEFAULT false,
  file_id uuid REFERENCES files(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON ticket_messages (ticket_id, created_at);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON ticket_messages FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- People let into one case without the right to see others like it.
CREATE TABLE ticket_access (
  ticket_id uuid NOT NULL REFERENCES support_tickets(id),
  user_id uuid NOT NULL REFERENCES users(id),
  granted_by uuid NOT NULL REFERENCES users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, user_id)
);

CREATE TABLE privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('access','correction','erasure','objection')),
  user_id uuid REFERENCES users(id),
  lead_id uuid REFERENCES leads(id),
  contact_name text,
  contact_email citext,
  details text,
  identity_check text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fulfilled','refused')),
  due_at timestamptz NOT NULL,
  outcome_note text,
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR identity_check IS NOT NULL),
  CHECK ((status = 'open') = (closed_at IS NULL))
);
CREATE INDEX ON privacy_requests (status, due_at);
CREATE TRIGGER no_delete BEFORE DELETE ON privacy_requests FOR EACH ROW EXECUTE FUNCTION forbid_delete();
`);
  await knex('roles').insert({ code: 'welfare_officer', name: 'Student Welfare', description: 'Confidential welfare cases' });
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await knex.raw('DROP TABLE privacy_requests, ticket_access, ticket_messages, support_tickets, support_categories');
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await ungrant(knex, PERMISSIONS);
  await knex('roles').where({ code: 'welfare_officer' }).del();
};
