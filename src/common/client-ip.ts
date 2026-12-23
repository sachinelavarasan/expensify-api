import { secureCompare } from './secure-compare';

/**
 * The KanakkuKit web app calls this API from its own server (so session
 * cookies stay httpOnly). It proves that with X-Web-Client-Secret
 * (env WEB_BFF_SECRET) and passes the browser's address in X-Client-IP.
 */
export function hasWebClientSecret(req: Record<string, any>): boolean {
  const expected = process.env.WEB_BFF_SECRET;
  const given = req.headers?.['x-web-client-secret'];
  if (!expected || expected.length < 32 || typeof given !== 'string') return false;
  return secureCompare(given, expected);
}

/** The caller's IP: the browser's for the trusted web server, otherwise the request's. */
export function clientIp(req: Record<string, any>): string {
  if (hasWebClientSecret(req)) {
    const forwarded = req.headers?.['x-client-ip'];
    if (typeof forwarded === 'string' && forwarded.length > 0 && forwarded.length <= 64) {
      return forwarded;
    }
  }
  return String(req.ip ?? '');
}
