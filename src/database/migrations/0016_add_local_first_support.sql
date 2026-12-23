-- Custom SQL migration file, put you code below! --
-- Additive only (local-first app, plan §8/§9). Existing rows and v1 behaviour
-- are untouched: migrated_at is NULL for everyone until they migrate.
ALTER TABLE "exp_users" ADD COLUMN IF NOT EXISTS "exp_us_migrated_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "exp_devices" (
	"exp_dv_install_id" varchar(64) PRIMARY KEY NOT NULL,
	"exp_dv_push_token" varchar(255) NOT NULL,
	"exp_dv_platform" varchar(16),
	"exp_dv_app_version" varchar(32),
	"exp_dv_created_at" timestamp DEFAULT now() NOT NULL,
	"exp_dv_updated_at" timestamp DEFAULT now() NOT NULL
);
