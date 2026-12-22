import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAppCheck } from 'firebase-admin/app-check';

/**
 * Firebase App Check for the account-less /v2 API (plan §8): only genuine
 * copies of the app (Play Integrity) may call it.
 *
 * APPCHECK_ENFORCE=true rejects bad or missing tokens. Anything else is
 * monitor mode: failures are logged and the request continues, so the guard
 * can be rolled out before every install sends tokens.
 *
 * Credentials: FIREBASE_SERVICE_ACCOUNT (the service-account JSON as one env
 * string) or the default Google credentials of the host.
 */
@Injectable()
export class AppCheckGuard implements CanActivate {
  private readonly logger = new Logger(AppCheckGuard.name);
  private app: App | null | undefined;

  private firebase(): App | null {
    if (this.app !== undefined) return this.app;
    try {
      const existing = getApps()[0];
      if (existing) {
        this.app = existing;
      } else if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        this.app = initializeApp({
          credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
        });
      } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.FIREBASE_CONFIG) {
        this.app = initializeApp();
      } else {
        this.app = null;
      }
    } catch (error) {
      this.logger.error(`Firebase init failed: ${error instanceof Error ? error.message : error}`);
      this.app = null;
    }
    return this.app;
  }

  private get enforce() {
    return process.env.APPCHECK_ENFORCE === 'true';
  }

  private reject(reason: string): boolean {
    if (this.enforce) {
      throw new HttpException(
        { code: 'APP_CHECK_FAILED', message: 'Unauthorized' },
        HttpStatus.UNAUTHORIZED,
      );
    }
    this.logger.warn(`App Check (monitor mode): ${reason}`);
    return true;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const token = req.headers['x-firebase-appcheck'];
    if (typeof token !== 'string' || !token) return this.reject('missing token');

    const app = this.firebase();
    if (!app) return this.reject('Firebase is not configured');

    try {
      await getAppCheck(app).verifyToken(token);
      return true;
    } catch {
      return this.reject('invalid token');
    }
  }
}
