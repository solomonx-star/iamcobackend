// Message categories, approved templates, preferences, consent, broadcasts and the delivery log.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'messages.read': 'Read the message delivery log and retry failed messages',
  'messages.send': 'Prepare messages to groups of people',
  'messages.emergency': 'Send an emergency notice at once',
  'templates.manage': 'Prepare message templates',
  'approve.message': 'Approve group messages and message templates',
};
const GRANTS = {
  super_admin: ['messages.read', 'messages.emergency', 'templates.manage', 'approve.message'],
  principal: ['messages.read', 'messages.send', 'messages.emergency', 'templates.manage', 'approve.message'],
  communications_officer: ['messages.read', 'messages.send', 'templates.manage'],
  admissions_manager: ['messages.read', 'messages.send', 'templates.manage', 'approve.message'],
  hod: ['messages.send'],
  it_support: ['messages.read'],
};

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE message_categories (
  code text PRIMARY KEY,
  name text NOT NULL,
  can_opt_out boolean NOT NULL,
  needs_consent boolean NOT NULL DEFAULT false
);
INSERT INTO message_categories (code, name, can_opt_out, needs_consent) VALUES
  ('security','Sign-in and account security',false,false), ('admissions','Applications and admission',false,false),
  ('academic','Classes, timetable and attendance',false,false), ('results','Assessment and results',false,false),
  ('finance','Fees and payments',false,false), ('service','Requests and support',false,false),
  ('emergency','Emergency notices',false,false), ('announcement','News and announcements',true,false),
  ('marketing','Courses, events and offers',true,true);

-- What is live has always been approved: a change waits in approval_requests until someone else accepts it.
CREATE TABLE message_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{2,59}$'),
  name text NOT NULL,
  category text NOT NULL REFERENCES message_categories(code),
  subject text NOT NULL,
  body text NOT NULL,
  variables text[] NOT NULL DEFAULT '{}',
  is_system boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER touch BEFORE UPDATE ON message_templates FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE notification_preferences (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category text NOT NULL REFERENCES message_categories(code),
  email boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, category)
);

-- Append-only. The newest row for a subject and purpose is the one that counts.
-- Marketing consent belongs to an address, because enquirers have no account.
CREATE TABLE consent_records (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('marketing','sponsor_access','photo_testimonial','alumni_contact')),
  person_id uuid REFERENCES persons(id),
  address citext,
  granted boolean NOT NULL,
  source text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  recorded_by uuid REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (CASE WHEN purpose = 'marketing' THEN address IS NOT NULL ELSE person_id IS NOT NULL END)
);
CREATE INDEX ON consent_records (address, id DESC) WHERE purpose = 'marketing';
CREATE INDEX ON consent_records (person_id, purpose, id DESC);

CREATE TABLE broadcasts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  category text NOT NULL REFERENCES message_categories(code),
  channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email','in_app','sms','whatsapp')),
  subject text NOT NULL,
  body text NOT NULL,
  audience jsonb NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','approved','sent','cancelled')),
  scheduled_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON broadcasts (scheduled_at) WHERE status = 'approved';
CREATE TRIGGER touch BEFORE UPDATE ON broadcasts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON broadcasts FOR EACH ROW EXECUTE FUNCTION forbid_delete();

ALTER TABLE notifications
  DROP CONSTRAINT notifications_channel_check, DROP CONSTRAINT notifications_status_check,
  ADD CHECK (channel IN ('email','in_app','sms','whatsapp')),
  ADD CHECK (status IN ('queued','sent','failed','suppressed')),
  ADD COLUMN category text NOT NULL DEFAULT 'service' REFERENCES message_categories(code),
  ADD COLUMN broadcast_id uuid REFERENCES broadcasts(id),
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN provider_reference text,
  ADD COLUMN read_at timestamptz;
UPDATE notifications SET category = 'security' WHERE template IN ('verify_email','reset_password');
CREATE INDEX ON notifications (user_id, created_at DESC);
CREATE INDEX ON notifications (status, next_attempt_at);
CREATE UNIQUE INDEX one_message_per_broadcast ON notifications (broadcast_id, channel, recipient) WHERE broadcast_id IS NOT NULL;
`);
  await knex('roles').insert({ code: 'communications_officer', name: 'Website and Communications', description: 'Website content, campaigns and group messages' });
  await grant(knex, PERMISSIONS, GRANTS);
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex('roles').where({ code: 'communications_officer' }).del();
  await knex.raw(`
DELETE FROM notifications WHERE channel IN ('in_app','whatsapp') OR status = 'suppressed' OR user_id IS NULL;
ALTER TABLE notifications DROP COLUMN category, DROP COLUMN broadcast_id, DROP COLUMN next_attempt_at, DROP COLUMN provider_reference, DROP COLUMN read_at,
  DROP CONSTRAINT notifications_channel_check, DROP CONSTRAINT notifications_status_check,
  ADD CHECK (channel IN ('email','sms')), ADD CHECK (status IN ('queued','sent','failed'));
DROP TABLE broadcasts, consent_records, notification_preferences, message_templates, message_categories;
`);
};
