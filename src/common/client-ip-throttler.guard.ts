import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

import { clientIp } from './client-ip';

/**
 * The global IP rate limit. Same as Nest's ThrottlerGuard, except that calls
 * from the KanakkuKit web server are counted per browser, not per web server
 * (otherwise every web user would share one budget).
 */
@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return clientIp(req);
  }
}
