// When each background job and the nightly backup last ran, for monitoring.
export const up = (knex) => knex.raw(`
CREATE TABLE job_runs (
  name text PRIMARY KEY,
  last_started_at timestamptz NOT NULL,
  last_succeeded_at timestamptz,
  last_error text,
  failures int NOT NULL DEFAULT 0
)`);
export const down = (knex) => knex.raw('DROP TABLE job_runs');
