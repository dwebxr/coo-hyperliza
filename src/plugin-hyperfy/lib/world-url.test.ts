import { describe, expect, it } from 'vitest';
import { resolveWorldWsUrl } from './world-url';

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
