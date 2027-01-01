// The template's fee screens bill only amounts that a second person approved, like fee schedules (brief, sections 3 and 13).
export const up = (knex) => knex.raw(`
ALTER TABLE class_fees ADD COLUMN approval_id uuid REFERENCES approval_requests(id);
-- Structures saved before this rule have no approval on record. They stop billing until someone approves them.
UPDATE fee_structures SET status = 'draft' WHERE category <> 'schedule' AND approval_id IS NULL;
ALTER TABLE fee_structures ALTER COLUMN status SET DEFAULT 'draft',
  ADD CONSTRAINT active_fees_are_approved CHECK (status <> 'active' OR approval_id IS NOT NULL);
`);

export const down = (knex) => knex.raw(`
ALTER TABLE fee_structures DROP CONSTRAINT active_fees_are_approved, ALTER COLUMN status SET DEFAULT 'active';
UPDATE fee_structures SET status = 'active' WHERE category <> 'schedule';
ALTER TABLE class_fees DROP COLUMN approval_id;
`);
