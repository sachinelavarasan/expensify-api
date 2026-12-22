/**
 * KanakkuKit's own database: one real table per synced app table, with the
 * same column names as the phone's SQLite schema (apps/mobile/lib/db/schema.ts
 * in the kanakkukit repo). Keep this list in step with the app's SYNCED_TABLES.
 *
 * Every table also has:
 *  - user_id  uuid    (exp_users id; no FK, that table lives in the main DB)
 *  - id       text    (the phone's id)            PK (user_id, id)
 *  - updated_at bigint, updated_by text, tombstone bigint (merge + deletes)
 *  - seq      bigint  (per-user change number; pulls ask "after N")
 *  - extra    jsonb   (fields this list doesn't know yet, e.g. from a newer
 *                      app version, or a value of the wrong type: kept, never
 *                      lost, and merged back into the row on pull)
 *
 * Typed columns are nullable on the server on purpose: the phone enforces its
 * own NOT NULLs, and a server-side constraint would only make a slightly odd
 * row from some app version block that user's sync forever.
 */
export type ColumnType = 'text' | 'int';

export const KK_TABLES = {
  profile: {
    name: 'text',
    currency: 'text',
    default_transaction: 'int',
    default_grouping: 'text',
    profile_image_path: 'text',
    onboarded: 'int',
    created_at: 'int',
  },
  settings: {
    value: 'text',
  },
  categories: {
    label: 'text',
    icon: 'text',
    icon_bg_color: 'text',
    transaction_type: 'int',
    sort_order: 'int',
    is_system: 'int',
    created_at: 'int',
  },
  accounts: {
    name: 'text',
    opening_balance_minor: 'int',
    currency: 'text',
    type: 'text',
    icon: 'text',
    color: 'text',
    is_primary: 'int',
    is_active: 'int',
    created_at: 'int',
  },
  transactions: {
    title: 'text',
    amount_minor: 'int',
    date: 'text',
    time: 'text',
    note: 'text',
    transaction_type: 'int',
    category_id: 'text',
    account_id: 'text',
    tags: 'text',
    attachment_path: 'text',
    transfer_group_id: 'text',
    transfer_direction: 'text',
    created_at: 'int',
    deleted_at: 'int',
  },
  starred_transactions: {
    created_at: 'int',
  },
  budgets: {
    category_id: 'text',
    amount_minor: 'int',
    month: 'text',
    rollover: 'int',
    created_at: 'int',
  },
  recurring_transactions: {
    title: 'text',
    amount_minor: 'int',
    note: 'text',
    category_id: 'text',
    transaction_type: 'int',
    account_id: 'text',
    frequency: 'text',
    start_date: 'text',
    end_date: 'text',
    next_due_date: 'text',
    is_active: 'int',
    reminder_enabled: 'int',
    reminder_days_before: 'int',
    reminder_time: 'text',
    kind: 'text',
    created_at: 'int',
  },
  debts: {
    person_name: 'text',
    direction: 'text',
    amount_minor: 'int',
    due_date: 'text',
    note: 'text',
    created_at: 'int',
  },
  debt_repayments: {
    debt_id: 'text',
    amount_minor: 'int',
    date: 'text',
    note: 'text',
    created_at: 'int',
  },
  goals: {
    name: 'text',
    target_amount_minor: 'int',
    target_date: 'text',
    icon: 'text',
    color: 'text',
    note: 'text',
    created_at: 'int',
  },
  goal_contributions: {
    goal_id: 'text',
    amount_minor: 'int',
    date: 'text',
    account_id: 'text',
    note: 'text',
    created_at: 'int',
  },
  merchant_aliases: {
    clean: 'text',
    created_at: 'int',
  },
  ai_summaries: {
    data_hash: 'text',
    summary: 'text',
    created_at: 'int',
  },
} as const satisfies Record<string, Record<string, ColumnType>>;

export type KkTable = keyof typeof KK_TABLES;
export const KK_TABLE_NAMES = Object.keys(KK_TABLES) as KkTable[];

/** Columns every table has, handled by the sync code itself. */
export const SYNC_COLUMNS = ['id', 'updated_at', 'updated_by', 'tombstone'] as const;

/** Double-quoted identifier (names come only from KK_TABLES, never from input). */
export const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
