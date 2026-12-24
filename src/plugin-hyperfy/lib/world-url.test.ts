import { describe, expect, it } from 'vitest';
import { earlierSessionOrigin, resolveWorldWsUrl } from './world-url';

describe('resolveWorldWsUrl', () => {
  it.each([undefined, ''])('names no world when WS_URL is %j: the operator says which one to join', (raw) => {
    expect(() => resolveWorldWsUrl(raw)).toThrow('WS_URL is not set');
  });

  it('refuses a WS_URL that is set but only whitespace', () => {
    expect(() => resolveWorldWsUrl('   ')).toThrow('WS_URL is set but blank');
    expect(() => resolveWorldWsUrl('\t\n')).toThrow('WS_URL is set but blank');
  });

  it('returns a usable URL as written, without surrounding whitespace', () => {
    expect(resolveWorldWsUrl(' wss://play.example.com/ws ')).toBe('wss://play.example.com/ws');
    for (const url of ['ws://127.0.0.1:3000/ws', 'https://play.example.com/ws', 'http://localhost:3000/ws']) {
      expect(resolveWorldWsUrl(url)).toBe(url);
    }
  });

  it('refuses values that cannot be a world socket URL', () => {
    expect(() => resolveWorldWsUrl('play.example.com/ws')).toThrow(/not a valid URL/);
    expect(() => resolveWorldWsUrl('ftp://play.example.com/ws')).toThrow(/must start with ws:\/\/.*not ftp:\/\//);
    expect(() => resolveWorldWsUrl('localhost:3000/ws')).toThrow(/must start with/);
  });
});

describe('earlierSessionOrigin', () => {
  it.each([
    ['wss://World.Test:443/ws?x=1', 'https://world.test'],
    ['ws://localhost:3000/ws', 'http://localhost:3000'],
    ['ws://10.0.0.5/ws', 'http://10.0.0.5'],
    // Never sent there, nor saved from there: kept for the same host once it is reached encrypted
    ['ws://world.test/ws', 'https://world.test'],
    ['http://world.test:3000/ws', 'https://world.test:3000'],
    // The world an agent without WS_URL joined
    [undefined, 'https://chill.hyperfy.xyz'],
    ['', 'https://chill.hyperfy.xyz'],
    ['   ', null],
    ['ftp://world.test', null],
    ['world.test/ws', null],
  ])('for WS_URL %j is %s', (raw, origin) => {
    expect(earlierSessionOrigin(raw)).toBe(origin);
  });
});
