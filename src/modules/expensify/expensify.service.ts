/* eslint-disable prettier/prettier */
import { Injectable, HttpException, HttpStatus, BadRequestException } from '@nestjs/common';
import moment from 'moment';
import { createHash } from 'crypto';
import * as bcrypt from 'bcrypt';
import { StatementData, StatementTransaction } from './statement/monthly-statement.pdf';

import {
  CreateBankAccountDto,
  CreateBudgetDto,
  CreateDebtDto,
  CreateGoalContributionDto,
  CreateGoalDto,
  UpdateGoalDto,
  CreateRecurringTransactionDto,
  CreateRepaymentDto,
  CreateStarredTransactionDto,
  CreateTransferDto,
  TransactionDto,
  UpdateBudgetDto,
  UpdateDebtDto,
  UpdateRecurringTransactionDto,
} from './dto/auth.dto';
import { ExpensifyUserRepository } from '../../database/repositories/ExpensifyUser.repository';
import { ExpensifyTransactionsRepository } from '../../database/repositories/ExpensifyTransactions.repository';
import { ExpensifyTransactionsCategoryRepository } from '../../database/repositories/ExpensifyTransactionsCategory.repository';
import {
  InsertExpensifyBankAccounts,
  InsertExpensifyTransactionCategories,
  InsertExpensifyTransactions,
  SelectExpensifyTransactionCategories,
  SelectExpensifyUser,
} from '../../database/schemas/schema';
import { ExpensifyBankAccountRepository } from '../../database/repositories/ExpensifyBankAccounts.repository';
import { ExpStarredTransactionsRepository } from '../../database/repositories/ExpStarredTransactions.repository';
import { ExpensifyNotificationTokenRepository } from '../../database/repositories/ExpensifyNotificationToken.repository';
import { ExpensifyBudgetRepository } from '../../database/repositories/ExpBudget.repository';
import { RecurringTransactionsRepository } from '../../database/repositories/RecurringTransactions.repository';
import { DebtsRepository } from '../../database/repositories/Debts.repository';
import { GoalsRepository } from '../../database/repositories/Goals.repository';
import { StorageService } from '../../storage/storage.service';
import { GeminiService } from '../../ai/gemini.service';
import { MerchantAliasesRepository } from '../../database/repositories/MerchantAliases.repository';
import { AiSummariesRepository } from '../../database/repositories/AiSummaries.repository';
import { isNoisyTitle, normalizeTransactionTitle } from '../../common/utils/normalize-title.util';
import { KkDb } from '../../kk-database/kk-db';

const SUPPORTED_CURRENCIES = ['₹', '$', '€', '£', '¥'];

// exp_ais_created_at is a timestamp without time zone holding UTC wall time
// (always written from here as UTC); mark it as UTC so phones don't read it
// as local time ("written 6 hours ago" in IST).
const toUtcIso = (value: string) => moment.utc(value).toISOString();

@Injectable()
export class ExpensifyService {
  constructor(
    private kkDb: KkDb,
    private usersRepository: ExpensifyUserRepository,
    private expensifyTransactionsRepository: ExpensifyTransactionsRepository,
    private expensifyTransactionsCategoryRepository: ExpensifyTransactionsCategoryRepository,
    private expensifyBankAccountRepository: ExpensifyBankAccountRepository,
    private expStarredTransactionsRepository: ExpStarredTransactionsRepository,
    private expensifyNotificationTokenRepository: ExpensifyNotificationTokenRepository,
    private expensifyBudgetRepository: ExpensifyBudgetRepository,
    private recurringTransactionsRepository: RecurringTransactionsRepository,
    private debtsRepository: DebtsRepository,
    private goalsRepository: GoalsRepository,
    private merchantAliasesRepository: MerchantAliasesRepository,
    private aiSummariesRepository: AiSummariesRepository,
    private storageService: StorageService,
    private geminiService: GeminiService,
  ) {}

  async getAllTransactions(
    id: string,
    args: {
      startDate?: string;
      endDate?: string;
      transaction_type?: number;
      transaction_label?: string;
      accountId?: string;
      accountIds?: string[];
      minAmount?: string;
      maxAmount?: string;
      categoryIds?: string[];
      tags?: string[];
    },
  ) {
    return await this.expensifyTransactionsRepository.getAllTransactions(id, args);
  }
  /**
   * Everything the monthly statement PDF shows, for `month` (YYYY-MM).
   * Read-only: it only queries, never writes.
   */
  async getMonthlyStatement(userId: string, month: string): Promise<StatementData> {
    const start = moment(`${month}-01`, 'YYYY-MM-DD').startOf('month');
    const startDate = start.format('YYYY-MM-DD');
    const endDate = start.clone().add(1, 'month').format('YYYY-MM-DD'); // exclusive
    const prevMonth = start.clone().subtract(1, 'month').format('YYYY-MM');

    const [user, transactions, categoryRows, accounts, netSinceEnd, trend, aiRow] =
      await Promise.all([
        this.usersRepository.getOne({ user_id: userId }),
        this.expensifyTransactionsRepository.getAllTransactions(userId, { startDate, endDate }),
        this.expensifyTransactionsRepository.getAllTransactionsByCategory(userId, {
          startDate,
          endDate,
          transaction_type: 1,
        }),
        this.expensifyBankAccountRepository.getAllBankAccount(userId),
        this.expensifyTransactionsRepository.getNetByAccountSince(userId, endDate),
        this.expensifyTransactionsRepository.getMonthlyTrend(
          userId,
          start.clone().subtract(1, 'month').format('YYYY-MM-DD'),
        ),
        this.aiSummariesRepository.getOne(userId, start.format('YYYY-MM')),
      ]);

    const rows = this.toStatementRows(transactions);

    const income = rows.filter((t) => t.typeId === 2).reduce((sum, t) => sum + t.amount, 0);
    const expense = rows.filter((t) => t.typeId === 1).reduce((sum, t) => sum + t.amount, 0);
    const prevRow = trend.find((r) => r.month === prevMonth);
    const previousExpense = prevRow ? parseFloat(prevRow.expense ?? '0') || 0 : null;

    const accountRows = this.toStatementAccounts(accounts, rows, netSinceEnd);

    const categories = categoryRows
      .filter((c) => c.totalAmount > 0 || c.exp_bg_id)
      .map((c) => ({
        name: c.category,
        spent: c.totalAmount,
        budget: c.exp_bg_id ? Number(c.budgetAmount) : null,
      }))
      .sort((a, b) => b.spent - a.spent);

    return {
      month: start.format('YYYY-MM'),
      isPartial: moment().isSame(start, 'month'),
      userName: user?.exp_us_name ?? '',
      // App default when the user never picked one.
      currency: user?.exp_us_currency || '₹',
      income,
      expense,
      previousExpense,
      accounts: accountRows,
      categories,
      topExpenses: this.topExpenses(rows),
      transactions: rows,
      aiSummary: aiRow
        ? { text: aiRow.exp_ais_summary, generatedAt: toUtcIso(aiRow.exp_ais_created_at) }
        : null,
    };
  }

  /**
   * Same report as the monthly statement, for any date range (the Export
   * screen's PDF). `endDate` is inclusive. Summary, accounts and categories
   * cover every transaction type of the selected accounts; `transactionType`
   * only narrows the transaction list. Read-only. No budgets (they're
   * monthly) and no AI summary.
   */
  async getRangeStatement(
    userId: string,
    args: { startDate: string; endDate: string; accountIds?: string[]; transactionType?: number },
  ): Promise<StatementData> {
    const start = moment(args.startDate, 'YYYY-MM-DD');
    const endExclusive = moment(args.endDate, 'YYYY-MM-DD').add(1, 'day').format('YYYY-MM-DD');
    const accountFilter = args.accountIds?.length ? new Set(args.accountIds) : null;

    const [user, transactions, accounts, netSinceEnd] = await Promise.all([
      this.usersRepository.getOne({ user_id: userId }),
      this.expensifyTransactionsRepository.getAllTransactions(userId, {
        startDate: start.format('YYYY-MM-DD'),
        endDate: endExclusive,
        accountIds: args.accountIds?.length ? args.accountIds : undefined,
      }),
      this.expensifyBankAccountRepository.getAllBankAccount(userId),
      this.expensifyTransactionsRepository.getNetByAccountSince(userId, endExclusive),
    ]);

    const rows = this.toStatementRows(transactions);
    const income = rows.filter((t) => t.typeId === 2).reduce((sum, t) => sum + t.amount, 0);
    const expense = rows.filter((t) => t.typeId === 1).reduce((sum, t) => sum + t.amount, 0);

    const spentByCategory = new Map<string, number>();
    for (const t of rows) {
      if (t.typeId !== 1) continue;
      const name = t.category || 'Uncategorised';
      spentByCategory.set(name, (spentByCategory.get(name) ?? 0) + t.amount);
    }
    const categories = [...spentByCategory.entries()]
      .map(([name, spent]) => ({ name, spent, budget: null }))
      .sort((a, b) => b.spent - a.spent);

    const selectedAccounts = accounts.filter(
      (a) => !accountFilter || accountFilter.has(a.exp_ba_id),
    );

    return {
      month: start.format('YYYY-MM'),
      isPartial: false,
      userName: user?.exp_us_name ?? '',
      currency: user?.exp_us_currency || '₹',
      income,
      expense,
      previousExpense: null,
      accounts: this.toStatementAccounts(selectedAccounts, rows, netSinceEnd),
      categories,
      topExpenses: this.topExpenses(rows),
      transactions: args.transactionType
        ? rows.filter((t) => t.typeId === args.transactionType)
        : rows,
      aiSummary: null,
      range: {
        startDate: start.format('YYYY-MM-DD'),
        endDate: moment(args.endDate, 'YYYY-MM-DD').format('YYYY-MM-DD'),
        transactionType: args.transactionType,
        accountNames:
          accountFilter &&
          selectedAccounts.length < accounts.filter((a) => !a.exp_ba_is_deleted).length
            ? selectedAccounts.map((a) => a.exp_ba_name)
            : undefined,
      },
    };
  }

  private toStatementRows(
    transactions: Awaited<ReturnType<ExpensifyTransactionsRepository['getAllTransactions']>>,
  ): StatementTransaction[] {
    return transactions
      .map((t) => ({
        date: String(t.exp_ts_date).slice(0, 10),
        time: t.exp_ts_time,
        title: t.exp_ts_title,
        category: t.exp_ts_category || '',
        account: t.exp_ba_name || '',
        accountId: t.exp_ba_id,
        amount: parseFloat(t.exp_ts_amount) || 0,
        typeId: t.exp_tt_id,
        transferDirection: t.exp_ts_transfer_direction as 'in' | 'out' | null,
        counterpartAccount: t.exp_ts_transfer_counterpart_account_name,
      }))
      .sort((a, b) =>
        a.date === b.date
          ? (a.time || '').localeCompare(b.time || '')
          : a.date.localeCompare(b.date),
      );
  }

  // Live balance includes every transaction ever recorded, so the balance at
  // period end = live balance - net movement dated after the period.
  private toStatementAccounts(
    accounts: Awaited<ReturnType<ExpensifyBankAccountRepository['getAllBankAccount']>>,
    rows: StatementTransaction[],
    netSinceEnd: Map<string, number>,
  ) {
    const isInflow = (t: StatementTransaction) =>
      t.typeId === 2 || (t.typeId === 3 && t.transferDirection === 'in');
    const accountIdsWithActivity = new Set(rows.map((t) => t.accountId));
    return accounts
      .filter((a) => !a.exp_ba_is_deleted || accountIdsWithActivity.has(a.exp_ba_id))
      .map((a) => {
        const own = rows.filter((t) => t.accountId === a.exp_ba_id);
        const moneyIn = own.filter(isInflow).reduce((sum, t) => sum + t.amount, 0);
        const moneyOut = own.filter((t) => !isInflow(t)).reduce((sum, t) => sum + t.amount, 0);
        const closing = (parseFloat(a.exp_ba_balance) || 0) - (netSinceEnd.get(a.exp_ba_id) ?? 0);
        return {
          name: a.exp_ba_name,
          opening: closing - (moneyIn - moneyOut),
          moneyIn,
          moneyOut,
          closing,
        };
      });
  }

  private topExpenses(rows: StatementTransaction[]) {
    return rows
      .filter((t) => t.typeId === 1)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 5);
  }

  /**
   * "spent 450 on swiggy yesterday from hdfc" -> a draft transaction for the
   * add form (the user still reviews and saves it). One Gemini call per
   * explicit submit. Every field is validated; ids must be the user's own.
   */
  async parseQuickAdd(userId: string, text: string, today: string) {
    const [categories, accounts] = await Promise.all([
      this.expensifyTransactionsCategoryRepository.getAllCategories(userId),
      this.expensifyBankAccountRepository.getAllBankAccount(userId),
    ]);
    const liveAccounts = accounts.filter((a) => !a.exp_ba_is_deleted);
    const todayM = moment(today, 'YYYY-MM-DD', true);

    const prompt = [
      'Turn a short note about money into ONE personal finance transaction.',
      `Today is ${todayM.format('YYYY-MM-DD (dddd)')}. Resolve words like "yesterday" or "last friday" from it.`,
      'Reply with ONLY a JSON object with these keys:',
      '{"type": "expense" | "income", "amount": number, "title": string (short merchant or purpose, Title Case),',
      ' "date": "YYYY-MM-DD", "categoryId": string | null, "accountId": string | null, "note": string | null}',
      'Pick categoryId and accountId ONLY from the lists below, or null when unsure. Amounts may use',
      'k (thousand) or lakh. If there is no amount, use 0.',
      '',
      'Categories (id | type | label):',
      ...categories.map(
        (c) =>
          `${c.exp_tc_id} | ${c.exp_tc_transaction_type === 2 ? 'income' : 'expense'} | ${c.exp_tc_label}`,
      ),
      'Accounts (id | name):',
      ...liveAccounts.map((a) => `${a.exp_ba_id} | ${a.exp_ba_name}`),
      '',
      `Note: ${JSON.stringify(text)}`,
    ].join('\n');

    const reply = await this.geminiService.generateText(prompt, { json: true, timeoutMs: 10000 });
    let parsed: any = null;
    try {
      parsed = reply ? JSON.parse(reply) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new HttpException(
        "Couldn't understand that right now. Please try again.",
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const typeId = parsed.type === 'income' ? 2 : 1;
    const amount = Number(String(parsed.amount ?? '').replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount <= 0 || amount >= 1e10) {
      throw new BadRequestException('Add an amount, e.g. "450 swiggy yesterday".');
    }
    const title =
      typeof parsed.title === 'string' ? parsed.title.replace(/\s+/g, ' ').trim().slice(0, 60) : '';

    // Dates: valid, not in the future, within the last year; else today.
    const dateM = moment(parsed.date, 'YYYY-MM-DD', true);
    const date =
      dateM.isValid() &&
      !dateM.isAfter(todayM, 'day') &&
      dateM.isAfter(todayM.clone().subtract(1, 'year'))
        ? dateM.format('YYYY-MM-DD')
        : todayM.format('YYYY-MM-DD');

    const category = categories.find(
      (c) => c.exp_tc_id === parsed.categoryId && c.exp_tc_transaction_type === typeId,
    );
    const account = liveAccounts.find((a) => a.exp_ba_id === parsed.accountId);
    const note =
      typeof parsed.note === 'string' && parsed.note.trim()
        ? parsed.note.trim().slice(0, 200)
        : null;

    return {
      typeId,
      title: title || null,
      amount: String(Math.round(amount * 100) / 100),
      date,
      categoryId: category?.exp_tc_id ?? null,
      accountId: account?.exp_ba_id ?? null,
      note,
    };
  }

  // Cached summary only - never calls Gemini (safe to hit on every screen open).
  async getAiMonthlySummary(userId: string, month: string) {
    const row = await this.aiSummariesRepository.getOne(userId, month);
    return {
      month,
      summary: row?.exp_ais_summary ?? null,
      generatedAt: row ? toUtcIso(row.exp_ais_created_at) : null,
    };
  }

  /**
   * Builds a compact snapshot of the month with every figure pre-computed and
   * pre-formatted (the model only words it, never does arithmetic), and only
   * calls Gemini when that snapshot changed since the cached summary. A
   * finished month therefore costs one call, ever.
   */
  async generateAiMonthlySummary(userId: string, month: string, currencyFromApp?: string) {
    const data = await this.getMonthlyStatement(userId, month);
    if (data.income === 0 && data.expense === 0) {
      return { month, summary: null, generatedAt: null, reason: 'no-data' as const };
    }

    // The app displays money in the currency stored on the phone; prefer it
    // over the profile field, which can be stale.
    const currency = SUPPORTED_CURRENCIES.includes(currencyFromApp ?? '')
      ? (currencyFromApp as string)
      : data.currency;
    const money = (n: number) =>
      `${currency}${Math.round(Math.abs(n)).toLocaleString(currency === '₹' ? 'en-IN' : 'en-US')}`;

    const start = moment(`${month}-01`, 'YYYY-MM-DD');
    const prevCategories = await this.expensifyTransactionsRepository.getAllTransactionsByCategory(
      userId,
      {
        startDate: start.clone().subtract(1, 'month').format('YYYY-MM-DD'),
        endDate: start.format('YYYY-MM-DD'),
        transaction_type: 1,
      },
    );
    const prevByName = new Map(prevCategories.map((c) => [c.category, Number(c.totalAmount) || 0]));
    const names = new Set([...data.categories.map((c) => c.name), ...prevByName.keys()]);
    const spentByName = new Map(data.categories.map((c) => [c.name, c.spent]));

    const biggestChanges = Array.from(names)
      .map((name) => {
        const now = spentByName.get(name) ?? 0;
        const before = prevByName.get(name) ?? 0;
        return { name, now, before, diff: now - before };
      })
      .filter((c) => Math.round(c.diff) !== 0)
      .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
      .slice(0, 3)
      .map((c) => ({
        category: c.name,
        change: `${c.diff > 0 ? 'up' : 'down'} ${money(c.diff)}`,
        thisMonth: money(c.now),
        lastMonth: money(c.before),
      }));

    const budgeted = data.categories.filter((c) => c.budget !== null);
    const overBudget = budgeted
      .filter((c) => c.spent > (c.budget as number))
      .map((c) => ({
        category: c.name,
        spent: money(c.spent),
        budget: money(c.budget as number),
        over: money(c.spent - (c.budget as number)),
      }));

    const snapshot = {
      v: 2, // bump when the prompt changes so cached summaries regenerate
      month: start.format('MMMM YYYY'),
      inProgress: data.isPartial,
      income: money(data.income),
      spent: money(data.expense),
      saved:
        data.income >= data.expense
          ? money(data.income - data.expense)
          : `-${money(data.expense - data.income)}`,
      spentLastMonth: data.previousExpense === null ? null : money(data.previousExpense),
      topCategories: data.categories
        .filter((c) => c.spent > 0)
        .slice(0, 5)
        .map((c) => ({ category: c.name, spent: money(c.spent) })),
      biggestChangesVsLastMonth: biggestChanges,
      budgetsSet: budgeted.length > 0,
      overBudget,
      largestExpenses: data.topExpenses
        .slice(0, 3)
        .map((t) => ({ title: t.title, amount: money(t.amount) })),
    };
    const dataHash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

    const cached = await this.aiSummariesRepository.getOne(userId, month);
    if (cached && cached.exp_ais_data_hash === dataHash) {
      return {
        month,
        summary: cached.exp_ais_summary,
        generatedAt: toUtcIso(cached.exp_ais_created_at),
        reason: 'unchanged' as const,
      };
    }

    const prompt = [
      'Write a short, friendly monthly money recap for a personal finance app user, addressed as "you".',
      'Rules:',
      '- 3 or 4 short sentences, plain text. No markdown, bullet points, emojis or headings.',
      '- Copy every amount EXACTLY as written in the JSON (they are already formatted). Never calculate or invent numbers.',
      '- Do not mention dates, day counts, the month name, or that this data was given to you.',
      '- If inProgress is true, start with "So far this month" and do not treat totals as final.',
      '- Say how much came in, how much went out, and what was saved (or overspent).',
      '- Mention the most notable item from biggestChangesVsLastMonth, if any.',
      '- If overBudget has items, name them. If budgetsSet is false or overBudget is empty, do not mention budgets at all.',
      '- End with one specific, practical suggestion based on the top categories or changes.',
      '',
      JSON.stringify(snapshot),
    ].join('\n');

    const reply = await this.geminiService.generateText(prompt, { timeoutMs: 12000 });
    const summary = reply?.replace(/[*#_`]/g, '').trim();
    if (!summary || summary.length > 1200) {
      throw new HttpException(
        'Could not generate a summary right now. Please try again later.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const row = await this.aiSummariesRepository.upsert(userId, month, dataHash, summary);
    return {
      month,
      summary: row.exp_ais_summary,
      generatedAt: toUtcIso(row.exp_ais_created_at),
      reason: 'generated' as const,
    };
  }

  async getMonthlyTrend(userId: string, months = 6) {
    const startDate = moment()
      .subtract(months - 1, 'months')
      .startOf('month')
      .format('YYYY-MM-DD');

    const rows = await this.expensifyTransactionsRepository.getMonthlyTrend(userId, startDate);
    const rowsByMonth = new Map(rows.map((row) => [row.month, row]));

    const trend = [];
    for (let i = months - 1; i >= 0; i--) {
      const date = moment().subtract(i, 'months');
      const month = date.format('YYYY-MM');
      const row = rowsByMonth.get(month);

      trend.push({
        month,
        label: date.format('MMM'),
        income: row ? parseFloat(row.income || '0') : 0,
        expense: row ? parseFloat(row.expense || '0') : 0,
      });
    }

    return trend;
  }
  async getCategoryTrend(userId: string, categoryId: string, months = 6) {
    const startDate = moment()
      .subtract(months - 1, 'months')
      .startOf('month')
      .format('YYYY-MM-DD');

    const rows = await this.expensifyTransactionsRepository.getCategoryTrend(
      userId,
      categoryId,
      startDate,
    );
    const rowsByMonth = new Map(rows.map((row) => [row.month, row]));

    const trend = [];
    for (let i = months - 1; i >= 0; i--) {
      const date = moment().subtract(i, 'months');
      const month = date.format('YYYY-MM');
      const row = rowsByMonth.get(month);

      trend.push({
        month,
        label: date.format('MMM'),
        expense: row ? parseFloat(row.expense || '0') : 0,
      });
    }

    return trend;
  }
  async getTransaction(id: string, userId: string) {
    return await this.expensifyTransactionsRepository.getOne(id, userId);
  }
  async deleteTransaction(id: string, userId: string) {
    return await this.expensifyTransactionsRepository.deleteTransaction(id, userId);
  }
  async bulkDeleteTransactions(ids: string[], userId: string) {
    return await this.expensifyTransactionsRepository.bulkDeleteTransactions(ids, userId);
  }
  async bulkUpdateTransactions(
    ids: string[],
    patch: { exp_tc_id?: string; exp_ts_tags?: string[] },
    userId: string,
  ) {
    return await this.expensifyTransactionsRepository.bulkUpdateTransactions(ids, patch, userId);
  }
  async restoreTransaction(id: string, userId: string) {
    return await this.expensifyTransactionsRepository.restoreTransaction(id, userId);
  }
  async purgeTransaction(id: string, userId: string) {
    const { attachmentUrls } = await this.expensifyTransactionsRepository.purgeTransaction(
      id,
      userId,
    );
    for (const attachmentUrl of attachmentUrls) {
      await this.storageService.deleteTransactionAttachment(attachmentUrl);
    }
    return true;
  }
  async createTransfer(dto: CreateTransferDto) {
    return await this.expensifyTransactionsRepository.createTransfer(dto);
  }
  async getTrashedTransactions(userId: string) {
    return await this.expensifyTransactionsRepository.getTrashedTransactions(userId);
  }
  async editTransaction(id: string, dto: TransactionDto, userId: string) {
    return await this.expensifyTransactionsRepository.updateTransaction(id, dto, userId);
  }
  async createTransaction(dto: TransactionDto) {
    const [account] = await this.expensifyBankAccountRepository.getAllBankAccount(
      dto.exp_ts_user_id,
    );
    if (account && !dto.exp_ts_bank_account_id) {
      dto.exp_ts_bank_account_id = account.exp_ba_id;
    }
    return await this.expensifyTransactionsRepository.createTransaction(dto);
  }
  async getAllCategories(id: string) {
    return await this.expensifyTransactionsCategoryRepository.getAllCategories(id);
  }

  // Returns a suggested category id, or null if Gemini is unavailable, errs,
  // or returns anything that isn't exactly one of the user's own category ids
  // (never trust free-form AI output as an id to act on).
  async suggestCategory(userId: string, title: string, transactionType: number) {
    const categories = await this.expensifyTransactionsCategoryRepository.getAllCategories(userId);
    const candidates = categories.filter(
      (category) => category.exp_tc_transaction_type === transactionType,
    );
    if (candidates.length === 0) {
      return null;
    }

    const prompt = [
      'You categorize personal finance transactions.',
      `Description: "${title}"`,
      'Candidate categories (id: label):',
      ...candidates.map((category) => `${category.exp_tc_id}: ${category.exp_tc_label}`),
      'Reply with only the single best matching category id from the list above, and nothing else.',
      'If none of the candidates are a reasonable match, reply with exactly: none',
    ].join('\n');

    const reply = await this.geminiService.generateText(prompt);
    if (!reply) {
      return null;
    }

    const match = candidates.find((category) => category.exp_tc_id === reply.trim());
    return match ? match.exp_tc_id : null;
  }

  /**
   * Raw imported title -> display title. Rules first (free); only titles that
   * still look like bank text go to Gemini, in ONE batched call per import,
   * and every AI answer is cached per user so re-imports cost nothing.
   * Fails soft: any problem just leaves the rule-cleaned title.
   */
  async cleanMerchantTitles(userId: string, rawTitles: string[]): Promise<Map<string, string>> {
    const MAX_AI_TITLES = 40;
    const MAX_KEY_LENGTH = 200;
    const result = new Map<string, string>();
    const noisy: string[] = [];

    for (const raw of new Set(rawTitles.filter((t) => typeof t === 'string' && t.trim()))) {
      const ruled = normalizeTransactionTitle(raw);
      result.set(raw, ruled);
      if (isNoisyTitle(ruled)) noisy.push(raw);
    }
    if (noisy.length === 0) return result;

    const keyOf = (raw: string) => raw.trim().slice(0, MAX_KEY_LENGTH);
    let cached = new Map<string, string>();
    try {
      cached = await this.merchantAliasesRepository.getMany(userId, noisy.map(keyOf));
    } catch (error) {
      console.error('Merchant alias cache read failed', error);
    }

    const toAsk: string[] = [];
    for (const raw of noisy) {
      const hit = cached.get(keyOf(raw));
      if (hit) result.set(raw, hit);
      else toAsk.push(raw);
    }
    const batch = toAsk.slice(0, MAX_AI_TITLES);
    if (batch.length === 0) return result;

    const prompt = [
      'You clean up bank-statement transaction descriptions for a personal finance app (mostly India).',
      'For each numbered description, return the short merchant or payee name a person would write,',
      'e.g. "Swiggy", "Amazon", "Salary - Acme Corp", "Ramesh Kumar".',
      'Use Title Case, at most 4 words. Drop reference numbers, bank codes, UPI ids, city names and',
      'words like PVT LTD / INDIA / PAYMENT. If you cannot tell, return the description shortened.',
      `Reply with ONLY a JSON array of exactly ${batch.length} strings, in the same order.`,
      '',
      ...batch.map((raw, i) => `${i + 1}. ${raw.slice(0, 120)}`),
    ].join('\n');

    const reply = await this.geminiService.generateText(prompt, { json: true, timeoutMs: 12000 });
    if (!reply) return result;

    let names: unknown;
    try {
      names = JSON.parse(reply);
    } catch {
      return result;
    }
    if (!Array.isArray(names) || names.length !== batch.length) return result;

    const toCache: { raw: string; clean: string }[] = [];
    batch.forEach((raw, i) => {
      const name = typeof names[i] === 'string' ? names[i].replace(/\s+/g, ' ').trim() : '';
      // Never trust free-form output blindly: short, and not itself bank noise.
      if (!name || name.length > 40 || isNoisyTitle(name)) return;
      result.set(raw, name);
      toCache.push({ raw: keyOf(raw), clean: name });
    });

    try {
      await this.merchantAliasesRepository.saveMany(userId, toCache);
    } catch (error) {
      console.error('Merchant alias cache write failed', error);
    }
    return result;
  }

  async createAccount(dto: CreateBankAccountDto) {
    return await this.expensifyBankAccountRepository.createBankAccount(dto);
  }
  async findAllAccount(userId: string) {
    return await this.expensifyBankAccountRepository.getAllBankAccount(userId);
  }
  async findAccount(accountId: string, userId: string) {
    return await this.expensifyBankAccountRepository.getAccountSummary(accountId, userId);
  }
  async findAccountTransactions(accountId: string, userId: string, limit: number, offset: number) {
    return await this.expensifyBankAccountRepository.getAccountGroupedTransactions(
      accountId,
      userId,
      limit,
      offset,
    );
  }
  async updateAccount(id: string, dto: InsertExpensifyBankAccounts, userId: string) {
    return await this.expensifyBankAccountRepository.updateBankAccount(dto, id, userId);
  }
  async removeAccount(id: string, userId: string) {
    return await this.expensifyBankAccountRepository.deleteBankAccount(id, userId);
  }
  async setPrimaryAccount(id: string, userId: string) {
    return await this.expensifyBankAccountRepository.setPrimaryAccount(id, userId);
  }

  async starTransaction(dto: CreateStarredTransactionDto) {
    return await this.expStarredTransactionsRepository.starTransaction(dto);
  }
  async unstarTransaction(userId: string, transactionId: string) {
    return await this.expStarredTransactionsRepository.unstarTransaction(userId, transactionId);
  }
  async getUserStarredTransactions(userId: string) {
    return await this.expStarredTransactionsRepository.getUserStarredTransactions(userId);
  }
  async isTransactionStarred(userId: string, transactionId: string) {
    return await this.expStarredTransactionsRepository.isTransactionStarred(userId, transactionId);
  }
  async bulkStarTransactions(userId: string, transactionIds: string[]) {
    return await this.expStarredTransactionsRepository.bulkStarTransactions(userId, transactionIds);
  }
  async bulkUnstarTransactions(userId: string, transactionIds: string[]) {
    return await this.expStarredTransactionsRepository.bulkUnstarTransactions(
      userId,
      transactionIds,
    );
  }
  async reorderCategories(
    categories: Partial<SelectExpensifyTransactionCategories>[],
    userId: string,
  ) {
    return await this.expensifyTransactionsCategoryRepository.reorderCategories(categories, userId);
  }
  async createCategory(dto: InsertExpensifyTransactionCategories, userId: string) {
    return await this.expensifyTransactionsCategoryRepository.createCategory(dto, userId);
  }
  async updateCategory(dto: InsertExpensifyTransactionCategories, userId: string, id: string) {
    return await this.expensifyTransactionsCategoryRepository.updateCategory(dto, userId, {
      id: id,
    });
  }
  async deleteCategory(id: string, userId: string, targetCategoryId?: string) {
    return await this.expensifyTransactionsCategoryRepository.deleteCategory(
      id,
      userId,
      targetCategoryId,
    );
  }
  acceptPushNotification = async (us_id: string, data: { token: string }) => {
    try {
      // update existing device as inactive
      const notificationTokenEntry = await this.expensifyNotificationTokenRepository.getOne({
        exp_ntto_user_id: us_id,
        exp_ntto_token: data.token,
      });

      if (notificationTokenEntry) {
        await this.expensifyNotificationTokenRepository.update(
          { us_id, token: data.token },
          {
            exp_ntto_status: 1,
          },
        );
      } else {
        await this.expensifyNotificationTokenRepository.add({
          exp_ntto_user_id: us_id,
          exp_ntto_status: 1,
          exp_ntto_token: data.token,
        });
      }
    } catch (error) {
      console.log(error);
      throw new HttpException(error.message || 'Something went wrong', HttpStatus.BAD_REQUEST);
    }
  };
  disablePushNotification = async (us_id: string, token: string): Promise<void> => {
    try {
      await this.expensifyNotificationTokenRepository.update(
        { us_id, token },
        {
          exp_ntto_status: 0,
        },
      );
    } catch (error) {
      throw new HttpException(error.message || 'Something went wrong', HttpStatus.BAD_REQUEST);
    }
  };
  async updatePreference(user_id: string, dto: Partial<SelectExpensifyUser>) {
    try {
      const existUser = await this.usersRepository.getOne({ user_id: user_id });
      if (!existUser) {
        throw new HttpException("Oops!, We can't find you in our database", HttpStatus.BAD_REQUEST);
      }
      await this.usersRepository.updateUser(dto, { exp_user_id: user_id });
    } catch (e) {
      console.log(e);
      throw new HttpException(e.message, HttpStatus.BAD_REQUEST);
    }
  }
  async changeSettings(exp_us_id: string, dto: Partial<SelectExpensifyUser>) {
    // Only user preferences may be changed here - never auth fields such as
    // the password hash or email-verified flag. Unknown fields are dropped
    // rather than rejected so older app versions keep working.
    const allowed = [
      'exp_us_currency',
      'exp_us_default_transaction',
      'exp_us_default_grouping',
      'exp_us_onboarded',
    ] as const;
    const changes: Partial<SelectExpensifyUser> = {};
    for (const key of allowed) {
      if (dto?.[key] !== undefined) (changes as any)[key] = dto[key];
    }
    if (Object.keys(changes).length === 0) return;
    await this.updatePreference(exp_us_id, changes);
  }
  async fetchProfile(id: string) {
    try {
      const user = (await this.usersRepository.getOne({
        user_id: id,
      })) as unknown as SelectExpensifyUser & { reminder_status: number; reminder_time: string };
      const notificationTokenEntry = await this.expensifyNotificationTokenRepository.getOne({
        exp_ntto_user_id: id,
      });

      if (!user) {
        return null;
      }
      user.reminder_status = notificationTokenEntry?.exp_ntto_status;
      user.reminder_time = notificationTokenEntry?.exp_ntto_time;

      delete (user as any).exp_us_password_hash;
      delete (user as any).exp_us_otp_code_hash;
      delete (user as any).exp_us_otp_purpose;
      delete (user as any).exp_us_otp_expires_at;
      delete (user as any).exp_us_otp_attempts;

      return user;
    } catch (e) {
      throw new BadRequestException(e);
    }
  }

  async updateName(id: string, name: string, phone?: string) {
    await this.usersRepository.updateUser(
      { exp_us_name: name, ...(phone !== undefined ? { exp_us_phone_no: phone } : {}) },
      { exp_user_id: id },
    );
    return this.fetchProfile(id);
  }

  async uploadProfileImage(id: string, imageBase64: string) {
    const existingUser = await this.usersRepository.getOne({ user_id: id });
    const previousProfileUrl = existingUser?.exp_us_profile_url;

    const profileUrl = await this.storageService.uploadProfileImage(id, imageBase64);
    await this.usersRepository.updateUser({ exp_us_profile_url: profileUrl }, { exp_user_id: id });

    // Only delete the old image after the new one is uploaded and saved, so a failed
    // upload never leaves the user without any photo on record.
    if (previousProfileUrl) {
      await this.storageService.deleteProfileImage(previousProfileUrl).catch(() => {});
    }

    return this.fetchProfile(id);
  }

  async removeProfileImage(id: string) {
    const user = await this.usersRepository.getOne({ user_id: id });
    const previousProfileUrl = user?.exp_us_profile_url;

    // Clear the record first: removing the photo must not depend on the storage
    // provider. Deleting the file is best-effort clean-up (as in uploadProfileImage) -
    // a failure only leaves an orphaned file, never a photo the user can't remove.
    await this.usersRepository.updateUser({ exp_us_profile_url: null }, { exp_user_id: id });
    if (previousProfileUrl) {
      await this.storageService.deleteProfileImage(previousProfileUrl).catch((e) => {
        console.warn('Profile image file cleanup failed', e?.message ?? e);
      });
    }

    return this.fetchProfile(id);
  }

  /**
   * Permanently deletes the account and all of its data. The password is
   * checked again so a stolen or left-open session can't wipe the account.
   */
  async deleteAccount(id: string, password: string) {
    const user = await this.usersRepository.getOne({ user_id: id });
    if (!user) throw new HttpException('Account not found', HttpStatus.NOT_FOUND);
    if (user.exp_us_password_hash) {
      const isMatch = await bcrypt.compare(password ?? '', user.exp_us_password_hash);
      // 400, not 401: the app treats 401 as an expired session and would try to
      // refresh / sign out instead of showing "Incorrect password".
      if (!isMatch) throw new HttpException('Incorrect password', HttpStatus.BAD_REQUEST);
    }

    const fileUrls = await this.usersRepository.deleteUserAndData(id);

    // KanakkuKit's synced data is in its own database, so it doesn't cascade
    // with the user. Logged, not thrown: the account is already gone.
    await this.kkDb.deleteUserData(id).catch((e) => {
      console.error('Account deletion: KanakkuKit data cleanup failed', e?.message ?? e);
    });
    await this.storageService.deleteAllReceipts(id).catch((e) => {
      console.warn('Account deletion: receipt cleanup failed', e?.message ?? e);
    });

    // Best-effort, after the data is gone: a storage failure leaves only an
    // orphaned file and must not undo or block the deletion.
    await Promise.all(
      fileUrls.map((url) =>
        this.storageService.deleteTransactionAttachment(url).catch((e) => {
          console.warn('Account deletion: file cleanup failed', e?.message ?? e);
        }),
      ),
    );
    return { message: 'Account deleted' };
  }

  /**
   * KanakkuKit's "Delete account": removes everything KanakkuKit stores (its
   * synced data, receipts and sessions on every device) and leaves Expensify
   * alone. The shared login is deleted too only when there is no Expensify
   * data, so someone who uses both apps keeps their Expensify account.
   */
  async deleteKanakkuKitAccount(id: string, password: string) {
    const user = await this.usersRepository.getOne({ user_id: id });
    if (!user) throw new HttpException('Account not found', HttpStatus.NOT_FOUND);
    if (user.exp_us_password_hash) {
      const isMatch = await bcrypt.compare(password ?? '', user.exp_us_password_hash);
      // 400, not 401: the app treats 401 as an expired session.
      if (!isMatch) throw new HttpException('Incorrect password', HttpStatus.BAD_REQUEST);
    }

    // The KanakkuKit data is the point of this call, so a failure here is an
    // error the app shows, not a log line.
    await this.kkDb.deleteUserData(id);
    await this.storageService.deleteAllReceipts(id).catch((e) => {
      console.warn('KanakkuKit deletion: receipt cleanup failed', e?.message ?? e);
    });

    const keepLogin = await this.usersRepository.hasExpensifyData(id);
    if (!keepLogin) {
      const fileUrls = await this.usersRepository.deleteUserAndData(id);
      await Promise.all(
        fileUrls.map((url) =>
          this.storageService.deleteTransactionAttachment(url).catch((e) => {
            console.warn('KanakkuKit deletion: file cleanup failed', e?.message ?? e);
          }),
        ),
      );
    }
    return { message: 'Account deleted', expensifyKept: keepLogin };
  }

  async uploadTransactionAttachment(userId: string, fileBase64: string) {
    return await this.storageService.uploadTransactionAttachment(userId, fileBase64);
  }

  async removeTransactionAttachment(url: string) {
    return await this.storageService.deleteTransactionAttachment(url);
  }
  async bulkTransactions(transactions: InsertExpensifyTransactions[]) {
    try {
      await this.expensifyTransactionsRepository.save(transactions);
      return true;
    } catch (e) {
      console.log(e);
      throw new BadRequestException(e);
    }
  }
  async findPotentialDuplicates(userId: string, dates: string[]) {
    return await this.expensifyTransactionsRepository.findByUserAndDates(userId, dates);
  }
  async getDefaultCategory(transactionType: number) {
    return await this.expensifyTransactionsCategoryRepository.getDefaultCategory(transactionType);
  }
  async getAllTransactionsByCategory(
    id: string,
    args: {
      startDate?: string;
      endDate?: string;
      transaction_type?: number;
    },
  ) {
    return await this.expensifyTransactionsRepository.getAllTransactionsByCategory(id, args);
  }
  async createBudget(dto: CreateBudgetDto) {
    return await this.expensifyBudgetRepository.addBudget(dto);
  }
  async updateBudget(dto: UpdateBudgetDto, id: string, userId: string) {
    return await this.expensifyBudgetRepository.updateBudget(dto, id, userId);
  }
  async deleteBudget(id: string, userId: string) {
    return await this.expensifyBudgetRepository.removeBudget(id, userId);
  }
  async copyPreviousMonthBudgets(userId: string, date: string) {
    return await this.expensifyBudgetRepository.copyPreviousMonthBudgets(userId, date);
  }

  async getRecurringTransactions(userId: string) {
    return await this.recurringTransactionsRepository.getAllForUser(userId);
  }
  async createRecurringTransaction(dto: CreateRecurringTransactionDto) {
    dto.exp_rt_next_due_date = dto.exp_rt_start_date;
    return await this.recurringTransactionsRepository.create(dto);
  }
  async updateRecurringTransaction(id: string, dto: UpdateRecurringTransactionDto, userId: string) {
    return await this.recurringTransactionsRepository.update(id, dto, userId);
  }
  async deleteRecurringTransaction(id: string, userId: string) {
    return await this.recurringTransactionsRepository.delete(id, userId);
  }

  async importRecurringTransactions(userId: string, recurringIds: string[]) {
    const date = moment().format('YYYY-MM-DD');
    const time = moment().format('HH:mm');

    let imported = 0;
    for (const recurringId of recurringIds) {
      const rule = await this.recurringTransactionsRepository.getOne(recurringId);
      if (!rule || rule.exp_rt_user_id !== userId || rule.exp_rt_kind !== 'recurring') {
        continue;
      }
      console.log(rule);

      await this.createTransaction({
        exp_ts_title: rule.exp_rt_title,
        exp_ts_amount: rule.exp_rt_amount,
        exp_ts_note: rule.exp_rt_note,
        exp_ts_date: date,
        exp_ts_time: time,
        exp_tc_id: rule.exp_rt_category_id,
        exp_tt_id: rule.exp_rt_transaction_type_id,
        exp_ts_category: rule.exp_rt_category_id,
        exp_ts_transaction_type: rule.exp_rt_transaction_type_id,
        exp_ts_user_id: userId,
        exp_ts_bank_account_id: rule.exp_rt_bank_account_id,
      } as unknown as TransactionDto);
      imported += 1;
    }

    return { imported };
  }

  async getAllDebts(userId: string) {
    return await this.debtsRepository.getAllForUser(userId);
  }

  async getDebt(id: string, userId: string) {
    return await this.debtsRepository.getOne(id, userId);
  }

  async createDebt(dto: CreateDebtDto) {
    return await this.debtsRepository.create(dto);
  }

  async updateDebt(dto: UpdateDebtDto, id: string, userId: string) {
    return await this.debtsRepository.update(dto, id, userId);
  }

  async deleteDebt(id: string, userId: string) {
    return await this.debtsRepository.softDelete(id, userId);
  }

  async addDebtRepayment(debtId: string, userId: string, dto: CreateRepaymentDto) {
    return await this.debtsRepository.addRepayment(debtId, userId, dto);
  }

  async deleteDebtRepayment(repaymentId: string, debtId: string, userId: string) {
    return await this.debtsRepository.deleteRepayment(repaymentId, debtId, userId);
  }

  async getAllGoals(userId: string) {
    return await this.goalsRepository.getAllForUser(userId);
  }

  async getGoal(id: string, userId: string) {
    return await this.goalsRepository.getOne(id, userId);
  }

  async createGoal(dto: CreateGoalDto, userId: string) {
    return await this.goalsRepository.create(dto, userId);
  }

  async updateGoal(dto: UpdateGoalDto, id: string, userId: string) {
    return await this.goalsRepository.update(dto, id, userId);
  }

  async deleteGoal(id: string, userId: string) {
    return await this.goalsRepository.softDelete(id, userId);
  }

  async addGoalContribution(goalId: string, userId: string, dto: CreateGoalContributionDto) {
    return await this.goalsRepository.addContribution(goalId, userId, dto);
  }

  async deleteGoalContribution(contributionId: string, goalId: string, userId: string) {
    return await this.goalsRepository.deleteContribution(contributionId, goalId, userId);
  }
}
