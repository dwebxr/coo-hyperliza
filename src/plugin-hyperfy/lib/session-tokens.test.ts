import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionTokens } from './session-tokens';

const A = 'https://a.test';
const B = 'https://b.test';

/** As the engine's NodeStorage: null or undefined removes the key; every write is kept, as the file would be */
function storageWith(initial: Record<string, unknown> = {}) {
  let data: Record<string, unknown> = { ...initial };
  const files: Record<string, unknown>[] = [];
  const write = (next: Record<string, unknown>) => void files.push({ ...(data = next) });
  return {
    files,
    data: () => data,
    get: (key: string) => data[key] || null,
    set: (key: string, value: unknown) => {
      const { [key]: _old, ...rest } = data;
      write(value === undefined || value === null ? rest : { ...rest, [key]: value });
    },
    remove: (key: string) => {
      const { [key]: _old, ...rest } = data;
      write(rest);
    },
  };
}

let logged: () => string;
beforeEach(() => {
  const spies = (['log', 'info', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
  logged = () => spies.flatMap((spy) => spy.mock.calls.flat()).map(String).join('\n');
});
afterEach(() => vi.restoreAllMocks());

describe('SessionTokens', () => {
  it("keeps one token per world's origin and gives each world its own only", () => {
    const tokens = new SessionTokens(storageWith());
    tokens.save(A, 'token-a');
    expect(tokens.get(A)).toBe('token-a');
    expect(tokens.get(B)).toBeNull();
    tokens.save(B, 'token-b');
    expect([tokens.get(A), tokens.get(B)]).toEqual(['token-a', 'token-b']);
    // Another scheme or port is another world
    expect(tokens.get('http://a.test')).toBeNull();
    expect(tokens.get('https://a.test:8443')).toBeNull();
  });

  it('takes the token saved before tokens were kept per world as that of the world it is told, once, and of no other', () => {
    const storage = storageWith({ authToken: 'old-token', prefs: { ui: 1 } });
    const tokens = new SessionTokens(storage);
    // Asking for a token takes nothing over
    expect([tokens.get(A), tokens.get(B)]).toEqual([null, null]);
    expect(storage.files).toEqual([]);
    tokens.takeOver(A);
    tokens.takeOver(B);
    expect([tokens.get(A), tokens.get(B)]).toEqual(['old-token', null]);
    // One write. The old value stays where an older version looks for it
    expect(storage.files).toEqual([{ authToken: 'old-token', authTokens: { [A]: 'old-token' }, prefs: { ui: 1 } }]);
    // The next process, with another WS_URL
    const next = new SessionTokens(storage);
    next.takeOver(B);
    expect([next.get(B), next.get(A)]).toEqual([null, 'old-token']);
    expect(logged()).toContain(A);
    expect(logged()).not.toContain('old-token');
  });

  it('never uses the old value as a token again once tokens are kept per world, whatever it is by then', () => {
    // As an older version leaves it when it ran in between: whose the value is cannot be told
    const storage = storageWith({ authToken: 'later-guest', authTokens: { [A]: 'token-a' } });
    const tokens = new SessionTokens(storage);
    tokens.takeOver(B);
    tokens.takeOver(A);
    expect([tokens.get(A), tokens.get(B)]).toEqual(['token-a', null]);
    tokens.save(B, 'token-b');
    expect(storage.data()).toEqual({ authToken: 'later-guest', authTokens: { [A]: 'token-a', [B]: 'token-b' } });
  });

  it('writes nothing when the token is the one it has, or when there is none to take over', () => {
    const storage = storageWith({ authTokens: { [A]: 'token-a' } });
    new SessionTokens(storage).save(A, 'token-a');
    const empty = storageWith();
    new SessionTokens(empty).takeOver(A);
    expect([storage.files, empty.files]).toEqual([[], []]);
    expect(logged()).toBe('');
  });

  it.each([undefined, null, '', 7, {}])('does not store %j as a token: what is saved stays', (value) => {
    const tokens = new SessionTokens(storageWith({ authTokens: { [A]: 'token-a' } }));
    tokens.save(A, value);
    expect(tokens.get(A)).toBe('token-a');
  });

  it.each([7, { a: 1 }, ''])('does not take %j saved earlier as a token', (value) => {
    const tokens = new SessionTokens(storageWith({ authToken: value }));
    tokens.takeOver(A);
    expect(tokens.get(A)).toBeNull();
    expect(new SessionTokens(storageWith({ authTokens: { [A]: value } })).get(A)).toBeNull();
  });
});
