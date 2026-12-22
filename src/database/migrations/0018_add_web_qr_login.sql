-- KanakkuKit signed-in devices (phones and browsers) and web sign-in by QR. Additive only.
CREATE TABLE IF NOT EXISTS "kk_sessions" (
  "kk_se_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "kk_se_user_id" uuid NOT NULL,
  "kk_se_kind" varchar(8) NOT NULL,
  "kk_se_label" varchar(120) DEFAULT '' NOT NULL,
  "kk_se_created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "kk_se_last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "kk_se_expires_at" timestamp with time zone NOT NULL,
  "kk_se_revoked_at" timestamp with time zone,
  CONSTRAINT "kk_sessions_kk_se_user_id_exp_users_exp_us_id_fk"
    FOREIGN KEY ("kk_se_user_id") REFERENCES "public"."exp_users"("exp_us_id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kk_sessions_user_idx" ON "kk_sessions" USING btree ("kk_se_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kk_qr_logins" (
  "kk_ql_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "kk_ql_code_hash" varchar(64) NOT NULL,
  "kk_ql_poll_hash" varchar(64) NOT NULL,
  "kk_ql_status" varchar(16) DEFAULT 'pending' NOT NULL,
  "kk_ql_user_id" uuid,
  "kk_ql_label" varchar(120) DEFAULT '' NOT NULL,
  "kk_ql_ip" varchar(64) DEFAULT '' NOT NULL,
  "kk_ql_created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "kk_ql_expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "kk_qr_logins_kk_ql_code_hash_unique" UNIQUE ("kk_ql_code_hash"),
  CONSTRAINT "kk_qr_logins_kk_ql_poll_hash_unique" UNIQUE ("kk_ql_poll_hash"),
  CONSTRAINT "kk_qr_logins_kk_ql_user_id_exp_users_exp_us_id_fk"
    FOREIGN KEY ("kk_ql_user_id") REFERENCES "public"."exp_users"("exp_us_id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kk_qr_logins_expires_idx" ON "kk_qr_logins" USING btree ("kk_ql_expires_at");
