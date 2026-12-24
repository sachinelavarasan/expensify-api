-- Signed-in devices, web QR sign-in and push tokens: moved here from the main
-- database (kk_sessions, kk_qr_logins, exp_devices). Same columns, except:
--  - no foreign key to exp_users (accounts stay in the main database), so
--    account deletion removes these rows itself (KkDb.deleteUserData);
--  - kk_sessions.kk_se_revoke_reason: why a session ended ('user' = signed out
--    from Linked devices or on the device, 'limit' = oldest over the device
--    cap). Phones clear their data only for 'user'; NULL counts as 'user'.
--  - exp_devices is named kk_devices, with kk_dv_ columns.
-- Existing rows are copied once with: npm run kk:copy-sessions

CREATE TABLE IF NOT EXISTS kk_sessions (
  kk_se_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kk_se_user_id uuid NOT NULL,
  kk_se_kind varchar(8) NOT NULL,
  kk_se_label varchar(120) NOT NULL DEFAULT '',
  kk_se_created_at timestamptz NOT NULL DEFAULT now(),
  kk_se_last_seen_at timestamptz NOT NULL DEFAULT now(),
  kk_se_expires_at timestamptz NOT NULL,
  kk_se_revoked_at timestamptz,
  kk_se_revoke_reason varchar(16)
);
CREATE INDEX IF NOT EXISTS kk_sessions_user_idx ON kk_sessions (kk_se_user_id);

CREATE TABLE IF NOT EXISTS kk_qr_logins (
  kk_ql_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kk_ql_code_hash varchar(64) NOT NULL UNIQUE,
  kk_ql_poll_hash varchar(64) NOT NULL UNIQUE,
  kk_ql_status varchar(16) NOT NULL DEFAULT 'pending',
  kk_ql_user_id uuid,
  kk_ql_label varchar(120) NOT NULL DEFAULT '',
  kk_ql_ip varchar(64) NOT NULL DEFAULT '',
  kk_ql_created_at timestamptz NOT NULL DEFAULT now(),
  kk_ql_expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS kk_qr_logins_expires_idx ON kk_qr_logins (kk_ql_expires_at);

CREATE TABLE IF NOT EXISTS kk_devices (
  kk_dv_install_id varchar(64) PRIMARY KEY,
  kk_dv_push_token varchar(255) NOT NULL,
  kk_dv_platform varchar(16),
  kk_dv_app_version varchar(32),
  kk_dv_created_at timestamp NOT NULL DEFAULT now(),
  kk_dv_updated_at timestamp NOT NULL DEFAULT now()
);
