import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

const INSTALL_ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Rate limits per app install (X-Install-Id) instead of per IP, since many
 * phones can share one carrier IP. Falls back to the IP when the header is
 * missing or malformed. Runs alongside the global IP throttler.
 */
@Injectable()
export class InstallThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const id = req.headers?.['x-install-id'];
    return typeof id === 'string' && INSTALL_ID.test(id) ? `install:${id}` : `ip:${req.ip}`;
  }
}
