// Website content with versions, media library, redirects, site details and privacy-conscious analytics.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'web.edit': 'Write website content and manage the media library',
  'web.publish': 'Publish, schedule and archive website content, and change site details',
  'web.analytics': 'View website and campaign analytics',
  'approve.public_claim': 'Confirm accreditation wording before it is shown to the public',
};
const GRANTS = {
  super_admin: ['web.edit', 'web.publish', 'web.analytics'],
  principal: ['web.edit', 'web.publish', 'web.analytics', 'approve.public_claim'],
  communications_officer: ['web.edit', 'web.publish', 'web.analytics'],
  admissions_manager: ['web.edit', 'web.analytics'],
};
// The pages section 4 of the brief asks for. They start as empty drafts and cannot be published without text.
const PAGES = { home: 'Home', about: 'About', leadership: 'Leadership', 'mission-vision-values': 'Mission, Vision and Values', admissions: 'Admissions', scholarships: 'Scholarships',
  campuses: 'Campuses', resources: 'Resources', contact: 'Contact', 'privacy-notice': 'Privacy Notice', terms: 'Terms of Use', accessibility: 'Accessibility Statement',
  'payment-guidance': 'Official Payment Guidance', complaints: 'Complaints' };

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('logo','photo','flyer','video','prospectus','form','document')),
  title text NOT NULL,
  alt_text text,
  file_id uuid REFERENCES files(id),
  video_url text,
  shows_people boolean NOT NULL DEFAULT false,
  consent_note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CHECK (removed_at IS NOT NULL OR (file_id IS NULL) <> (video_url IS NULL))
);

CREATE TABLE web_content (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('page','programme','news','event','story','leader','faq','policy','resource','announcement')),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  programme_id uuid REFERENCES programmes(id),
  sort_order int NOT NULL DEFAULT 0,
  live_version_id uuid,
  scheduled_version_id uuid,
  scheduled_for timestamptz,
  expires_at timestamptz,
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (type, slug),
  CHECK ((scheduled_for IS NULL) = (scheduled_version_id IS NULL)),
  CHECK ((type = 'programme') = (programme_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_page_per_programme ON web_content (programme_id) WHERE archived_at IS NULL;
CREATE TRIGGER touch BEFORE UPDATE ON web_content FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE web_content_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id uuid NOT NULL REFERENCES web_content(id) ON DELETE CASCADE,
  version int NOT NULL,
  title text NOT NULL,
  summary text,
  body text NOT NULL DEFAULT '',
  search_text text NOT NULL DEFAULT '',
  cover_media_id uuid REFERENCES media_assets(id),
  seo_title text,
  seo_description text,
  no_index boolean NOT NULL DEFAULT false,
  details jsonb NOT NULL DEFAULT '{}',
  released_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (content_id, version),
  UNIQUE (id, content_id)
);
CREATE TRIGGER touch BEFORE UPDATE ON web_content_versions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
ALTER TABLE web_content
  ADD FOREIGN KEY (live_version_id, id) REFERENCES web_content_versions (id, content_id),
  ADD FOREIGN KEY (scheduled_version_id, id) REFERENCES web_content_versions (id, content_id);

-- What the public sees now. A scheduled version goes live by the clock, with no job to run.
CREATE VIEW web_live AS
  SELECT w.id, w.type, w.slug, w.programme_id, w.sort_order, v.id AS version_id, v.title, v.summary, v.body, v.search_text, v.cover_media_id,
    v.seo_title, v.seo_description, v.no_index, v.details, v.released_at AS published_at
  FROM web_content w
  JOIN web_content_versions v ON v.id = CASE WHEN w.scheduled_for <= now() THEN w.scheduled_version_id ELSE w.live_version_id END
  LEFT JOIN programmes p ON p.id = w.programme_id
  WHERE w.archived_at IS NULL AND (w.expires_at IS NULL OR w.expires_at > now()) AND (w.type <> 'programme' OR p.status = 'active');

CREATE TABLE web_redirects (
  from_path text PRIMARY KEY CHECK (from_path ~ '^/'),
  to_path text NOT NULL,
  permanent boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_path <> to_path)
);

CREATE TABLE website_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  whatsapp_number text,
  admissions_email text,
  social_links jsonb NOT NULL DEFAULT '{}',
  navigation jsonb NOT NULL DEFAULT '[]',
  prospectus_media_id uuid REFERENCES media_assets(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO website_settings DEFAULT VALUES;
ALTER TABLE campuses ADD COLUMN whatsapp text, ADD COLUMN map_url text CHECK (map_url ~ '^https://');

-- No IP address and no account. visit_id is a random value kept only when the visitor agreed to it.
CREATE TABLE web_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('page_view','programme_view','whatsapp_click','apply_click','enquiry_start','download','web_vital')),
  path text NOT NULL,
  programme_id uuid REFERENCES programmes(id),
  metric text,
  value numeric,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  referrer_host text,
  device text CHECK (device IN ('mobile','tablet','desktop')),
  visit_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON web_events (occurred_at, type);
`);
  await grant(knex, PERMISSIONS, GRANTS);
  for (const [i, [slug, title]] of Object.entries(PAGES).entries()) {
    const [w] = await knex('web_content').insert({ type: 'page', slug, sort_order: i }).returning('id');
    await knex('web_content_versions').insert({ content_id: w.id, version: 1, title });
  }
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex.raw(`
ALTER TABLE campuses DROP COLUMN whatsapp, DROP COLUMN map_url;
DROP VIEW web_live;
ALTER TABLE web_content DROP CONSTRAINT web_content_live_version_id_id_fkey, DROP CONSTRAINT web_content_scheduled_version_id_id_fkey;
DROP TABLE web_events, website_settings, web_redirects, web_content_versions, web_content, media_assets;
`);
};
