/** What the agent's saved session is to a connection (lib/world-protocol.ts), by the world's http(s) origin. */
export interface WorldSession {
  /** The token saved for the world at `origin`, or null. */
  get(origin: string): string | null;
  /** Saves the token the world at `origin` issued; anything but a non-empty string leaves what is saved. */
  save(origin: string, token: unknown): void;
  /** What the engine's own store holds: given back to the engine, which stores a token after every snapshot. */
  engineValue(): unknown;
}

/** The engine's key-value store (hyperfy/src/core/storage.js): localstorage.json */
export interface EngineStorage {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

/** The engine's own key: one token, whichever world issued it */
const ENGINE_KEY = 'authToken';
/** { [world origin]: token } */
const TOKENS_KEY = 'authTokens';

const asToken = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * The session tokens the agent keeps, one per world: a token is the agent's identity in the world
 * that issued it, and is given for that world's origin only.
 *
 * Earlier versions kept a single token under the engine's key, without the world it is of.
 * takeOver() files it under one world, once: as soon as tokens are kept per world that key is never
 * read as a token again, whatever it holds. Its value stays there, where an earlier version still
 * finds it.
 */
export class SessionTokens implements WorldSession {
  constructor(private readonly storage: EngineStorage) {}

  get(origin: string): string | null {
    const saved = this.storage.get(TOKENS_KEY);
    return saved && Object.hasOwn(saved, origin) ? asToken((saved as Record<string, unknown>)[origin]) : null;
  }

  /** Files the one token an earlier version saved, if there is one, as that of the world at `origin`. */
  takeOver(origin: string): void {
    const earlier = asToken(this.storage.get(ENGINE_KEY));
    if (!earlier || this.storage.get(TOKENS_KEY)) return;
    this.storage.set(TOKENS_KEY, { [origin]: earlier });
    console.info(`[Hyperfy] Session tokens are now kept per world: the saved one is taken as that of ${origin} and is sent to no other world.`);
  }

  save(origin: string, token: unknown): void {
    const issued = asToken(token);
    if (!issued || this.get(origin) === issued) return;
    const saved = this.storage.get(TOKENS_KEY);
    this.storage.set(TOKENS_KEY, { ...(saved && typeof saved === 'object' ? saved : {}), [origin]: issued });
  }

  engineValue(): unknown {
    return this.storage.get(ENGINE_KEY);
  }
}
