import {
  Controller,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { secureCompare } from '../common/secure-compare';
import { DefaultsResult, KkCopyService, UserCopyResult } from './kk-copy.service';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const UUID = /^[0-9a-fA-F-]{36}$/;

/**
 * Admin: copy Expensify accounts + data into the KanakkuKit database.
 * Run by hand (Postman). Header `x-admin-token: <KK_COPY_ADMIN_TOKEN>`;
 * without the env var set, every call is refused.
 *
 *   POST /v2/admin/copy-expensify?email=a@b.com            one user, dry run
 *   POST /v2/admin/copy-expensify?userId=<uuid>&apply=true one user, write
 *   POST /v2/admin/copy-expensify?all=true                 all users, dry run
 *   POST /v2/admin/copy-expensify?all=true&apply=true&limit=20&after=<nextCursor>
 *
 * `apply` defaults to false: only apply=true writes. `files=false` skips
 * copying receipt images. "All" works in pages: repeat with `after` set to
 * the returned nextCursor until it is null. Users who already have
 * KanakkuKit data are skipped, unless `replace=true`: their KanakkuKit data
 * is cleared and replaced by the Expensify copy (writing that needs
 * `confirm=true` as well, and can't be undone). `settings` (app
 * preferences) and sign-ins are kept.
 *
 *   POST ...?email=a@b.com&replace=true                          preview
 *   POST ...?email=a@b.com&replace=true&apply=true&confirm=true  replace one
 *   POST ...?all=true&replace=true&apply=true&confirm=true       replace all
 */
@Controller('v2/admin')
export class KkCopyController {
  constructor(private readonly copy: KkCopyService) {}

  @Post('copy-expensify')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async copyExpensify(
    @Headers('x-admin-token') token: string,
    @Query('userId') userId?: string,
    @Query('email') email?: string,
    @Query('all') all?: string,
    @Query('apply') apply?: string,
    @Query('files') files?: string,
    @Query('limit') limitParam?: string,
    @Query('after') after?: string,
    @Query('replace') replace?: string,
    @Query('confirm') confirm?: string,
  ) {
    if (!secureCompare(token, process.env.KK_COPY_ADMIN_TOKEN)) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    const isAll = all === 'true';
    if (!isAll && !userId && !email) {
      throw new HttpException('Pass userId, email or all=true', HttpStatus.BAD_REQUEST);
    }
    if (isAll && (userId || email)) {
      throw new HttpException('Pass either all=true or one user, not both', HttpStatus.BAD_REQUEST);
    }
    if (userId && !UUID.test(userId)) {
      throw new HttpException('userId must be a uuid', HttpStatus.BAD_REQUEST);
    }
    if (after && !UUID.test(after)) {
      throw new HttpException('after must be a nextCursor value', HttpStatus.BAD_REQUEST);
    }
    const opts = { apply: apply === 'true', files: files !== 'false', replace: replace === 'true' };
    if (opts.apply && opts.replace && confirm !== 'true') {
      throw new HttpException(
        "replace=true clears these users' KanakkuKit data (on every phone, at its next sync) and writes the Expensify copy in its place. This can't be undone. Add confirm=true to go ahead, or drop apply=true to preview.",
        HttpStatus.BAD_REQUEST,
      );
    }
    const mode = `${opts.apply ? 'apply' : 'dry_run'}${opts.replace ? '_replace' : ''}`;

    try {
      if (opts.apply) await this.copy.assertReady();

      if (!isAll) {
        const user = await this.copy.findUser({ userId, email });
        const result = await this.copy.copyUser(user, opts);
        return { mode, summary: summarize([result]), users: [result] };
      }

      const limit = Math.min(Math.max(Number(limitParam) || DEFAULT_LIMIT, 1), MAX_LIMIT);
      const [{ users, nextCursor }, totalUsers] = await Promise.all([
        this.copy.listUsers(after, limit),
        this.copy.countUsers(),
      ]);
      const results: UserCopyResult[] = [];
      // One at a time: keeps database load low; a failure is reported per user.
      for (const user of users) results.push(await this.copy.copyUser(user, opts));
      return {
        mode,
        totalUsers,
        page: { after: after ?? null, size: users.length, nextCursor },
        summary: summarize(results),
        users: results,
      };
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw new HttpException(
        `Copy failed: ${(e as Error)?.message || 'unknown error'}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Expensify's default categories for users already copied (the main copy
   * now includes them). Adds the defaults KanakkuKit doesn't have built in and
   * moves records the copy put in Others back to their real category; records
   * re-categorised in KanakkuKit are left alone. Same token, users and paging
   * as copy-expensify; apply=true writes, otherwise a preview.
   *
   *   POST /v2/admin/copy-expensify-categories?email=a@b.com
   *   POST /v2/admin/copy-expensify-categories?all=true&apply=true&limit=20&after=<nextCursor>
   */
  @Post('copy-expensify-categories')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async copyDefaultCategories(
    @Headers('x-admin-token') token: string,
    @Query('userId') userId?: string,
    @Query('email') email?: string,
    @Query('all') all?: string,
    @Query('apply') apply?: string,
    @Query('limit') limitParam?: string,
    @Query('after') after?: string,
  ) {
    if (!secureCompare(token, process.env.KK_COPY_ADMIN_TOKEN)) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    const isAll = all === 'true';
    if (!isAll && !userId && !email) {
      throw new HttpException('Pass userId, email or all=true', HttpStatus.BAD_REQUEST);
    }
    if (isAll && (userId || email)) {
      throw new HttpException('Pass either all=true or one user, not both', HttpStatus.BAD_REQUEST);
    }
    if (userId && !UUID.test(userId)) {
      throw new HttpException('userId must be a uuid', HttpStatus.BAD_REQUEST);
    }
    if (after && !UUID.test(after)) {
      throw new HttpException('after must be a nextCursor value', HttpStatus.BAD_REQUEST);
    }
    const opts = { apply: apply === 'true' };
    const mode = opts.apply ? 'apply' : 'dry_run';
    try {
      if (!isAll) {
        const user = await this.copy.findUser({ userId, email });
        const result = await this.copy.copyDefaultCategories(user, opts);
        return { mode, summary: summarizeDefaults([result]), users: [result] };
      }
      const limit = Math.min(Math.max(Number(limitParam) || DEFAULT_LIMIT, 1), MAX_LIMIT);
      const [{ users, nextCursor }, totalUsers] = await Promise.all([
        this.copy.listUsers(after, limit),
        this.copy.countUsers(),
      ]);
      const results: DefaultsResult[] = [];
      for (const user of users) results.push(await this.copy.copyDefaultCategories(user, opts));
      return {
        mode,
        totalUsers,
        page: { after: after ?? null, size: users.length, nextCursor },
        summary: summarizeDefaults(results),
        users: results,
      };
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw new HttpException(
        `Default categories failed: ${(e as Error)?.message || 'unknown error'}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}

function summarize(results: UserCopyResult[]) {
  const byStatus: Record<string, number> = {};
  const logins: Record<string, number> = {};
  const rows: Record<string, number> = {};
  let rowsRemoved = 0;
  let existingRows = 0;
  let attachmentsCopied = 0;
  let attachmentsFailed = 0;
  for (const r of results) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    logins[r.login] = (logins[r.login] ?? 0) + 1;
    if (['would_copy', 'copied', 'would_replace', 'replaced'].includes(r.status)) {
      for (const [k, v] of Object.entries(r.counts ?? {})) rows[k] = (rows[k] ?? 0) + v;
    }
    rowsRemoved += r.rowsRemoved ?? 0;
    existingRows += r.existingRows ?? 0;
    attachmentsCopied += r.attachments?.copied ?? 0;
    attachmentsFailed += r.attachments?.failed ?? 0;
  }
  return {
    users: results.length,
    byStatus,
    logins,
    rows,
    ...(rowsRemoved ? { rowsRemoved } : {}),
    ...(existingRows ? { existingRowsToReplace: existingRows } : {}),
    attachments: { copied: attachmentsCopied, failed: attachmentsFailed },
  };
}

function summarizeDefaults(results: DefaultsResult[]) {
  const byStatus: Record<string, number> = {};
  const totals = {
    categoriesAdded: 0,
    transactions: 0,
    budgets: 0,
    recurring: 0,
  };
  for (const r of results) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.status === 'would_update' || r.status === 'updated') {
      for (const k of Object.keys(totals) as (keyof typeof totals)[])
        totals[k] += r.counts?.[k] ?? 0;
    }
  }
  return { users: results.length, byStatus, ...totals };
}
