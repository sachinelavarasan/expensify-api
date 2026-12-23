import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

const CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';
const ISSUERS: [string, ...string[]] = ['accounts.google.com', 'https://accounts.google.com'];

type GooglePayload = {
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
};

/**
 * Verifies a Google Sign-In ID token without an extra library: RS256 against
 * Google's published certificates (cached for their max-age), audience = our
 * OAuth Web client id(s) in GOOGLE_WEB_CLIENT_ID (comma-separated), issuer =
 * Google. Only emails Google has verified are accepted.
 */
@Injectable()
export class GoogleIdTokenService {
  private readonly logger = new Logger(GoogleIdTokenService.name);
  private certs: Record<string, string> | null = null;
  private certsExpireAt = 0;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  private async loadCerts(force = false): Promise<Record<string, string>> {
    if (!force && this.certs && Date.now() < this.certsExpireAt) return this.certs;
    let res: Response;
    try {
      res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(5000) });
    } catch (e) {
      this.logger.warn(`Google certs fetch failed: ${(e as Error)?.message}`);
      throw new ServiceUnavailableException('Google sign-in is unavailable, try again');
    }
    if (!res.ok) throw new ServiceUnavailableException('Google sign-in is unavailable, try again');
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1]);
    this.certs = (await res.json()) as Record<string, string>;
    this.certsExpireAt = Date.now() + (maxAge > 0 ? maxAge : 3600) * 1000;
    return this.certs;
  }

  async verify(idToken: string): Promise<{ email: string; name: string | null }> {
    const audience = (this.config.get<string>('GOOGLE_WEB_CLIENT_ID') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!audience.length) {
      throw new ServiceUnavailableException('Google sign-in is not set up on the server');
    }

    const decoded = this.jwt.decode(idToken, { complete: true }) as {
      header?: { kid?: string; alg?: string };
    } | null;
    const kid = decoded?.header?.kid;
    if (!kid || decoded?.header?.alg !== 'RS256') {
      throw new UnauthorizedException('Invalid Google sign-in');
    }
    let cert = (await this.loadCerts())[kid];
    // Google rotates keys; a new kid means our cached set is stale.
    if (!cert) cert = (await this.loadCerts(true))[kid];
    if (!cert) throw new UnauthorizedException('Invalid Google sign-in');

    let payload: GooglePayload;
    try {
      payload = await this.jwt.verifyAsync<GooglePayload>(idToken, {
        publicKey: cert,
        algorithms: ['RS256'],
        audience: audience as [string, ...string[]],
        issuer: ISSUERS,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired Google sign-in');
    }

    const verified = payload.email_verified === true || payload.email_verified === 'true';
    if (!payload.email || !verified) {
      throw new UnauthorizedException('Your Google account email is not verified');
    }
    return { email: payload.email.toLowerCase(), name: payload.name ?? null };
  }
}
