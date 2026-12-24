import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';

/**
 * KanakkuKit's own token secrets (KK_JWT_ACCESS_SECRET, KK_JWT_REFRESH_SECRET),
 * so a KanakkuKit token is never accepted by the Expensify API and an
 * Expensify token never by KanakkuKit.
 *
 * Until they are set, KanakkuKit falls back to the old shared secrets and
 * works exactly as before (nothing breaks on deploy). Once set:
 *  - every new KanakkuKit token is signed with them;
 *  - tokens of KanakkuKit device/web sessions made before (old secret, with a
 *    session id) are still accepted, checked against kk_sessions as always,
 *    and swapped for new ones at their next refresh - nobody is signed out;
 *  - plain tokens on the old secret (what the Expensify app uses) are refused.
 */
export type KkTokenKind = 'access' | 'refresh';

const LEGACY: Record<KkTokenKind, string> = {
  access: 'EXPENSIFY_JWT_ACCESS_SECRET',
  refresh: 'EXPENSIFY_JWT_REFRESH_SECRET',
};
const OWN: Record<KkTokenKind, string> = {
  access: 'KK_JWT_ACCESS_SECRET',
  refresh: 'KK_JWT_REFRESH_SECRET',
};

/** The secret new KanakkuKit tokens are signed with. */
export function kkSecret(config: ConfigService, kind: KkTokenKind): string {
  return config.get<string>(OWN[kind]) || config.get<string>(LEGACY[kind]) || '';
}

/** Expiry of plain sign-in tokens (session tokens set their own). */
export function kkExpiry(config: ConfigService, kind: KkTokenKind): JwtSignOptions['expiresIn'] {
  const own = config.get<string>(
    kind === 'access' ? 'KK_JWT_ACCESS_EXPIRY' : 'KK_JWT_REFRESH_EXPIRY',
  );
  const legacy = config.get<string>(
    kind === 'access' ? 'EXPENSIFY_JWT_ACCESS_EXPIRY' : 'EXPENSIFY_JWT_REFRESH_EXPIRY',
  );
  return (own || legacy || (kind === 'access' ? '7d' : '90d')) as JwtSignOptions['expiresIn'];
}

/**
 * Verifies a KanakkuKit token (rules above). Throws like verifyAsync when the
 * token isn't valid for KanakkuKit.
 */
export async function verifyKkToken<T extends object & { sid?: string }>(
  jwt: JwtService,
  config: ConfigService,
  token: string,
  kind: KkTokenKind,
  options: { ignoreExpiration?: boolean } = {},
): Promise<T> {
  const own = kkSecret(config, kind);
  try {
    return await jwt.verifyAsync<T>(token, { secret: own, ...options });
  } catch (err) {
    const legacy = config.get<string>(LEGACY[kind]);
    if (!legacy || legacy === own) throw err;
    const payload = await jwt.verifyAsync<T>(token, { secret: legacy, ...options });
    if (!payload?.sid) throw err;
    return payload;
  }
}
