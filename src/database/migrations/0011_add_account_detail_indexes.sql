-- Custom SQL migration file, put you code below! --
-- Additive only: two indexes, no data or column changes.

-- Account detail screen: rows of one account, newest first, paged.
-- Also serves that screen's count / income / expense totals.
CREATE INDEX IF NOT EXISTS "exp_transactions_account_date_idx"
  ON "exp_transactions" ("exp_ts_bank_account_id", "exp_ts_date" DESC, "exp_ts_created_at" DESC)
  WHERE "exp_ts_deleted_at" IS NULL;
--> statement-breakpoint
-- Transfer counterpart lookups (the self-join that shows "From -> To" on
-- every transaction list, and delete/restore of both transfer legs).
-- Without it each list query scans the whole transactions table.
CREATE INDEX IF NOT EXISTS "exp_transactions_transfer_group_idx"
  ON "exp_transactions" ("exp_ts_transfer_group_id")
  WHERE "exp_ts_transfer_group_id" IS NOT NULL;
