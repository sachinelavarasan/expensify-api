-- Custom SQL migration file, put you code below! --
-- KanakkuKit server sync (app docs/SERVER_SYNC_PLAN.md). Additive only: two new
-- tables; nothing existing is changed. Deleting a user deletes their rows.
CREATE TABLE IF NOT EXISTS "kk_sync_state" (
	"kk_ss_user_id" uuid PRIMARY KEY NOT NULL,
	"kk_ss_last_seq" bigint DEFAULT 0 NOT NULL,
	"kk_ss_updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kk_sync_state_kk_ss_user_id_exp_users_exp_us_id_fk" FOREIGN KEY ("kk_ss_user_id") REFERENCES "public"."exp_users"("exp_us_id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kk_rows" (
	"kk_rw_user_id" uuid NOT NULL,
	"kk_rw_table" varchar(48) NOT NULL,
	"kk_rw_row_id" varchar(64) NOT NULL,
	"kk_rw_data" jsonb NOT NULL,
	"kk_rw_updated_at" bigint NOT NULL,
	"kk_rw_updated_by" varchar(64) DEFAULT '' NOT NULL,
	"kk_rw_seq" bigint NOT NULL,
	CONSTRAINT "kk_rows_kk_rw_user_id_kk_rw_table_kk_rw_row_id_pk" PRIMARY KEY("kk_rw_user_id","kk_rw_table","kk_rw_row_id"),
	CONSTRAINT "kk_rows_kk_rw_user_id_exp_users_exp_us_id_fk" FOREIGN KEY ("kk_rw_user_id") REFERENCES "public"."exp_users"("exp_us_id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kk_rows_user_seq_idx" ON "kk_rows" USING btree ("kk_rw_user_id","kk_rw_seq");
