-- KanakkuKit's own sign-ins, so KanakkuKit stops reading and writing exp_users.
-- Same ids as exp_users (every KK table's user_id already holds that id) and
-- the same password hashes, so people keep their password. Filled by the
-- admin copy route (POST /v2/admin/copy-expensify); new KanakkuKit accounts
-- will be created here directly once auth moves over.
-- No foreign keys: the data tables key on user_id only.

CREATE TABLE IF NOT EXISTS kk_users (
  kk_us_id uuid PRIMARY KEY,
  kk_us_email text NOT NULL,
  kk_us_name text,
  kk_us_password_hash text,
  kk_us_email_verified boolean NOT NULL DEFAULT false,
  kk_us_otp_code_hash text,
  kk_us_otp_purpose varchar(32),
  kk_us_otp_expires_at timestamptz,
  kk_us_otp_attempts integer NOT NULL DEFAULT 0,
  -- Where the account came from: 'expensify' (copied) or 'kanakkukit'.
  kk_us_source varchar(16) NOT NULL DEFAULT 'kanakkukit',
  kk_us_created_at timestamptz NOT NULL DEFAULT now(),
  kk_us_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS kk_users_email_idx ON kk_users (lower(kk_us_email));

-- KanakkuKit accounts deleted in the app. The admin copy from Expensify
-- skips these, so a deleted account doesn't come back, without touching the
-- Expensify sign-in itself.
-- Only the id and a SHA-256 of the lowercase email: no personal data kept.
-- Signing up again in KanakkuKit makes a new, separate account.
CREATE TABLE IF NOT EXISTS kk_deleted_logins (
  kk_dl_user_id uuid PRIMARY KEY,
  kk_dl_email_sha256 varchar(64) NOT NULL,
  kk_dl_deleted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kk_deleted_logins_email_idx ON kk_deleted_logins (kk_dl_email_sha256);
