-- KanakkuKit database, initial schema. Generated from src/kk-database/tables.ts.
-- One table per synced app table; see that file for the column rules.

CREATE TABLE IF NOT EXISTS sync_state (
  user_id uuid PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "profile" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "name" text,
  "currency" text,
  "default_transaction" bigint,
  "default_grouping" text,
  "profile_image_path" text,
  "onboarded" bigint,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "profile_user_seq_idx" ON "profile" (user_id, seq);

CREATE TABLE IF NOT EXISTS "settings" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "value" text,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "settings_user_seq_idx" ON "settings" (user_id, seq);

CREATE TABLE IF NOT EXISTS "categories" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "label" text,
  "icon" text,
  "icon_bg_color" text,
  "transaction_type" bigint,
  "sort_order" bigint,
  "is_system" bigint,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "categories_user_seq_idx" ON "categories" (user_id, seq);

CREATE TABLE IF NOT EXISTS "accounts" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "name" text,
  "opening_balance_minor" bigint,
  "currency" text,
  "type" text,
  "icon" text,
  "color" text,
  "is_primary" bigint,
  "is_active" bigint,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "accounts_user_seq_idx" ON "accounts" (user_id, seq);

CREATE TABLE IF NOT EXISTS "transactions" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "title" text,
  "amount_minor" bigint,
  "date" text,
  "time" text,
  "note" text,
  "transaction_type" bigint,
  "category_id" text,
  "account_id" text,
  "tags" text,
  "attachment_path" text,
  "transfer_group_id" text,
  "transfer_direction" text,
  "created_at" bigint,
  "deleted_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "transactions_user_seq_idx" ON "transactions" (user_id, seq);

CREATE TABLE IF NOT EXISTS "starred_transactions" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "starred_transactions_user_seq_idx" ON "starred_transactions" (user_id, seq);

CREATE TABLE IF NOT EXISTS "budgets" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "category_id" text,
  "amount_minor" bigint,
  "month" text,
  "rollover" bigint,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "budgets_user_seq_idx" ON "budgets" (user_id, seq);

CREATE TABLE IF NOT EXISTS "recurring_transactions" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "title" text,
  "amount_minor" bigint,
  "note" text,
  "category_id" text,
  "transaction_type" bigint,
  "account_id" text,
  "frequency" text,
  "start_date" text,
  "end_date" text,
  "next_due_date" text,
  "is_active" bigint,
  "reminder_enabled" bigint,
  "reminder_days_before" bigint,
  "reminder_time" text,
  "kind" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "recurring_transactions_user_seq_idx" ON "recurring_transactions" (user_id, seq);

CREATE TABLE IF NOT EXISTS "debts" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "person_name" text,
  "direction" text,
  "amount_minor" bigint,
  "due_date" text,
  "note" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "debts_user_seq_idx" ON "debts" (user_id, seq);

CREATE TABLE IF NOT EXISTS "debt_repayments" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "debt_id" text,
  "amount_minor" bigint,
  "date" text,
  "note" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "debt_repayments_user_seq_idx" ON "debt_repayments" (user_id, seq);

CREATE TABLE IF NOT EXISTS "goals" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "name" text,
  "target_amount_minor" bigint,
  "target_date" text,
  "icon" text,
  "color" text,
  "note" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "goals_user_seq_idx" ON "goals" (user_id, seq);

CREATE TABLE IF NOT EXISTS "goal_contributions" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "goal_id" text,
  "amount_minor" bigint,
  "date" text,
  "account_id" text,
  "note" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "goal_contributions_user_seq_idx" ON "goal_contributions" (user_id, seq);

CREATE TABLE IF NOT EXISTS "merchant_aliases" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "clean" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "merchant_aliases_user_seq_idx" ON "merchant_aliases" (user_id, seq);

CREATE TABLE IF NOT EXISTS "ai_summaries" (
  user_id uuid NOT NULL,
  id text NOT NULL,
  "data_hash" text,
  "summary" text,
  "created_at" bigint,
  updated_at bigint NOT NULL,
  updated_by text,
  tombstone bigint NOT NULL DEFAULT 0,
  seq bigint NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS "ai_summaries_user_seq_idx" ON "ai_summaries" (user_id, seq);

-- For the web app and reports: a user's transactions by date.
CREATE INDEX IF NOT EXISTS "transactions_user_date_idx" ON "transactions" (user_id, "date");
