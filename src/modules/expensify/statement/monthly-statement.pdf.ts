import fs from 'fs';
import path from 'path';
import moment from 'moment';
import PDFDocument from 'pdfkit';

export interface StatementTransaction {
  date: string; // YYYY-MM-DD
  time?: string | null;
  title: string;
  category: string;
  account: string;
  accountId?: string;
  amount: number;
  typeId: number; // 1 expense, 2 income, 3 transfer
  transferDirection?: 'in' | 'out' | null;
  counterpartAccount?: string | null;
}

export interface StatementData {
  month: string; // YYYY-MM
  isPartial: boolean; // month still in progress
  userName: string;
  currency: string;
  income: number;
  expense: number;
  previousExpense: number | null;
  accounts: { name: string; opening: number; moneyIn: number; moneyOut: number; closing: number }[];
  categories: { name: string; spent: number; budget: number | null }[];
  topExpenses: StatementTransaction[];
  transactions: StatementTransaction[];
  // Cached AI recap for the month, if the user generated one. Never generated
  // here - building a statement must not cost a Gemini call.
  aiSummary?: { text: string; generatedAt: string } | null;
  // Set for a custom date-range report (Export screen) instead of a calendar
  // month. endDate is inclusive. transactionType (1/2/3) narrows only the
  // transaction list; accountNames is set when only some accounts are included.
  range?: {
    startDate: string;
    endDate: string;
    transactionType?: number;
    accountNames?: string[];
  };
}

const TYPE_LABELS: Record<number, string> = { 1: 'expense', 2: 'income', 3: 'transfer' };

const COLORS = {
  primary: '#2A3B8F',
  title: '#141A33',
  text: '#3A4060',
  muted: '#6B7290',
  border: '#E3E6EF',
  headerBg: '#F2F4FA',
  income: '#2F9E63',
  expense: '#D93F3F',
  transfer: '#6B7290',
};

const FONT_DIR = path.join(process.cwd(), 'assets', 'fonts');
const PAGE_MARGIN = 40;
const FOOTER_SPACE = 36;

/**
 * Renders a one-month statement: summary, accounts (opening -> closing),
 * spending by category vs budget, top expenses, and every transaction.
 * Pure rendering - all numbers come in via `data`.
 */
export function renderMonthlyStatement(data: StatementData): PDFKit.PDFDocument {
  const doc = new PDFDocument({
    size: 'A4',
    margins: {
      top: PAGE_MARGIN,
      left: PAGE_MARGIN,
      right: PAGE_MARGIN,
      // Footer lives inside this bottom margin, so content (incl. tables) breaks above it.
      bottom: PAGE_MARGIN + FOOTER_SPACE,
    },
    bufferPages: true,
    info: {
      Title: `Expensify ${data.range ? 'report' : 'statement'} - ${periodTitle(data)}`,
      Author: 'Expensify',
    },
  });

  // Inter has the ₹ glyph; the built-in Helvetica doesn't (it prints garbage),
  // so fall back to an ASCII "Rs." only if the font files are missing.
  const hasInter = ['Inter-Regular', 'Inter-SemiBold', 'Inter-Bold'].every((f) =>
    fs.existsSync(path.join(FONT_DIR, `${f}.ttf`)),
  );
  const F = hasInter
    ? { regular: 'Inter', semibold: 'Inter-SemiBold', bold: 'Inter-Bold' }
    : { regular: 'Helvetica', semibold: 'Helvetica-Bold', bold: 'Helvetica-Bold' };
  if (hasInter) {
    doc.registerFont('Inter', path.join(FONT_DIR, 'Inter-Regular.ttf'));
    doc.registerFont('Inter-SemiBold', path.join(FONT_DIR, 'Inter-SemiBold.ttf'));
    doc.registerFont('Inter-Bold', path.join(FONT_DIR, 'Inter-Bold.ttf'));
  }

  const symbol = !hasInter && data.currency === '₹' ? 'Rs. ' : data.currency;
  const minus = hasInter ? '−' : '-';
  const locale = data.currency === '₹' ? 'en-IN' : 'en-US';
  const money = (n: number, signed = false) => {
    const abs = Math.abs(n).toLocaleString(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const sign = n < 0 ? minus : signed && n > 0 ? '+' : '';
    return `${sign}${symbol}${abs}`;
  };

  const monthLabel = periodTitle(data);
  const isRange = !!data.range;
  const period = isRange ? 'period' : 'month';
  // Show the year on dates once the report spans more than one year.
  const dates = data.transactions.map((t) => t.date).concat(data.topExpenses.map((t) => t.date));
  const multiYear = new Set(dates.map((d) => d.slice(0, 4))).size > 1;
  const shortDate = (d: string) => moment(d).format(multiYear ? 'D MMM YY' : 'D MMM');
  const contentWidth = doc.page.width - PAGE_MARGIN * 2;
  const bottomLimit = () => doc.page.height - doc.page.margins.bottom;
  const ensureSpace = (height: number) => {
    if (doc.y + height > bottomLimit()) doc.addPage();
  };

  // ---- Header -------------------------------------------------------------
  doc
    .font(F.bold)
    .fontSize(11)
    .fillColor(COLORS.primary)
    .text('Expensify', PAGE_MARGIN, PAGE_MARGIN);
  doc
    .font(F.regular)
    .fontSize(9)
    .fillColor(COLORS.muted)
    .text(isRange ? 'Transactions report' : 'Monthly statement', PAGE_MARGIN, PAGE_MARGIN + 2, {
      width: contentWidth,
      align: 'right',
    });
  doc.moveDown(1.2);
  doc
    .font(F.bold)
    .fontSize(isRange ? 18 : 22)
    .fillColor(COLORS.title)
    .text(monthLabel, PAGE_MARGIN);
  doc
    .font(F.regular)
    .fontSize(9.5)
    .fillColor(COLORS.muted)
    .text(
      [
        data.userName ? `Prepared for ${data.userName}` : null,
        `Generated ${moment().format('D MMM YYYY, h:mm A')}`,
        data.isPartial ? `Month to date (1–${moment().format('D MMM')})` : null,
        data.range?.accountNames?.length ? `Accounts: ${data.range.accountNames.join(', ')}` : null,
      ]
        .filter(Boolean)
        .join('   ·   '),
    );
  doc.moveDown(1.2);

  // ---- Summary cards --------------------------------------------------------
  const net = data.income - data.expense;
  const savingsRate = data.income > 0 ? Math.round((net / data.income) * 100) : null;
  const cards: { label: string; value: string; color: string }[] = [
    { label: 'Income', value: money(data.income), color: COLORS.income },
    { label: 'Expenses', value: money(data.expense), color: COLORS.expense },
    { label: 'Net', value: money(net, true), color: net < 0 ? COLORS.expense : COLORS.title },
    {
      label: 'Savings rate',
      value: savingsRate === null ? '—' : `${savingsRate}%`,
      color: COLORS.title,
    },
  ];
  const gap = 10;
  const cardW = (contentWidth - gap * 3) / 4;
  const cardH = 54;
  const cardsY = doc.y;
  cards.forEach((card, i) => {
    const x = PAGE_MARGIN + i * (cardW + gap);
    doc.roundedRect(x, cardsY, cardW, cardH, 8).lineWidth(0.8).strokeColor(COLORS.border).stroke();
    doc
      .font(F.regular)
      .fontSize(8.5)
      .fillColor(COLORS.muted)
      .text(card.label, x + 10, cardsY + 10, {
        width: cardW - 20,
      });
    doc
      .font(F.bold)
      .fontSize(12.5)
      .fillColor(card.color)
      .text(card.value, x + 10, cardsY + 26, {
        width: cardW - 20,
        lineBreak: false,
        ellipsis: true,
      });
  });
  doc.x = PAGE_MARGIN;
  doc.y = cardsY + cardH + 10;

  if (data.previousExpense !== null && data.previousExpense > 0) {
    const diff = data.expense - data.previousExpense;
    const pct = Math.round((Math.abs(diff) / data.previousExpense) * 100);
    const prevLabel = moment(data.month, 'YYYY-MM').subtract(1, 'month').format('MMMM');
    const text =
      diff === 0
        ? `Spending was the same as ${prevLabel}.`
        : `Spending was ${money(Math.abs(diff))} (${pct}%) ${diff > 0 ? 'higher' : 'lower'} than ${prevLabel}${
            data.isPartial ? ' in total' : ''
          }.`;
    doc
      .font(F.regular)
      .fontSize(9.5)
      .fillColor(diff > 0 ? COLORS.expense : COLORS.income)
      .text(text, PAGE_MARGIN);
  }

  // ---- Section helper -----------------------------------------------------
  const section = (title: string, note?: string) => {
    ensureSpace(90);
    doc.moveDown(1.4);
    doc.font(F.bold).fontSize(12).fillColor(COLORS.title).text(title, PAGE_MARGIN);
    if (note) doc.font(F.regular).fontSize(8.5).fillColor(COLORS.muted).text(note, PAGE_MARGIN);
    doc.moveDown(0.5);
  };

  const tableBase = {
    defaultStyle: {
      padding: [5, 6] as [number, number],
      border: { bottom: 0.5 },
      borderColor: COLORS.border,
      textColor: COLORS.text,
    },
  };
  const head = (labels: string[]) =>
    labels.map((text) => ({
      text,
      font: { src: F.semibold, size: 8.5 },
      textColor: COLORS.muted,
      backgroundColor: COLORS.headerBg,
    }));
  const right = { align: { x: 'right' as const, y: 'center' as const } };

  // ---- AI summary ---------------------------------------------------------
  if (data.aiSummary?.text) {
    section(
      'In short',
      `Written by AI on ${moment(data.aiSummary.generatedAt).format('D MMM YYYY')} - figures below are the source of truth.`,
    );
    doc
      .font(F.regular)
      .fontSize(10)
      .fillColor(COLORS.text)
      .text(data.aiSummary.text, PAGE_MARGIN, doc.y, {
        width: contentWidth,
        lineGap: 2.5,
      });
  }

  // ---- Accounts -----------------------------------------------------------
  if (data.accounts.length) {
    section('Accounts', `Balances at the start and end of the ${period}.`);
    const totals = data.accounts.reduce(
      (t, a) => ({
        opening: t.opening + a.opening,
        moneyIn: t.moneyIn + a.moneyIn,
        moneyOut: t.moneyOut + a.moneyOut,
        closing: t.closing + a.closing,
      }),
      { opening: 0, moneyIn: 0, moneyOut: 0, closing: 0 },
    );
    doc.font(F.regular).fontSize(9);
    doc.table({
      ...tableBase,
      columnStyles: [
        '*',
        { width: 85, ...right },
        { width: 85, ...right },
        { width: 85, ...right },
        { width: 90, ...right },
      ],
      data: [
        head(['Account', 'Opening', 'Money in', 'Money out', 'Closing']),
        ...data.accounts.map((a) => [
          a.name,
          money(a.opening),
          { text: a.moneyIn ? money(a.moneyIn) : '—', textColor: COLORS.income },
          { text: a.moneyOut ? money(a.moneyOut) : '—', textColor: COLORS.expense },
          { text: money(a.closing), font: { src: F.semibold } },
        ]),
        ...(data.accounts.length > 1
          ? [
              [
                { text: 'Total', font: { src: F.semibold } },
                { text: money(totals.opening), font: { src: F.semibold } },
                {
                  text: money(totals.moneyIn),
                  font: { src: F.semibold },
                  textColor: COLORS.income,
                },
                {
                  text: money(totals.moneyOut),
                  font: { src: F.semibold },
                  textColor: COLORS.expense,
                },
                { text: money(totals.closing), font: { src: F.semibold } },
              ],
            ]
          : []),
      ],
    });
  }

  // ---- Spending by category -----------------------------------------------
  if (data.categories.length) {
    section('Spending by category');
    doc.font(F.regular).fontSize(9);
    const hasBudgets = data.categories.some((c) => c.budget !== null && c.budget > 0);
    if (!hasBudgets) {
      doc.table({
        ...tableBase,
        columnStyles: ['*', { width: 110, ...right }, { width: 70, ...right }],
        data: [
          head(['Category', 'Spent', 'Share']),
          ...data.categories.map((c) => [
            c.name,
            money(c.spent),
            `${data.expense > 0 ? Math.round((c.spent / data.expense) * 100) : 0}%`,
          ]),
        ],
      });
    } else
      doc.table({
        ...tableBase,
        columnStyles: [
          '*',
          { width: 85, ...right },
          { width: 55, ...right },
          { width: 85, ...right },
          { width: 110, ...right },
        ],
        data: [
          head(['Category', 'Spent', 'Share', 'Budget', 'Status']),
          ...data.categories.map((c) => {
            const share = data.expense > 0 ? Math.round((c.spent / data.expense) * 100) : 0;
            let status = { text: '—', textColor: COLORS.muted };
            if (c.budget !== null && c.budget > 0) {
              const left = c.budget - c.spent;
              status =
                left >= 0
                  ? { text: `${money(left)} left`, textColor: COLORS.income }
                  : { text: `Over by ${money(-left)}`, textColor: COLORS.expense };
            }
            return [
              c.name,
              money(c.spent),
              `${share}%`,
              c.budget !== null && c.budget > 0 ? money(c.budget) : '—',
              status,
            ];
          }),
        ],
      });
  }

  // ---- Top expenses ---------------------------------------------------------
  if (data.topExpenses.length) {
    section('Largest expenses');
    doc.font(F.regular).fontSize(9);
    doc.table({
      ...tableBase,
      columnStyles: [{ width: 70 }, '*', { width: 120 }, { width: 100, ...right }],
      data: [
        head(['Date', 'Title', 'Category', 'Amount']),
        ...data.topExpenses.map((t) => [
          shortDate(t.date),
          t.title,
          t.category,
          { text: money(t.amount), textColor: COLORS.expense },
        ]),
      ],
    });
  }

  // ---- All transactions -----------------------------------------------------
  const typeOnly = data.range?.transactionType ? TYPE_LABELS[data.range.transactionType] : null;
  section(
    typeOnly ? `${typeOnly[0].toUpperCase()}${typeOnly.slice(1)} transactions` : 'All transactions',
    data.transactions.length
      ? `${data.transactions.length} transaction${data.transactions.length === 1 ? '' : 's'}.${
          typeOnly
            ? ` Only ${typeOnly} transactions are listed; the totals above include every type.`
            : " Transfers move money between your own accounts and aren't counted as income or expenses."
        }`
      : undefined,
  );
  if (data.transactions.length === 0) {
    doc
      .font(F.regular)
      .fontSize(9.5)
      .fillColor(COLORS.muted)
      .text(`No transactions this ${period}.`, PAGE_MARGIN);
  } else {
    doc.font(F.regular).fontSize(8.5);
    doc.table({
      ...tableBase,
      columnStyles: [{ width: 62 }, '*', { width: 95 }, { width: 95 }, { width: 90, ...right }],
      data: [
        head(['Date', 'Title', 'Category', 'Account', 'Amount']),
        ...data.transactions.map((t) => {
          const isTransfer = t.typeId === 3;
          const isIncome = t.typeId === 2 || (isTransfer && t.transferDirection === 'in');
          const color = isTransfer ? COLORS.transfer : isIncome ? COLORS.income : COLORS.expense;
          const account =
            isTransfer && t.counterpartAccount
              ? t.transferDirection === 'out'
                ? `${t.account} → ${t.counterpartAccount}`
                : `${t.counterpartAccount} → ${t.account}`
              : t.account;
          return [
            shortDate(t.date),
            t.title,
            isTransfer ? 'Transfer' : t.category,
            account,
            { text: money(isIncome ? t.amount : -t.amount, true), textColor: color },
          ];
        }),
      ],
    });
  }

  // ---- Footer on every page ---------------------------------------------------
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const y = doc.page.height - PAGE_MARGIN - 8;
    // Writing inside the bottom margin would otherwise trigger an auto page break.
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .font(F.regular)
      .fontSize(8)
      .fillColor(COLORS.muted)
      .text(`Expensify · ${isRange ? 'Report' : 'Statement'} for ${monthLabel}`, PAGE_MARGIN, y, {
        lineBreak: false,
      });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, PAGE_MARGIN, y, {
      width: contentWidth,
      align: 'right',
      lineBreak: false,
    });
    doc.page.margins.bottom = savedBottom;
  }

  return doc;
}

function periodTitle(data: StatementData) {
  if (!data.range) return moment(data.month, 'YYYY-MM').format('MMMM YYYY');
  const start = moment(data.range.startDate, 'YYYY-MM-DD');
  const end = moment(data.range.endDate, 'YYYY-MM-DD');
  if (start.isSame(end, 'day')) return start.format('D MMMM YYYY');
  if (start.isSame(end, 'year')) return `${start.format('D MMM')} – ${end.format('D MMM YYYY')}`;
  return `${start.format('D MMM YYYY')} – ${end.format('D MMM YYYY')}`;
}
