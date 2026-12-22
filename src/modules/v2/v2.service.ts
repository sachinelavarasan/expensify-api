import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { Expo, ExpoPushMessage } from 'expo-server-sdk';
import moment from 'moment';

import { DB } from '../../database/database.constants';
import { Database } from '../../database/types/Database';
import { expDevices } from '../../database/schemas/schema';
import { GeminiService } from '../../ai/gemini.service';
import { isNoisyTitle } from '../../common/utils/normalize-title.util';
import {
  CleanMerchantsDto,
  ParseTransactionDto,
  RegisterDeviceDto,
  SuggestCategoryDto,
} from './v2.dto';

/**
 * Stateless server for the local-first app (plan §8). It stores no financial
 * data: the app sends exactly the context a prompt needs, and every id in a
 * reply is checked against what the app sent (the app checks again).
 * Prompts are the v1 ones, unchanged.
 */
@Injectable()
export class V2Service {
  private readonly logger = new Logger(V2Service.name);
  private readonly expo = new Expo({ accessToken: process.env.EXPO_ACCESS_TOKEN });

  constructor(
    @Inject(DB) private readonly dbObject: Database,
    private readonly gemini: GeminiService,
  ) {}

  // ------------------------------------------------------------- devices --

  async registerDevice(dto: RegisterDeviceDto) {
    if (!Expo.isExpoPushToken(dto.pushToken)) throw new BadRequestException('Invalid push token');
    await this.dbObject.db
      .insert(expDevices)
      .values({
        exp_dv_install_id: dto.installId,
        exp_dv_push_token: dto.pushToken,
        exp_dv_platform: dto.platform ?? null,
        exp_dv_app_version: dto.appVersion ?? null,
      })
      .onConflictDoUpdate({
        target: expDevices.exp_dv_install_id,
        set: {
          exp_dv_push_token: dto.pushToken,
          exp_dv_platform: dto.platform ?? null,
          exp_dv_app_version: dto.appVersion ?? null,
          exp_dv_updated_at: sql`now()`,
        },
      });
    return { ok: true };
  }

  async removeDevice(installId: string) {
    await this.dbObject.db.delete(expDevices).where(eq(expDevices.exp_dv_install_id, installId));
    return { ok: true };
  }

  /** Announcement to every registered install. Drops tokens Expo rejects. */
  async broadcast(title: string, body: string) {
    const devices = await this.dbObject.db
      .select({ id: expDevices.exp_dv_install_id, token: expDevices.exp_dv_push_token })
      .from(expDevices);
    const messages: ExpoPushMessage[] = devices
      .filter((d) => Expo.isExpoPushToken(d.token))
      .map((d) => ({ to: d.token, title, body, sound: 'default' }));

    let sent = 0;
    const stale: string[] = [];
    for (const chunk of this.expo.chunkPushNotifications(messages)) {
      try {
        const tickets = await this.expo.sendPushNotificationsAsync(chunk);
        tickets.forEach((ticket, i) => {
          if (ticket.status === 'ok') sent += 1;
          else if (ticket.details?.error === 'DeviceNotRegistered')
            stale.push(chunk[i].to as string);
        });
      } catch (error) {
        this.logger.error(
          `Broadcast chunk failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    for (const token of stale) {
      await this.dbObject.db.delete(expDevices).where(eq(expDevices.exp_dv_push_token, token));
    }
    return { devices: devices.length, sent, removed: stale.length };
  }

  // ------------------------------------------------------------------ AI --

  async parseTransaction(dto: ParseTransactionDto) {
    const todayM = moment(dto.today, 'YYYY-MM-DD', true);
    if (!todayM.isValid()) throw new BadRequestException('Invalid date');
    const categories = dto.categories.filter((c) => c.type === 1 || c.type === 2);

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
      ...categories.map((c) => `${c.id} | ${c.type === 2 ? 'income' : 'expense'} | ${c.label}`),
      'Accounts (id | name):',
      ...dto.accounts.map((a) => `${a.id} | ${a.name}`),
      '',
      `Note: ${JSON.stringify(dto.text)}`,
    ].join('\n');

    const reply = await this.gemini.generateText(prompt, { json: true, timeoutMs: 10000 });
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
    const dateM = moment(parsed.date, 'YYYY-MM-DD', true);
    const date =
      dateM.isValid() &&
      !dateM.isAfter(todayM, 'day') &&
      dateM.isAfter(todayM.clone().subtract(1, 'year'))
        ? dateM.format('YYYY-MM-DD')
        : todayM.format('YYYY-MM-DD');
    const category = categories.find((c) => c.id === parsed.categoryId && c.type === typeId);
    const account = dto.accounts.find((a) => a.id === parsed.accountId);
    const note =
      typeof parsed.note === 'string' && parsed.note.trim()
        ? parsed.note.trim().slice(0, 200)
        : null;

    return {
      typeId,
      title: title || null,
      amount: String(Math.round(amount * 100) / 100),
      date,
      categoryId: category?.id ?? null,
      accountId: account?.id ?? null,
      note,
    };
  }

  async suggestCategory(dto: SuggestCategoryDto) {
    if (!dto.candidates.length) return { categoryId: null };
    const prompt = [
      'You categorize personal finance transactions.',
      `Description: "${dto.title}"`,
      'Candidate categories (id: label):',
      ...dto.candidates.map((c) => `${c.id}: ${c.label}`),
      'Reply with only the single best matching category id from the list above, and nothing else.',
      'If none of the candidates are a reasonable match, reply with exactly: none',
    ].join('\n');
    const reply = await this.gemini.generateText(prompt);
    const match = reply ? dto.candidates.find((c) => c.id === reply.trim()) : undefined;
    return { categoryId: match?.id ?? null };
  }

  async monthlySummary(snapshot: Record<string, unknown>) {
    const json = JSON.stringify(snapshot);
    if (json.length > 6000) throw new BadRequestException('Snapshot too large');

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
      json,
    ].join('\n');

    const reply = await this.gemini.generateText(prompt, { timeoutMs: 12000 });
    const summary = reply?.replace(/[*#_`]/g, '').trim();
    if (!summary || summary.length > 1200) {
      throw new HttpException(
        'Could not generate a summary right now. Please try again later.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return { summary };
  }

  async cleanMerchants(dto: CleanMerchantsDto) {
    const batch = dto.descriptions;
    if (!batch.length) return { names: [] };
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

    const reply = await this.gemini.generateText(prompt, { json: true, timeoutMs: 12000 });
    let names: unknown = null;
    try {
      names = reply ? JSON.parse(reply) : null;
    } catch {
      names = null;
    }
    if (!Array.isArray(names) || names.length !== batch.length) {
      throw new HttpException('Could not clean titles right now', HttpStatus.SERVICE_UNAVAILABLE);
    }
    // Same trust rules as v1: short, and not itself bank noise; else null.
    return {
      names: names.map((n) => {
        const name = typeof n === 'string' ? n.replace(/\s+/g, ' ').trim() : '';
        return name && name.length <= 40 && !isNoisyTitle(name) ? name : null;
      }),
    };
  }
}
