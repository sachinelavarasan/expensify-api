-- Custom SQL migration file, put you code below! --
-- Additive only: new cache table for AI merchant-name cleanup on import.
CREATE TABLE IF NOT EXISTS "exp_merchant_aliases" (
  "exp_ma_user_id" uuid NOT NULL REFERENCES "exp_users"("exp_us_id") ON DELETE CASCADE,
  "exp_ma_raw" text NOT NULL,
  "exp_ma_clean" text NOT NULL,
  "exp_ma_created_at" timestamp DEFAULT now() NOT NULL,
  PRIMARY KEY ("exp_ma_user_id", "exp_ma_raw")
);
