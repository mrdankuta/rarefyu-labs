-- Auth + guided-lab tables (spec #70/#71). IDEMPOTENT and ADDITIVE: every statement is CREATE ... IF NOT EXISTS or
-- ADD COLUMN IF NOT EXISTS. It never drops, renames, retypes or rewrites anything, so it is safe to run on a database
-- that already holds data, and safe to run again. Apply with: bun packages/auth/src/migrate.ts (see vps-deploy-notes.md).
-- Column names are snake_case; src/schema.ts maps them to better-auth's camelCase keys.

CREATE TABLE IF NOT EXISTS "user" (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  created_at timestamp NOT NULL DEFAULT now()
);
-- Pre-existing "user" tables (made by the old schema) gain what better-auth needs. Defaults keep existing rows valid.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS image text;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT now();
-- The role the admin guard reads: 'user' (default) or 'admin'. Set only by an operator in SQL, never by sign-up.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user';

CREATE TABLE IF NOT EXISTS session (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  expires_at timestamp NOT NULL
);
ALTER TABLE session ADD COLUMN IF NOT EXISTS token text;
ALTER TABLE session ADD COLUMN IF NOT EXISTS created_at timestamp NOT NULL DEFAULT now();
ALTER TABLE session ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT now();
ALTER TABLE session ADD COLUMN IF NOT EXISTS ip_address text;
ALTER TABLE session ADD COLUMN IF NOT EXISTS user_agent text;
ALTER TABLE session ADD COLUMN IF NOT EXISTS active_organization_id text;
CREATE UNIQUE INDEX IF NOT EXISTS session_token_key ON session (token);
CREATE INDEX IF NOT EXISTS session_user_id_idx ON session (user_id);

CREATE TABLE IF NOT EXISTS account (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamp,
  refresh_token_expires_at timestamp,
  scope text,
  password text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS account_user_id_idx ON account (user_id);

CREATE TABLE IF NOT EXISTS verification (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamp NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS verification_identifier_idx ON verification (identifier);

CREATE TABLE IF NOT EXISTS organization (
  id text PRIMARY KEY,
  name text NOT NULL,
  slug text UNIQUE,
  created_at timestamp NOT NULL DEFAULT now()
);
ALTER TABLE organization ADD COLUMN IF NOT EXISTS logo text;
ALTER TABLE organization ADD COLUMN IF NOT EXISTS metadata text;

CREATE TABLE IF NOT EXISTS member (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member',
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS member_user_id_idx ON member (user_id);

CREATE TABLE IF NOT EXISTS invitation (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text DEFAULT 'member',
  status text NOT NULL DEFAULT 'pending',
  expires_at timestamp NOT NULL,
  inviter_id text REFERENCES "user"(id)
);
ALTER TABLE invitation ADD COLUMN IF NOT EXISTS created_at timestamp NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS guided_session (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id),
  organization_id text REFERENCES organization(id),
  track text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS attempt (
  id text PRIMARY KEY,
  guided_session_id text REFERENCES guided_session(id),
  user_id text NOT NULL REFERENCES "user"(id),
  track text NOT NULL,
  step text NOT NULL,
  pass integer NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS progress (
  user_id text NOT NULL REFERENCES "user"(id),
  track text NOT NULL,
  step text NOT NULL,
  passed_at timestamp NOT NULL DEFAULT now()
);
