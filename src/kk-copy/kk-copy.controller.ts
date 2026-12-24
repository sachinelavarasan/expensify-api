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
import { KkCopyService, UserCopyResult } from './kk-copy.service';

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
 * the returned nextCursor until it is null. Safe to re-run: users who
 * already have KanakkuKit data are skipped.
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
    const opts = { apply: apply === 'true', files: files !== 'false' };
    const mode = opts.apply ? 'apply' : 'dry_run';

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
}

function summarize(results: UserCopyResult[]) {
  const byStatus: Record<string, number> = {};
  const logins: Record<string, number> = {};
  const rows: Record<string, number> = {};
  let attachmentsCopied = 0;
  let attachmentsFailed = 0;
  for (const r of results) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    logins[r.login] = (logins[r.login] ?? 0) + 1;
    if (r.status === 'would_copy' || r.status === 'copied') {
      for (const [k, v] of Object.entries(r.counts ?? {})) rows[k] = (rows[k] ?? 0) + v;
    }
    attachmentsCopied += r.attachments?.copied ?? 0;
    attachmentsFailed += r.attachments?.failed ?? 0;
  }
  return {
    users: results.length,
    byStatus,
    logins,
    rows,
    attachments: { copied: attachmentsCopied, failed: attachmentsFailed },
  };
}
