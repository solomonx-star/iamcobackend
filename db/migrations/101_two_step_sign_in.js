// Two-step sign-in with an authenticator app. New roles need it unless they are marked otherwise.
export const up = (knex) =>
  knex.raw(`
ALTER TABLE roles ADD COLUMN mfa_required boolean NOT NULL DEFAULT true;
UPDATE roles SET mfa_required = false WHERE code IN ('lecturer','librarian');

CREATE TABLE user_mfa (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_encrypted text NOT NULL,
  enabled_at timestamptz,
  last_step bigint NOT NULL DEFAULT 0,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mfa_recovery_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES user_mfa(user_id) ON DELETE CASCADE,
  code_hash char(64) NOT NULL,
  used_at timestamptz
);
CREATE INDEX ON mfa_recovery_codes (user_id);
INSERT INTO permissions (code, description) VALUES ('approve.mfa_reset', 'Approve removing two-step sign-in from an account');
INSERT INTO role_permissions (role_code, permission_code) VALUES ('super_admin','approve.mfa_reset'), ('principal','approve.mfa_reset');
`);

export const down = (knex) =>
  knex.raw(`
DELETE FROM role_permissions WHERE permission_code = 'approve.mfa_reset';
DELETE FROM permissions WHERE code = 'approve.mfa_reset';
DROP TABLE mfa_recovery_codes, user_mfa;
ALTER TABLE roles DROP COLUMN mfa_required;
`);
