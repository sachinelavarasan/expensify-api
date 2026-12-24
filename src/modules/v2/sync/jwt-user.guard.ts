import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import { asAccountUser, KkUsers } from '../../../kk-database/kk-users';
import { SessionService } from '../link/session.service';
import { verifyKkToken } from '../auth/kk-jwt';

/**
 * Signed-in user for the KanakkuKit endpoints: a KanakkuKit account
 * (kk_users). Tokens from /v2/auth and /v2/sessions, on KanakkuKit's own
 * secrets (auth/kk-jwt.ts); Expensify app tokens are refused once those are set.
 * `req.user` keeps the exp_us_* field names (asAccountUser).
 */
@Injectable()
export class JwtUserGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly users: KkUsers,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers?.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new UnauthorizedException('Sign in to sync');

    let payload: { exp_us_id?: string; sid?: string };
    try {
      payload = await verifyKkToken(this.jwt, this.config, token, 'access');
    } catch {
      // Expired or bad token: a real 401, the app refreshes and retries.
      throw new UnauthorizedException('Invalid session');
    }
    if (!payload?.exp_us_id) throw new UnauthorizedException('Invalid session');

    // Outside the try: a database error must surface as a 5xx, not a 401,
    // or the app would throw away a valid session.
    const row = await this.users.byId(payload.exp_us_id);
    if (!row) throw new UnauthorizedException('Invalid session');
    const user = asAccountUser(row);

    // Session tokens (KanakkuKit phones and QR-linked browsers) name their
    // session: one logged out from another device is refused right away.
    // Plain tokens (right after sign-in, before the device swap) have no sid.
    if (payload.sid) {
      const kind = await this.sessions.activeKind(user.exp_us_id, payload.sid);
      if (!kind) throw new UnauthorizedException('Invalid session');
      req.sessionId = payload.sid;
      req.sessionKind = kind;
    }

    req.user = user;
    return true;
  }
}
