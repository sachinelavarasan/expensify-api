-- Custom SQL migration file, put you code below! --
-- Additive only: cache table for the AI monthly summary.
CREATE TABLE IF NOT EXISTS "exp_ai_summaries" (
  "exp_ais_user_id" uuid NOT NULL REFERENCES "exp_users"("exp_us_id") ON DELETE CASCADE,
  "exp_ais_month" varchar(7) NOT NULL,
  "exp_ais_data_hash" varchar(64) NOT NULL,
  "exp_ais_summary" text NOT NULL,
  "exp_ais_created_at" timestamp DEFAULT now() NOT NULL,
  PRIMARY KEY ("exp_ais_user_id", "exp_ais_month")
);
