/**
 * Expensify export bundle (BackupService.exportUserData) -> KanakkuKit rows,
 * exactly as the phone's own import did it (kanakkukit apps/mobile
 * lib/migration.ts insertBundle), so copied rows are what a phone expects.
 * Pure: no database access.
 */
import type { KkTable } from '../kk-database/tables';

type Any = Record<string, any>;
export type KkRow = Record<string, unknown> & {
  id: string;
  updated_at: number;
  updated_by: string;
};
export type KkChange = { table: KkTable; row: KkRow };

/** Who wrote the copied rows (updated_by); also marks them in the data. */
export const COPY_WRITER = 'expensify-copy';

/** The phone's row-id rule (sync.service ROW_ID): rows outside it are refused. */
const ROW_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const UUID = /^[0-9a-fA-F-]{36}$/;

// Fixed-id default categories every phone seeds (kanakkukit
// packages/shared/src/categories.ts). Expensify's shared categories map onto
// these by label + type; keep in step with that file.
const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OTHERS_EXPENSE = cid(100);
const OTHERS_INCOME = cid(200);
const TRANSFER = cid(300);
// [id, label, type, icon, colour], as packages/shared/src/categories.ts.
const DEFAULTS: [string, string, number, string, string][] = [
  [cid(101), 'Food & Dining', 1, 'restaurant', '#FF7F50'],
  [cid(102), 'Groceries', 1, 'local-grocery-store', '#228B22'],
  [cid(103), 'Transport', 1, 'directions-car', '#4682B4'],
  [cid(104), 'Shopping', 1, 'shopping-bag', '#FF1493'],
  [cid(105), 'Bills & Utilities', 1, 'receipt-long', '#DAA520'],
  [cid(106), 'Rent', 1, 'home', '#7851A9'],
  [cid(107), 'Entertainment', 1, 'movie', '#6A5ACD'],
  [cid(108), 'Health', 1, 'local-hospital', '#DC143C'],
  [cid(109), 'Education', 1, 'school', '#4F46E5'],
  [cid(110), 'Travel', 1, 'flight', '#00BFA6'],
  [cid(111), 'Personal Care', 1, 'spa', '#B76E79'],
  [OTHERS_EXPENSE, 'Others', 1, 'more-horiz', '#808000'],
  [cid(201), 'Salary', 2, 'payments', '#068836'],
  [cid(202), 'Business', 2, 'business-center', '#2E8B57'],
  [cid(203), 'Freelance', 2, 'work', '#4CAF50'],
  [cid(204), 'Investments', 2, 'trending-up', '#22C55E'],
  [cid(205), 'Gifts', 2, 'card-giftcard', '#F472B6'],
  [cid(206), 'Refunds', 2, 'replay', '#7B61FF'],
  [OTHERS_INCOME, 'Others', 2, 'more-horiz', '#808000'],
  [TRANSFER, 'Transfer', 3, 'swap-horiz', '#2A3B8F'],
];
/** KanakkuKit's built-in categories (fixed ids every phone seeds). */
export const isBuiltInCategoryId = (id: string) => DEFAULTS.some(([d]) => d === id);

export const othersFor = (type: number) =>
  type === 3 ? TRANSFER : type === 2 ? OTHERS_INCOME : OTHERS_EXPENSE;

const key = (label: unknown, type: number) =>
  `${type}:${String(label ?? '')
    .trim()
    .toLowerCase()}`;

// Expensify defaults that are KanakkuKit built-ins under another name.
const ALIASES = new Map<string, string>([
  [key('Health & Medical', 1), cid(108)],
  [key('Rent & Housing', 1), cid(106)],
  [key('Refund', 2), cid(206)],
]);

// Expensify defaults filed under the wrong type. The app doesn't seed them, so
// they're copied only for users whose records use them.
const NOT_APP_DEFAULTS = new Set([
  key('Salary', 1),
  key('Medical', 2),
  key('Online Shopping', 2),
  key('Restaurant', 2),
]);

/** The KanakkuKit default with this label + type (case ignored, aliases too), if any. */
export function kkDefaultFor(label: unknown, type: number): string | null {
  const k = key(label, type);
  return DEFAULTS.find(([, dl, dt]) => key(dl, dt) === k)?.[0] ?? ALIASES.get(k) ?? null;
}

/**
 * Expensify's default categories (shared rows, no user id) in KanakkuKit, by
 * fixed id, so the server and the app agree on one id per category:
 *  - same name + type as a KanakkuKit built-in (Groceries, Others, Transfer...)
 *    -> that built-in's fixed id; nothing is copied or hidden;
 *    and the near-duplicates in ALIASES (Health & Medical -> Health...);
 *  - no KanakkuKit match -> copied under Expensify's own id. The app seeds
 *    these same ids too (packages/shared/src/categories.ts), so a phone that
 *    seeded one first and the copy written here are the same row, not two.
 *    The misfiled ones the app doesn't seed (NOT_APP_DEFAULTS) are copied only
 *    when `used` (the user's records' shared categories) holds them.
 * A shared row with an id the phone would refuse maps to Others.
 */
export function planDefaultCategories(globals: Any[], used: ReadonlySet<string>, now = Date.now()) {
  const map = new Map<string, string>();
  const rows: KkRow[] = [];
  for (const g of globals) {
    const type = Number(g.exp_tc_transaction_type) || 1;
    const builtIn = kkDefaultFor(g.exp_tc_label, type);
    if (builtIn || !ROW_ID.test(String(g.exp_tc_id))) {
      map.set(g.exp_tc_id, builtIn ?? othersFor(type));
      continue;
    }
    if (NOT_APP_DEFAULTS.has(key(g.exp_tc_label, type)) && !used.has(g.exp_tc_id)) continue;
    map.set(g.exp_tc_id, g.exp_tc_id);
    rows.push({
      id: g.exp_tc_id,
      label: g.exp_tc_label,
      icon: g.exp_tc_icon ?? null,
      icon_bg_color: g.exp_tc_icon_bg_color ?? null,
      transaction_type: type,
      sort_order: Number(g.exp_tc_sort_order) || 1,
      is_system: 0,
      tombstone: 0,
      created_at: toMs(g.exp_tc_created_at, now),
      updated_at: Math.max(toMs(g.exp_tc_updated_at ?? g.exp_tc_created_at, now), 1),
      updated_by: COPY_WRITER,
    });
  }
  return { map, rows };
}

// ------------------------------------------------------------------ helpers

function toMs(value: unknown, fallback: number): number {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : fallback;
  if (typeof value !== 'string' || !value) return fallback;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? ms : fallback;
}

function day(value: unknown): string | null {
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : null;
  if (typeof value !== 'string' || !value) return null;
  return value.slice(0, 10);
}

function tagsOf(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value.filter((t) => typeof t === 'string'));
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return JSON.stringify(parsed.filter((t) => typeof t === 'string'));
    } catch {
      // Postgres array literal: {a,b}
      const inner = value.replace(/^\{|\}$/g, '');
      return JSON.stringify(inner ? inner.split(',').map((t) => t.replace(/^"|"$/g, '')) : []);
    }
  }
  return '[]';
}

function extOf(url: string) {
  const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(url);
  return m ? m[1].toLowerCase() : 'jpg';
}

/** The app's utils/money.ts: scale 100 for every currency; ¥/JPY round to whole units. */
const ZERO_DECIMALS = new Set(['¥', 'JPY']);

/** "1234.567" -> minor units, rounded half-up like the app; null if not a number. */
function toMinor(
  value: unknown,
  currency: string | null,
): { minor: number; rounded: boolean } | null {
  const text = (value === null || value === undefined ? '0' : String(value))
    .replace(/,/g, '')
    .trim();
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (!m[2] && !m[3])) return null;
  const places = currency && ZERO_DECIMALS.has(currency) ? 0 : 2;
  const sign = m[1] === '-' ? -1 : 1;
  const intPart = m[2] || '0';
  const frac = m[3] ?? '';
  const kept = frac.slice(0, places).padEnd(places, '0');
  const dropped = frac.slice(places);
  let units = BigInt(intPart + kept);
  if (dropped && dropped[0] >= '5') units += 1n;
  // Back to scale 100 when rounding to whole units.
  const minor = Number(places === 0 ? units * 100n : units) * sign;
  return { minor: Object.is(minor, -0) ? 0 : minor, rounded: /[1-9]/.test(dropped) };
}

// ------------------------------------------------------------------ mapping

export type MappedBundle = {
  changes: KkChange[];
  /** Transactions whose attachment should be copied: row is mutated once copied. */
  files: { row: KkRow; url: string; path: string }[];
  counts: Record<string, number>;
  notes: string[];
};

export function mapBundle(b: Any, now = Date.now(), globals?: Any[]): MappedBundle {
  const by = COPY_WRITER;
  const notes: string[] = [];
  const u: Any = b.user ?? {};
  const currency: string | null = u.exp_us_currency ?? null;

  let rounded = 0;
  let badAmounts = 0;
  const minor = (value: unknown) => {
    const r = toMinor(value, currency);
    if (!r) {
      badAmounts += 1;
      return 0;
    }
    if (r.rounded) rounded += 1;
    return r.minor;
  };
  const stampOf = (updated?: unknown, created?: unknown) => ({
    created_at: toMs(created, now),
    updated_at: Math.max(toMs(updated ?? created, now), 1),
    updated_by: by,
  });

  const owned = new Set<string>((b.categories ?? []).map((c: Any) => c.exp_tc_id));
  // All of Expensify's defaults when given (planDefaultCategories), else only
  // the ones this user's records use, mapped by name (the phone import's rule).
  const plan = globals
    ? planDefaultCategories(
        globals,
        new Set((b.globalCategoryRefs ?? []).map((r: Any) => String(r.exp_tc_id))),
        now,
      )
    : null;
  const catMap = new Map<string, string>(plan?.map ?? []);
  for (const ref of b.globalCategoryRefs ?? []) {
    if (catMap.has(ref.exp_tc_id)) continue;
    const type = Number(ref.exp_tc_transaction_type);
    catMap.set(ref.exp_tc_id, kkDefaultFor(ref.exp_tc_label, type) ?? othersFor(type));
  }
  const cat = (id: string, type: number) =>
    catMap.get(id) ?? (owned.has(id) ? id : othersFor(type));

  const changes: KkChange[] = [];
  const files: MappedBundle['files'] = [];
  const add = (table: KkTable, row: KkRow) => changes.push({ table, row });

  add('profile', {
    id: 'me',
    name: u.exp_us_name ?? null,
    currency,
    default_transaction: Number(u.exp_us_default_transaction) || 1,
    default_grouping: u.exp_us_default_grouping || 'month',
    profile_image_path: null,
    onboarded: 1,
    tombstone: 0,
    created_at: toMs(u.exp_us_created_at, now),
    updated_at: now,
    updated_by: by,
  });
  if (typeof u.exp_us_profile_url === 'string' && u.exp_us_profile_url) {
    notes.push('Profile photo not copied (receipts only).');
  }

  for (const c of b.categories ?? []) {
    add('categories', {
      id: c.exp_tc_id,
      label: c.exp_tc_label,
      icon: c.exp_tc_icon ?? null,
      icon_bg_color: c.exp_tc_icon_bg_color ?? null,
      transaction_type: Number(c.exp_tc_transaction_type) || 1,
      sort_order: Number(c.exp_tc_sort_order) || 1,
      is_system: 0,
      tombstone: 0,
      ...stampOf(c.exp_tc_updated_at, c.exp_tc_created_at),
    });
  }
  for (const row of plan?.rows ?? []) {
    if (!owned.has(row.id)) add('categories', row);
  }

  const txs: Any[] = b.transactions ?? [];
  // Opening balance = Expensify's running balance minus what the copied live
  // transactions add up to, so KanakkuKit computes the same balance.
  const net = new Map<string, number>();
  const txRows: KkRow[] = [];
  for (const t of txs) {
    const type = Number(t.exp_ts_transaction_type) || 1;
    const amount = minor(t.exp_ts_amount);
    const accountId: string | null = t.exp_ts_bank_account_id ?? null;
    const direction: string | null = t.exp_ts_transfer_direction ?? null;
    const row: KkRow = {
      id: t.exp_ts_id,
      title: t.exp_ts_title ?? '',
      amount_minor: amount,
      date: day(t.exp_ts_date) ?? '1970-01-01',
      time: t.exp_ts_time ?? '',
      note: t.exp_ts_note ?? null,
      transaction_type: type,
      category_id: cat(t.exp_ts_category, type),
      account_id: accountId,
      tags: tagsOf(t.exp_ts_tags),
      attachment_path: null,
      transfer_group_id: t.exp_ts_transfer_group_id ?? null,
      transfer_direction: direction,
      deleted_at: t.exp_ts_deleted_at ? toMs(t.exp_ts_deleted_at, now) : null,
      tombstone: 0,
      ...stampOf(t.exp_ts_updated_at, t.exp_ts_created_at),
    };
    txRows.push(row);
    add('transactions', row);
    if (accountId && !row.deleted_at) {
      const signed = type === 1 || (type === 3 && direction === 'out') ? -amount : amount;
      net.set(accountId, (net.get(accountId) ?? 0) + signed);
    }
    const url = t.exp_ts_attachment_url;
    if (typeof url === 'string' && /^https:\/\//.test(url) && UUID.test(row.id)) {
      // Fixed per transaction, so a re-run reuses the same stored file.
      files.push({ row, url, path: `attachments/${row.id}.${extOf(url)}` });
    }
  }

  for (const a of b.accounts ?? []) {
    add('accounts', {
      id: a.exp_ba_id,
      name: a.exp_ba_name,
      opening_balance_minor: minor(a.exp_ba_balance) - (net.get(a.exp_ba_id) ?? 0),
      currency: a.exp_ba_currency || 'INR',
      type: a.exp_ba_type || 'bank',
      icon: a.exp_ba_icon ?? null,
      color: a.exp_ba_color ?? null,
      is_primary: a.exp_ba_is_primary ? 1 : 0,
      is_active: Number(a.exp_ba_is_active ?? 1) === 0 ? 0 : 1,
      tombstone: a.exp_ba_is_deleted ? 1 : 0,
      ...stampOf(a.exp_ba_updated_at, a.exp_ba_created_at),
    });
  }

  const liveTx = new Set(txs.map((t) => t.exp_ts_id));
  let starred = 0;
  for (const s of b.starredTransactions ?? []) {
    if (!liveTx.has(s.exp_st_transaction_id)) continue;
    starred += 1;
    add('starred_transactions', {
      id: s.exp_st_transaction_id,
      tombstone: 0,
      ...stampOf(s.exp_st_created_at, s.exp_st_created_at),
    });
  }

  for (const g of b.budgets ?? []) {
    add('budgets', {
      id: g.exp_bg_id,
      category_id: cat(g.exp_bg_category_id, 1),
      amount_minor: minor(g.exp_bg_amount),
      month: (day(g.exp_bg_date) ?? '1970-01-01').slice(0, 7) + '-01',
      rollover: g.exp_bg_rollover ? 1 : 0,
      tombstone: 0,
      ...stampOf(g.exp_bg_updated_at, g.exp_bg_created_at),
    });
  }

  for (const r of b.recurringTransactions ?? []) {
    const type = Number(r.exp_rt_transaction_type_id) || 1;
    const start = day(r.exp_rt_start_date) ?? new Date(now).toISOString().slice(0, 10);
    add('recurring_transactions', {
      id: r.exp_rt_id,
      title: r.exp_rt_title,
      amount_minor: minor(r.exp_rt_amount),
      note: r.exp_rt_note ?? null,
      category_id: cat(r.exp_rt_category_id, type),
      transaction_type: type,
      account_id: r.exp_rt_bank_account_id ?? null,
      frequency: r.exp_rt_frequency,
      start_date: start,
      end_date: day(r.exp_rt_end_date),
      next_due_date: day(r.exp_rt_next_due_date) ?? start,
      is_active: r.exp_rt_is_active ? 1 : 0,
      reminder_enabled: r.exp_rt_reminder_enabled ? 1 : 0,
      reminder_days_before: Number(r.exp_rt_reminder_days_before) || 0,
      reminder_time: r.exp_rt_reminder_time ?? null,
      kind: r.exp_rt_kind === 'reminder' ? 'reminder' : 'recurring',
      tombstone: 0,
      ...stampOf(r.exp_rt_updated_at, r.exp_rt_created_at),
    });
  }

  let repayments = 0;
  for (const d of b.debts ?? []) {
    const gone = d.exp_dt_deleted_at ? 1 : 0;
    add('debts', {
      id: d.exp_dt_id,
      person_name: d.exp_dt_person_name,
      direction: d.exp_dt_direction,
      amount_minor: minor(d.exp_dt_amount),
      due_date: day(d.exp_dt_due_date),
      note: d.exp_dt_note ?? null,
      tombstone: gone,
      ...stampOf(d.exp_dt_updated_at, d.exp_dt_created_at),
    });
    for (const p of d.repayments ?? []) {
      repayments += 1;
      add('debt_repayments', {
        id: p.exp_dr_id,
        debt_id: d.exp_dt_id,
        amount_minor: minor(p.exp_dr_amount),
        date: day(p.exp_dr_date) ?? '1970-01-01',
        note: p.exp_dr_note ?? null,
        tombstone: gone,
        ...stampOf(p.exp_dr_created_at, p.exp_dr_created_at),
      });
    }
  }

  let contributions = 0;
  for (const g of b.goals ?? []) {
    const gone = g.exp_gl_deleted_at ? 1 : 0;
    add('goals', {
      id: g.exp_gl_id,
      name: g.exp_gl_name,
      target_amount_minor: minor(g.exp_gl_target_amount),
      target_date: day(g.exp_gl_target_date),
      icon: g.exp_gl_icon ?? null,
      color: g.exp_gl_color ?? null,
      note: g.exp_gl_note ?? null,
      tombstone: gone,
      ...stampOf(g.exp_gl_updated_at, g.exp_gl_created_at),
    });
    for (const c of g.contributions ?? []) {
      contributions += 1;
      add('goal_contributions', {
        id: c.exp_gc_id,
        goal_id: g.exp_gl_id,
        amount_minor: minor(c.exp_gc_amount),
        date: day(c.exp_gc_date) ?? '1970-01-01',
        account_id: c.exp_gc_account_id ?? null,
        note: c.exp_gc_note ?? null,
        tombstone: gone,
        ...stampOf(c.exp_gc_created_at, c.exp_gc_created_at),
      });
    }
  }

  // Merchant aliases are keyed by the raw title; sync only takes ids of
  // [A-Za-z0-9_.:-]{1,64}, so most (spaces) can't be stored. They're a cache:
  // the phone asks the AI again when it needs one.
  let aliases = 0;
  let aliasesDropped = 0;
  for (const m of b.merchantAliases ?? []) {
    if (typeof m.exp_ma_raw !== 'string' || typeof m.exp_ma_clean !== 'string') continue;
    const id = m.exp_ma_raw.trim().slice(0, 200);
    if (!ROW_ID.test(id)) {
      aliasesDropped += 1;
      continue;
    }
    aliases += 1;
    add('merchant_aliases', {
      id,
      clean: m.exp_ma_clean,
      tombstone: 0,
      ...stampOf(m.exp_ma_created_at, m.exp_ma_created_at),
    });
  }
  if (aliasesDropped)
    notes.push(`${aliasesDropped} merchant name cache entries skipped (id not syncable).`);

  for (const s of b.aiSummaries ?? []) {
    add('ai_summaries', {
      id: s.exp_ais_month,
      data_hash: s.exp_ais_data_hash,
      summary: s.exp_ais_summary,
      tombstone: 0,
      ...stampOf(s.exp_ais_created_at, s.exp_ais_created_at),
    });
  }

  // Rows the server would refuse: report instead of failing the whole user.
  const bad = changes.filter((c) => typeof c.row.id !== 'string' || !ROW_ID.test(c.row.id));
  if (bad.length) {
    notes.push(
      `${bad.length} rows skipped with an unsyncable id (${[...new Set(bad.map((c) => c.table))].join(', ')}).`,
    );
  }
  if (rounded)
    notes.push(`${rounded} amounts had more decimals than the currency and were rounded.`);
  if (badAmounts) notes.push(`${badAmounts} amounts were not numbers and were stored as 0.`);

  return {
    changes: changes.filter((c) => !bad.includes(c)),
    files,
    counts: {
      accounts: (b.accounts ?? []).length,
      categories: (b.categories ?? []).length,
      defaultCategories: plan?.rows.length ?? 0,
      transactions: txs.length,
      starred,
      budgets: (b.budgets ?? []).length,
      recurring: (b.recurringTransactions ?? []).length,
      debts: (b.debts ?? []).length,
      repayments,
      goals: (b.goals ?? []).length,
      contributions,
      merchantAliases: aliases,
      aiSummaries: (b.aiSummaries ?? []).length,
      attachments: files.length,
    },
    notes,
  };
}
