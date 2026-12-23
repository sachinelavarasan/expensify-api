-- Custom SQL migration file, put you code below! --
-- Additive only: savings goals and their contributions.
CREATE TABLE IF NOT EXISTS "exp_goals" (
  "exp_gl_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "exp_gl_user_id" uuid NOT NULL REFERENCES "exp_users"("exp_us_id") ON DELETE CASCADE,
  "exp_gl_name" text NOT NULL,
  "exp_gl_target_amount" text NOT NULL,
  "exp_gl_target_date" date,
  "exp_gl_icon" text,
  "exp_gl_color" text,
  "exp_gl_note" text,
  "exp_gl_created_at" timestamp NOT NULL DEFAULT now(),
  "exp_gl_updated_at" timestamp,
  "exp_gl_deleted_at" timestamp
);

CREATE TABLE IF NOT EXISTS "exp_goal_contributions" (
  "exp_gc_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "exp_gc_goal_id" uuid NOT NULL REFERENCES "exp_goals"("exp_gl_id") ON DELETE CASCADE,
  "exp_gc_amount" text NOT NULL,
  "exp_gc_date" date NOT NULL,
  "exp_gc_account_id" uuid REFERENCES "exp_bank_accounts"("exp_ba_id") ON DELETE SET NULL,
  "exp_gc_note" text,
  "exp_gc_created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "exp_goals_user_idx" ON "exp_goals" ("exp_gl_user_id");
CREATE INDEX IF NOT EXISTS "exp_goal_contributions_goal_idx" ON "exp_goal_contributions" ("exp_gc_goal_id");
