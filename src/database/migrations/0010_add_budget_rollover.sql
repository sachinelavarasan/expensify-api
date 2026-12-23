-- Custom SQL migration file, put you code below! --
ALTER TABLE "exp_budgets" ADD COLUMN IF NOT EXISTS "exp_bg_rollover" boolean NOT NULL DEFAULT false;
