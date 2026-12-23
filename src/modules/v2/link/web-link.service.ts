import { ConflictException, GoneException, Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'crypto';

import { DB } from '../../../database/database.constants';
import { Database } from '../../../database/types/Database';
import { ExpensifyUserRepository } from '../../../database/repositories/ExpensifyUser.repository';
import { kkQrLogins } from '../../../database/schemas/schema';
import { SessionService } from './session.service';

/** How long a QR code can be scanned before the web page shows a new one. */
export const QR_TTL_SECONDS = 60;
/** Time to tap Approve on the phone after scanning. */
const CONFIRM_TTL_SECONDS = 120;
/** Time for the web page to collect its tokens after approval. */
const COLLECT_TTL_SECONDS = 60;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');

/** "Chrome on macOS" from a user agent; good enough for a confirm prompt. */
export function describeBrowser(userAgent: string): string {
  const ua = userAgent || '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'A browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Android/.test(ua)
          ? 'Android'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  return os ? `${browser} on ${os}` : browser;
}

/**
 * Sign in to KanakkuKit web by scanning a QR code with the signed-in phone,
 * like WhatsApp Web:
 *
 *   web   start()   -> QR holds `code`; the web server keeps `pollToken`
 *   phone scan()    -> shows "Sign in on Chrome on macOS?"
 *   phone approve() -> web status() now returns tokens, once
 *
 * The code alone can't sign anyone in (polling needs the separate poll token),
 * and each step only moves forward, in single conditional updates.
 */
@Injectable()
export class WebLinkService {
  constructor(
    @Inject(DB) private readonly dbObject: Database,
    private readonly users: ExpensifyUserRepository,
    private readonly sessions: SessionService,
  ) {}

  private get db() {
    return this.dbObject.db;
  }

  // ---- web ----

  async start(userAgent: string, ip: string) {
    // Housekeeping: old attempts are useless; the index makes this cheap.
    await this.db
      .delete(kkQrLogins)
      .where(lt(kkQrLogins.kk_ql_expires_at, sql`now() - interval '10 minutes'`));

    const code = token();
    const pollToken = token();
    const [row] = await this.db
      .insert(kkQrLogins)
      .values({
        kk_ql_code_hash: sha256(code),
        kk_ql_poll_hash: sha256(pollToken),
        kk_ql_label: describeBrowser(userAgent).slice(0, 120),
        kk_ql_ip: (ip || '').slice(0, 64),
        kk_ql_expires_at: sql`now() + make_interval(secs => ${QR_TTL_SECONDS})`,
      })
      .returning({ expiresAt: kkQrLogins.kk_ql_expires_at });
    return { code, pollToken, expiresAt: row.expiresAt, ttlSeconds: QR_TTL_SECONDS };
  }

  async status(pollToken: string) {
    const [row] = await this.db
      .select({
        id: kkQrLogins.kk_ql_id,
        status: kkQrLogins.kk_ql_status,
        label: kkQrLogins.kk_ql_label,
        expired: sql<boolean>`${kkQrLogins.kk_ql_expires_at} < now()`,
      })
      .from(kkQrLogins)
      .where(eq(kkQrLogins.kk_ql_poll_hash, sha256(pollToken)))
      .limit(1);
    if (!row || row.status === 'consumed') return { status: 'expired' as const };
    if (row.status === 'rejected') return { status: 'rejected' as const };
    if (row.expired) return { status: 'expired' as const };
    if (row.status === 'pending' || row.status === 'scanned') {
      return { status: row.status as 'pending' | 'scanned' };
    }

    // Approved: hand out tokens exactly once, even if two polls race.
    const [claimed] = await this.db
      .update(kkQrLogins)
      .set({ kk_ql_status: 'consumed' })
      .where(and(eq(kkQrLogins.kk_ql_id, row.id), eq(kkQrLogins.kk_ql_status, 'approved')))
      .returning({ userId: kkQrLogins.kk_ql_user_id });
    if (!claimed?.userId) return { status: 'expired' as const };

    const user = await this.users.getOne({ user_id: claimed.userId });
    if (!user || user.exp_us_is_deleted) return { status: 'expired' as const };

    const session = await this.sessions.create(
      user.exp_us_id,
      user.exp_us_email ?? '',
      'web',
      row.label,
    );
    return {
      status: 'approved' as const,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      user: { email: user.exp_us_email, name: user.exp_us_name },
    };
  }

  // ---- phone ----

  async scan(userId: string, code: string) {
    const [row] = await this.db
      .update(kkQrLogins)
      .set({
        kk_ql_status: 'scanned',
        kk_ql_user_id: userId,
        kk_ql_expires_at: sql`now() + make_interval(secs => ${CONFIRM_TTL_SECONDS})`,
      })
      .where(
        and(
          eq(kkQrLogins.kk_ql_code_hash, sha256(code)),
          eq(kkQrLogins.kk_ql_status, 'pending'),
          gt(kkQrLogins.kk_ql_expires_at, sql`now()`),
        ),
      )
      .returning({
        label: kkQrLogins.kk_ql_label,
        createdAt: kkQrLogins.kk_ql_created_at,
      });
    if (row) return row;

    // Scanned twice by the same phone (e.g. after going back): fine.
    const [again] = await this.db
      .select({
        label: kkQrLogins.kk_ql_label,
        createdAt: kkQrLogins.kk_ql_created_at,
        userId: kkQrLogins.kk_ql_user_id,
        status: kkQrLogins.kk_ql_status,
      })
      .from(kkQrLogins)
      .where(
        and(
          eq(kkQrLogins.kk_ql_code_hash, sha256(code)),
          gt(kkQrLogins.kk_ql_expires_at, sql`now()`),
        ),
      )
      .limit(1);
    if (again?.status === 'scanned' && again.userId === userId) {
      return { label: again.label, createdAt: again.createdAt };
    }
    if (again) throw new ConflictException('This code was already used. Refresh the page.');
    throw new GoneException('This code has expired. Scan the new one on the page.');
  }

  async approve(userId: string, code: string) {
    const [row] = await this.db
      .update(kkQrLogins)
      .set({
        kk_ql_status: 'approved',
        kk_ql_expires_at: sql`now() + make_interval(secs => ${COLLECT_TTL_SECONDS})`,
      })
      .where(
        and(
          eq(kkQrLogins.kk_ql_code_hash, sha256(code)),
          eq(kkQrLogins.kk_ql_status, 'scanned'),
          eq(kkQrLogins.kk_ql_user_id, userId),
          gt(kkQrLogins.kk_ql_expires_at, sql`now()`),
        ),
      )
      .returning({ id: kkQrLogins.kk_ql_id });
    if (!row) throw new GoneException('This code has expired. Scan the new one on the page.');
    return { ok: true };
  }

  async reject(userId: string, code: string) {
    await this.db
      .update(kkQrLogins)
      .set({ kk_ql_status: 'rejected' })
      .where(
        and(
          eq(kkQrLogins.kk_ql_code_hash, sha256(code)),
          eq(kkQrLogins.kk_ql_user_id, userId),
          eq(kkQrLogins.kk_ql_status, 'scanned'),
        ),
      );
    return { ok: true };
  }
}
