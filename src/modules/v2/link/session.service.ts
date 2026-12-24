import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';

import { KkDb } from '../../../kk-database/kk-db';
import { kkSessions } from '../../../kk-database/kk-schema';
import { KkUsers } from '../../../kk-database/kk-users';
import { kkSecret, verifyKkToken } from '../auth/kk-jwt';

export type SessionKind = 'app' | 'web';

/**
 * Per kind: how long the access token lives (short is fine, every request
 * checks the session anyway), how long an unused session lasts (sliding), and
 * how many an account may have before the oldest is logged out.
 */
const POLICY: Record<SessionKind, { accessSeconds: number; days: number; max: number }> = {
  app: { accessSeconds: 60 * 60, days: 90, max: 20 },
  web: { accessSeconds: 15 * 60, days: 30, max: 10 },
};

type RefreshPayload = { exp_us_id: string; sid: string; typ: string };

export type SessionTokens = { accessToken: string; refreshToken: string };

/**
 * KanakkuKit signed-in devices ("Devices" in the app). Each phone and each
 * QR-linked browser gets a session row; its tokens carry the id (`sid`), and
 * JwtUserGuard refuses tokens of a session that was logged out.
 *
 * Sign-in returns plain tokens (no sid); the phone swaps them for a session
 * right away. Secrets: auth/kk-jwt.ts (KanakkuKit's own, not Expensify's).
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly kk: KkDb,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly users: KkUsers,
  ) {}

  // Sessions live in the KanakkuKit database (kk-database/kk-schema.ts).
  private get db() {
    return this.kk.orm;
  }

  async create(userId: string, email: string, kind: SessionKind, label: string) {
    const [row] = await this.db
      .insert(kkSessions)
      .values({
        kk_se_user_id: userId,
        kk_se_kind: kind,
        kk_se_label: label.slice(0, 120),
        kk_se_expires_at: sql`now() + make_interval(days => ${POLICY[kind].days})`,
      })
      .returning({ id: kkSessions.kk_se_id });
    await this.trim(userId, kind);
    return { sessionId: row.id, ...(await this.issueTokens(userId, email, row.id, kind)) };
  }

  /** New tokens for a session that is still signed in (sliding expiry). */
  async refresh(refreshToken: string, kind: SessionKind): Promise<SessionTokens> {
    let payload: RefreshPayload;
    try {
      payload = await verifyKkToken<RefreshPayload>(this.jwt, this.config, refreshToken, 'refresh');
    } catch {
      throw new UnauthorizedException('Invalid session');
    }
    if (payload?.typ !== kind || !payload.sid || !payload.exp_us_id) {
      throw new UnauthorizedException('Invalid session');
    }
    const [session] = await this.db
      .update(kkSessions)
      .set({
        kk_se_last_seen_at: sql`now()`,
        kk_se_expires_at: sql`now() + make_interval(days => ${POLICY[kind].days})`,
      })
      .where(
        and(
          eq(kkSessions.kk_se_id, payload.sid),
          eq(kkSessions.kk_se_user_id, payload.exp_us_id),
          eq(kkSessions.kk_se_kind, kind),
          isNull(kkSessions.kk_se_revoked_at),
          gt(kkSessions.kk_se_expires_at, sql`now()`),
        ),
      )
      .returning({ id: kkSessions.kk_se_id });
    if (!session) {
      // Logged out from another device (Linked devices) vs. merely expired:
      // the phone clears itself only for the first. Expired keeps its data
      // and asks to sign in again. Only an unexpired session counts, so an
      // old token can't trigger a wipe long after the fact.
      const [ended] = await this.db
        .select({
          revokedAt: kkSessions.kk_se_revoked_at,
          reason: kkSessions.kk_se_revoke_reason,
        })
        .from(kkSessions)
        .where(
          and(
            eq(kkSessions.kk_se_id, payload.sid),
            eq(kkSessions.kk_se_user_id, payload.exp_us_id),
            eq(kkSessions.kk_se_kind, kind),
            gt(kkSessions.kk_se_expires_at, sql`now()`),
          ),
        );
      // Ended to make room under the device cap: not a sign-out anyone asked
      // for, so the phone keeps its data and just asks to sign in again.
      if (ended?.revokedAt && ended.reason !== 'limit') {
        throw new UnauthorizedException({
          code: 'SESSION_REVOKED',
          message: 'This device was signed out from another device',
        });
      }
      throw new UnauthorizedException('Invalid session');
    }

    const user = await this.users.byId(payload.exp_us_id);
    if (!user) throw new UnauthorizedException('Invalid session');
    return this.issueTokens(user.kk_us_id, user.kk_us_email, session.id, kind);
  }

  /** Sign-out with only a refresh token (web). Unknown or expired tokens are a no-op. */
  async logoutWithRefreshToken(refreshToken: string) {
    try {
      const payload = await verifyKkToken<RefreshPayload>(
        this.jwt,
        this.config,
        refreshToken,
        'refresh',
        { ignoreExpiration: true },
      );
      if (payload?.sid && payload.exp_us_id) await this.end(payload.exp_us_id, payload.sid);
    } catch {
      // Already unusable.
    }
    return { ok: true };
  }

  /** The session's kind if it is still signed in, else null. Used on every request. */
  async activeKind(userId: string, sessionId: string): Promise<SessionKind | null> {
    const [row] = await this.db
      .select({ kind: kkSessions.kk_se_kind })
      .from(kkSessions)
      .where(
        and(
          eq(kkSessions.kk_se_id, sessionId),
          eq(kkSessions.kk_se_user_id, userId),
          isNull(kkSessions.kk_se_revoked_at),
          gt(kkSessions.kk_se_expires_at, sql`now()`),
        ),
      )
      .limit(1);
    return (row?.kind as SessionKind) ?? null;
  }

  async list(userId: string, currentId?: string) {
    const rows = await this.db
      .select({
        id: kkSessions.kk_se_id,
        kind: kkSessions.kk_se_kind,
        label: kkSessions.kk_se_label,
        createdAt: kkSessions.kk_se_created_at,
        lastSeenAt: kkSessions.kk_se_last_seen_at,
      })
      .from(kkSessions)
      .where(
        and(
          eq(kkSessions.kk_se_user_id, userId),
          isNull(kkSessions.kk_se_revoked_at),
          gt(kkSessions.kk_se_expires_at, sql`now()`),
        ),
      )
      .orderBy(desc(kkSessions.kk_se_last_seen_at));
    // Timestamps come back as Postgres text; send ISO so every client parses them.
    const iso = (v: string) => new Date(v).toISOString();
    return rows.map((r) => ({
      ...r,
      createdAt: iso(r.createdAt),
      lastSeenAt: iso(r.lastSeenAt),
      current: r.id === currentId,
    }));
  }

  /** Log one device out. */
  async revoke(userId: string, sessionId: string) {
    if (!(await this.end(userId, sessionId))) throw new NotFoundException('Already logged out');
    return { ok: true };
  }

  /** Log out every device except the one asking. */
  async revokeOthers(userId: string, keepId?: string) {
    await this.db
      .update(kkSessions)
      .set({ kk_se_revoked_at: sql`now()`, kk_se_revoke_reason: 'user' })
      .where(
        and(
          eq(kkSessions.kk_se_user_id, userId),
          isNull(kkSessions.kk_se_revoked_at),
          ...(keepId ? [ne(kkSessions.kk_se_id, keepId)] : []),
        ),
      );
    return { ok: true };
  }

  /** Swap a plain sign-in token (no sid) for a phone session. */
  assertPlainToken(sessionId: string | undefined) {
    if (sessionId) throw new ConflictException('This device already has a session');
  }

  private async end(userId: string, sessionId: string) {
    const [row] = await this.db
      .update(kkSessions)
      .set({ kk_se_revoked_at: sql`now()`, kk_se_revoke_reason: 'user' })
      .where(
        and(
          eq(kkSessions.kk_se_id, sessionId),
          eq(kkSessions.kk_se_user_id, userId),
          isNull(kkSessions.kk_se_revoked_at),
        ),
      )
      .returning({ id: kkSessions.kk_se_id });
    return !!row;
  }

  private async issueTokens(
    userId: string,
    email: string,
    sid: string,
    kind: SessionKind,
  ): Promise<SessionTokens> {
    const accessToken = await this.jwt.signAsync(
      { exp_us_id: userId, email, sid },
      {
        secret: kkSecret(this.config, 'access'),
        expiresIn: POLICY[kind].accessSeconds,
      },
    );
    const refreshToken = await this.jwt.signAsync(
      { exp_us_id: userId, sid, typ: kind },
      {
        secret: kkSecret(this.config, 'refresh'),
        expiresIn: POLICY[kind].days * 24 * 60 * 60,
      },
    );
    return { accessToken, refreshToken };
  }

  private async trim(userId: string, kind: SessionKind) {
    const active = (await this.list(userId)).filter((s) => s.kind === kind);
    const extra = active.slice(POLICY[kind].max).map((s) => s.id);
    if (extra.length) {
      await this.db
        .update(kkSessions)
        .set({ kk_se_revoked_at: sql`now()`, kk_se_revoke_reason: 'limit' })
        .where(inArray(kkSessions.kk_se_id, extra));
    }
  }
}
