import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import { ExpensifyUserRepository } from '../../../database/repositories/ExpensifyUser.repository';
import { SessionService } from '../link/session.service';

/**
 * Signed-in user for the KanakkuKit sync endpoints. Same access token as the
 * v1 app (`/expensify/auth/login`), but unlike the v1 middleware it does not
 * block migrated users: KanakkuKit is where migrated users continue.
 */
@Injectable()
export class JwtUserGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly users: ExpensifyUserRepository,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers?.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new UnauthorizedException('Sign in to sync');

    let payload: { exp_us_id?: string; sid?: string };
    try {
      payload = await this.jwt.verifyAsync(token, {
        secret: this.config.get('EXPENSIFY_JWT_ACCESS_SECRET'),
      });
    } catch {
      // Expired or bad token: a real 401, the app refreshes and retries.
      throw new UnauthorizedException('Invalid session');
    }
    if (!payload?.exp_us_id) throw new UnauthorizedException('Invalid session');

    // Outside the try: a database error must surface as a 5xx, not a 401,
    // or the app would throw away a valid session.
    const user = await this.users.getOne({ user_id: payload.exp_us_id });
    if (!user || user.exp_us_is_deleted) throw new UnauthorizedException('Invalid session');

    // Session tokens (KanakkuKit phones and QR-linked browsers) name their
    // session: one logged out from another device is refused right away.
    // Plain v1 tokens have no sid and keep working (Expensify app).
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
