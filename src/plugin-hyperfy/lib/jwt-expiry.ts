/** Longest token looked into */
const MAX_TOKEN = 10_000;

/**
 * When a JSON Web Token runs out (its `exp`, as milliseconds since 1970), or null when it does not
 * say or is no such token. Nothing is verified: only for judging whether using it is still worth a try.
 */
export function jwtExpiry(token: unknown): number | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN) return null;
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}
