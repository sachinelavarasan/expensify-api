import {
  HttpException,
  HttpStatus,
  Injectable,
  NestMiddleware,
  UnauthorizedException,
} from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';

import { ExpensifyService } from '../expensify.service';
import { ExpensifyUserRepository } from '../../../database/repositories/ExpensifyUser.repository';

@Injectable()
export class AuthExpensifyMiddleware implements NestMiddleware {
  constructor(
    private readonly authService: ExpensifyService,
    private config: ConfigService,
    private jwtService: JwtService,
    private usersRepository: ExpensifyUserRepository,
  ) {}

  async use(req: Request, res: Response, next: NextFunction) {
    const authHeaders = req.headers.authorization;
    const bearerToken = authHeaders?.startsWith('Bearer ') ? authHeaders.substring(7) : null;
    if (!bearerToken) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    const user = await this.tryOwnJwt(bearerToken);
    // console.log(user);

    if (!user) {
      throw new UnauthorizedException('Invalid session');
    }

    if (user.exp_us_is_deleted) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    // Plan §9 write freeze: once data moved to the local-first app, an old
    // app version on another phone must not write data that will never reach
    // the device. Reads, auth, deleting the account and the migration
    // endpoints themselves still work.
    if (user.exp_us_migrated_at && !this.allowedAfterMigration(req)) {
      throw new HttpException(
        {
          code: 'MIGRATED',
          message: 'Your data has moved to the KanakkuKit app. Please continue there.',
        },
        HttpStatus.CONFLICT,
      );
    }

    (req as any).user = user;
    req['user'] = user;
    next();
  }

  private allowedAfterMigration(req: Request) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    const path = (req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
    return (
      /\/expensify\/migration(\/|$)/.test(path) ||
      /\/expensify\/auth\//.test(path) ||
      /\/expensify\/account\/delete$/.test(path) ||
      /\/expensify\/disable-notification$/.test(path)
    );
  }

  private async tryOwnJwt(token: string) {
    let payload: { exp_us_id?: string };
    try {
      payload = await this.jwtService.verifyAsync(token, {
        secret: this.config.get('EXPENSIFY_JWT_ACCESS_SECRET'),
      });
    } catch (e) {
      // Bad / expired token: a real 401, the app refreshes and retries.
      return null;
    }
    if (!payload?.exp_us_id) return null;
    // Deliberately outside the try: a database error (cold start, timeout)
    // must surface as a 5xx, not a 401. As a 401 it made the app refresh a
    // perfectly valid token and then fail the retry with "401", which looked
    // like an auth problem.
    return await this.usersRepository.getOne({ user_id: payload.exp_us_id });
  }
}
