import { describe, expect, it } from 'vitest';
import { jwtExpiry } from './jwt-expiry';

const jwt = (claims: unknown) => ['{"alg":"HS256"}', typeof claims === 'string' ? claims : JSON.stringify(claims), 'signature'].map((part) => Buffer.from(part).toString('base64url')).join('.');

describe('jwtExpiry', () => {
  it('is the exp of the token in milliseconds', () => {
    expect(jwtExpiry(jwt({ sub: 'coo', exp: 1_800_000_000 }))).toBe(1_800_000_000_000);
  });

  it.each<[string, unknown]>([
    ['no exp', jwt({ sub: 'coo' })],
    ['an exp that is no number', jwt({ exp: '1800000000' })],
    ['an exp that is not finite', jwt('{"exp":1e999}')],
    ['claims that are null', jwt(null)],
    ['claims that are not JSON', jwt('exp')],
    ['no claims', 'opaque'],
    ['nothing', ''],
    ['no string', undefined],
    ['more than a token holds', jwt({ exp: 1, more: 'x'.repeat(10_000) })],
  ])('is not known for a token with %s', (_what, token) => {
    expect(jwtExpiry(token)).toBeNull();
  });
});
