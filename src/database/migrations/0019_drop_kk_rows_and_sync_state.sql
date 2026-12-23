-- Custom SQL migration file, put you code below! --
-- KanakkuKit sync data lives in its own database now (src/kk-database). The
-- main database's copies are no longer read or written by any code.
-- BEFORE RUNNING: `npm run kk:verify-copy` must print OK. This cannot be undone.
DROP TABLE IF EXISTS "kk_rows";
--> statement-breakpoint
DROP TABLE IF EXISTS "kk_sync_state";
