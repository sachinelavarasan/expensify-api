-- Custom SQL migration file, put you code below! --
-- Additive only: first-run onboarding flag.
-- Every user that exists now is treated as already onboarded (DEFAULT true
-- fills existing rows), then the default flips to false so only users who
-- sign up from here on are sent through onboarding.
ALTER TABLE "exp_users" ADD COLUMN IF NOT EXISTS "exp_us_onboarded" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE "exp_users" ALTER COLUMN "exp_us_onboarded" SET DEFAULT false;
