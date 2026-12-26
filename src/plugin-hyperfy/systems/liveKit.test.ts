import { getEventListeners } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const rooms: any[] = [];
// The native voice tracks made (LocalAudioTrack.createAudioTrack), and what was done to each, in order
const tracks: any[] = [];
const released: string[] = [];
vi.mock('@livekit/rtc-node', () => {
  class Room {
    connected = false;
    resolveConnect!: () => void;
    rejectConnect!: (error: Error) => void;
    disconnect = vi.fn(async () => {
      // like the SDK: a no-op while the join is still pending
      this.connected = false;
      released.push('room left');
    });
    on = vi.fn();
    removeAllListeners = vi.fn();
    get isConnected() {
      return this.connected;
    }
    /** As the SDK when a connection is lost for good: the state first, then the event, once */
    lose(reason: number) {
      this.connected = false;
      for (const [event, handler] of this.on.mock.calls) if (event === 'disconnected') handler(reason);
    }
    localParticipant = {
      publishTrack: vi.fn(async () => {}),
      unpublishTrack: vi.fn(async (sid: string) => void released.push(`unpublished ${sid}`)),
    };
    connectedTo: unknown[] = [];
    constructor() {
      rooms.push(this);
    }
    connect(...args: unknown[]) {
      this.connectedTo = args;
      return new Promise<void>((resolve, reject) => {
        this.resolveConnect = () => {
          this.connected = true;
          resolve();
        };
        this.rejectConnect = reject;
      });
    }
  }
  return {
    Room,
    // Keeps what it was made of, for the tests that look at what went out
    AudioFrame: class {
      constructor(readonly data: Int16Array, readonly sampleRate: number, readonly channels: number, readonly samplesPerChannel: number) {}
    },
    AudioSource: class {
      captureFrame = vi.fn(async () => {});
      close = vi.fn(async () => void released.push('source closed'));
    },
    LocalAudioTrack: {
      createAudioTrack: vi.fn((_name: string, source: any) => {
        const sid = `TR_${tracks.length + 1}`;
        // As the SDK's track: closing it closes its source
        const track = { sid, source, close: vi.fn(async () => (released.push(`closed ${sid}`), source.close())) };
        tracks.push(track);
        return track;
      }),
    },
    TrackPublishOptions: class {},
    TrackSource: { SOURCE_MICROPHONE: 1 },
    RoomEvent: { ParticipantConnected: 'participantConnected', Disconnected: 'disconnected', TrackPublished: 'trackPublished', TrackSubscribed: 'trackSubscribed' },
    TrackKind: { KIND_AUDIO: 1, KIND_VIDEO: 2 },
    // As the SDK's: numbers by name and names by number
    DisconnectReason: Object.fromEntries(
      ['UNKNOWN_REASON', 'CLIENT_INITIATED', 'DUPLICATE_IDENTITY', 'SERVER_SHUTDOWN', 'PARTICIPANT_REMOVED', 'ROOM_DELETED', 'STATE_MISMATCH', 'JOIN_FAILURE', 'MIGRATION', 'SIGNAL_CLOSE', 'ROOM_CLOSED', 'USER_UNAVAILABLE', 'USER_REJECTED', 'SIP_TRUNK_FAILURE', 'CONNECTION_TIMEOUT', 'MEDIA_FAILURE', 'AGENT_ERROR'].flatMap((name, number) => [[name, number], [number, name]])
    ),
    // The frames of a remote track: whatever the test's track yields
    AudioStream: class {
      constructor(readonly track: { frames(): AsyncIterator<unknown> }) {}
      [Symbol.asyncIterator]() {
        return this.track.frames();
      }
    },
  };
});

import { AgentLiveKit as RealAgentLiveKit } from './liveKit';
import { NetPolicy, SafeFetchError, installWorldNet } from '../lib/net-policy';
import { PUBLIC_ADDRESS } from '../test-support/net';
import { trackWorldVoice } from '../lib/world-voice';
import { cooWorldSnapshot } from '../test-support/world-packets';

/** The real one, remembered: what it still plans to join must not run into the next test */
const agents: RealAgentLiveKit[] = [];
class AgentLiveKit extends RealAgentLiveKit {
  constructor(world: any) {
    super(world);
    agents.push(this);
  }
}
afterEach(() => {
  for (const agent of agents.splice(0)) (agent as any).forgetVoice();
});

const opts = { wsUrl: 'wss://lk.test', token: 't' };
/** A world whose own host is lk.test (WS_URL wss://lk.test/ws) */
const worldOnLk = () => {
  const world = {};
  installWorldNet(world, new NetPolicy({ worldOrigin: 'https://lk.test' }));
  return world;
};

describe('AgentLiveKit room lifecycle', () => {
  it('leaves a room whose join completes after teardown', async () => {
    rooms.length = 0;
    const livekit = new AgentLiveKit(worldOnLk());
    const joining = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));

    await livekit.disconnectRoom();
    rooms[0].resolveConnect();
    await joining;

    expect(rooms[0].disconnect).toHaveBeenCalledTimes(2);
    expect(rooms[0].connected).toBe(false);
    expect(rooms[0].on).not.toHaveBeenCalled();
  });

  it('a second deserialize replaces the first room: the first is left with no event wired, the second has each room event wired once', async () => {
    rooms.length = 0;
    const livekit = new AgentLiveKit(worldOnLk());
    const first = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const second = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(2));

    rooms[0].resolveConnect();
    rooms[1].resolveConnect();
    await Promise.all([first, second]);

    expect(rooms[0].connected).toBe(false);
    expect(rooms[0].disconnect).toHaveBeenCalled();
    expect(rooms[0].on).not.toHaveBeenCalled();
    expect(rooms[1].connected).toBe(true);
    expect(rooms[1].disconnect).not.toHaveBeenCalled();
    expect(rooms[1].on.mock.calls.map(([event]: [string]) => event).sort()).toEqual(['disconnected', 'participantConnected', 'trackPublished', 'trackSubscribed']);
  });
});

describe('AgentLiveKit joins that come to nothing', () => {
  afterEach(() => vi.restoreAllMocks());

  // The engine's ClientNetwork calls deserialize without awaiting it
  it('never rejects: without options nothing is joined, and a join that fails leaves no room and no event wired', async () => {
    rooms.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const livekit = new AgentLiveKit(worldOnLk());
    await expect(livekit.deserialize(undefined as never)).resolves.toBeUndefined();
    expect(rooms).toHaveLength(0);

    const joining = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    rooms[0].rejectConnect(new Error('could not establish signal connection'));
    await expect(joining).resolves.toBeUndefined();
    expect(error.mock.calls.map((call) => call.join(' '))).toEqual(['[LiveKit] Failed to connect to room: could not establish signal connection']);
    expect(rooms[0].on).not.toHaveBeenCalled();
    // The room that could not be joined is not kept: there is nothing to play into
    await expect(livekit.publishAudioStream(Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0]))).resolves.toEqual({ played: 'none', reason: 'not connected to a voice room' });
  });

  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjb28iLCJleHAiOjk5OTk5OTk5OTl9.dGhlLXNpZ25hdHVyZS1vZi10aGUtdG9rZW4';
  const [HEADER, CLAIMS, SIGNATURE] = JWT.split('.');
  it.each<[string, unknown, string]>([
    ['an ordinary reason', new Error('engine: signal failure: client error: 401 Unauthorized'), 'engine: signal failure: client error: 401 Unauthorized'],
    ['the token', new Error(`401 Unauthorized - invalid token: ${JWT}, error: expired`), '401 Unauthorized - invalid token: <long word> error: expired'],
    ['the token encoded', new Error(`refused ${JWT.replaceAll('.', '%2E')}`), 'refused <long word>'],
    ['the token over more lines', new Error(`refused\n${HEADER}.${CLAIMS}.\n${SIGNATURE}\n`), 'refused <long word> <long word>'],
    ['the token with characters in it that are not seen', new Error(`refused ${JWT.replace(/.{10}/g, '$&\u200b')}`), 'refused <long word>'],
    ['words of 24 and of 25 characters', new Error(`${'a'.repeat(24)} ${'b'.repeat(25)}`), `${'a'.repeat(24)} <long word>`],
    ['a very long text', new Error('no '.repeat(5000)), 'no '.repeat(100).trim()],
    ['something that has no text', Object.create(null), 'an error without a text'],
  ])('logs in one line why a join failed, with no word long enough to be a token: %s', async (_what, thrown, logged) => {
    rooms.length = 0;
    const lines = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const livekit = new AgentLiveKit(worldOnLk());
    const roomWhenLogged: unknown[] = [];
    lines[2].mockImplementation(() => void roomWhenLogged.push((livekit as any).room));
    const joining = livekit.deserialize({ ...opts, token: JWT });
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    rooms[0].rejectConnect(thrown as Error);
    await expect(joining).resolves.toBeUndefined();
    expect(lines[2].mock.calls).toEqual([['[LiveKit] Failed to connect to room:', logged]]);
    expect(roomWhenLogged).toEqual([null]);
    // The same for what is thrown before the connection
    const world = {};
    installWorldNet(world, { voiceUrlProblem: async () => { throw thrown; } } as never);
    await expect(new AgentLiveKit(world).deserialize({ ...opts, token: JWT })).resolves.toBeUndefined();
    expect(lines[2].mock.calls.slice(1)).toEqual([['[LiveKit] Voice chat off: joining the voice room failed:', logged]]);
    expect(lines[1]).not.toHaveBeenCalled();
    for (const part of [HEADER, CLAIMS, SIGNATURE]) expect(JSON.stringify(lines.map((line) => line.mock.calls))).not.toContain(part);
  });

  it('never rejects when something before the connection throws (the voice server check, the native room): it says so once', async () => {
    rooms.length = 0;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const world = {};
    installWorldNet(world, { voiceUrlProblem: async () => { throw new Error('lookup failed'); } } as never);
    await expect(new AgentLiveKit(world).deserialize(opts)).resolves.toBeUndefined();
    expect(error.mock.calls.map((call) => call.join(' '))).toEqual(['[LiveKit] Voice chat off: joining the voice room failed: lookup failed']);
    expect(rooms).toHaveLength(0);
  });
});

describe('AgentLiveKit joining the voice room again', () => {
  const START = 1_800_000_000_000;
  const jwt = (secondsFromStart: number, name = 'coo') => ['{"alg":"HS256"}', JSON.stringify({ sub: name, exp: START / 1000 + secondsFromStart }), 'the-signature-of-the-token'].map((part) => Buffer.from(part).toString('base64url')).join('.');
  const DAY = 86_400;
  /** The waits without their jitter, in seconds: the first seven, and every one after them */
  const WAITS = [5, 10, 20, 40, 80, 160, 300];
  const lines = (level: 'log' | 'warn' | 'error', about: RegExp) => vi.mocked(console[level]).mock.calls.map((call) => call.join(' ')).filter((line) => about.test(line));
  const givenUp = () => lines('warn', /not joined again/);
  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);

  beforeEach(() => {
    rooms.length = 0;
    vi.useFakeTimers({ now: START });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** The last room made is joined (or not) */
  async function answer(how: 'joined' | Error = 'joined') {
    const room = rooms.at(-1);
    if (how === 'joined') room.resolveConnect();
    else room.rejectConnect(how);
    await seconds(0);
    return room;
  }
  async function start({ token = jwt(DAY), world = worldOnLk() as object, how = 'joined' as 'joined' | Error } = {}) {
    const livekit = new AgentLiveKit(world);
    void livekit.deserialize({ ...opts, token });
    await seconds(0);
    expect(rooms).toHaveLength(1);
    await answer(how);
    return livekit;
  }
  /** Nothing happens for just under `wait` seconds, then a room is made */
  async function joinsAfter(wait: number) {
    const before = rooms.length;
    await seconds(wait - 0.001);
    expect(rooms).toHaveLength(before);
    await seconds(0.001);
    expect(rooms).toHaveLength(before + 1);
  }
  /** No room is made any more, and nothing is left waiting */
  async function joinsNoMore() {
    const before = rooms.length;
    expect(vi.getTimerCount()).toBe(0);
    await seconds(3600);
    expect(rooms).toHaveLength(before);
  }

  it('joins the same room with the same token about 5 seconds after it was lost, hears and speaks there; a second loss is the same', async () => {
    const livekit = await start();
    const heard: string[] = [];
    (livekit as any).on('audio', ({ participant }: any) => heard.push(participant));
    vi.spyOn(livekit as any, 'convertToPcm').mockResolvedValue(new Int16Array(4800));
    for (let loss = 1; loss <= 2; loss++) {
      rooms.at(-1).lose(3);
      await seconds(0);
      await expect(livekit.publishAudioStream(Buffer.from('audio'))).resolves.toMatchObject({ played: 'none' });
      await joinsAfter(WAITS[loss - 1]);
      const room = await answer();
      expect(room.connectedTo.slice(0, 2)).toEqual(['wss://lk.test', jwt(DAY)]);
      await expect(livekit.publishAudioStream(Buffer.from('audio'))).resolves.toEqual({ played: 'all' });
      const subscribed = room.on.mock.calls.find(([event]: [string]) => event === 'trackSubscribed')[1];
      await subscribed({ kind: 1, sid: 'TR', async *frames() { yield { data: new Int16Array(4) }; } }, {}, { identity: `p${loss}` });
    }
    expect(heard).toEqual(['p1', 'p2']);
    expect(lines('log', /Joining the voice room again/)).toEqual(['[LiveKit] Joining the voice room again in 5 s (try 1 of 20)', '[LiveKit] Joining the voice room again in 10 s (try 2 of 20)']);
  });

  it('tries a first join that failed again, at longer waits up to 5 minutes, 20 times in all; says once that it gave up', async () => {
    const failed = new Error('no signal connection');
    await start({ how: failed });
    for (let n = 0; n < 20; n++) {
      expect(givenUp()).toEqual([]);
      await joinsAfter(WAITS[Math.min(n, 6)]);
      await answer(failed);
    }
    await joinsNoMore();
    expect(givenUp()).toEqual(['[LiveKit] The voice room is not joined again (20 tries were made): the voice is back with the next connection to the world']);
  });

  it('starts over with the waits after a room that held for a minute, not after one that held less; the 20 tries are not given back', async () => {
    await start();
    await seconds(59.9);
    rooms[0].lose(9);
    await joinsAfter(5);
    await answer();
    await seconds(59.9);
    rooms[1].lose(9);
    await joinsAfter(10);
    for (let n = 3; n <= 20; n++) {
      await answer();
      await seconds(60);
      rooms.at(-1).lose(9);
      await joinsAfter(5);
    }
    await answer();
    await seconds(60);
    rooms.at(-1).lose(9);
    await joinsNoMore();
    expect(givenUp()).toHaveLength(1);
  });

  it('tries again also when the room is lost before its events were followed, on a first and a later join', async () => {
    const livekit = new AgentLiveKit(worldOnLk());
    void livekit.deserialize({ ...opts, token: jwt(DAY) });
    await seconds(0);
    for (const wait of [5, 10, 20]) {
      rooms.at(-1).resolveConnect();
      rooms.at(-1).lose(3);
      await seconds(0);
      await joinsAfter(wait);
    }
    await answer();
    expect((livekit as any).room).toBe(rooms.at(-1));
  });

  it.each([...Array(17).keys(), 99, undefined])('after a loss for reason %s', async (reason) => {
    await start();
    rooms[0].lose(reason as number);
    await seconds(0);
    if (reason === 4 || reason === 5) {
      await joinsNoMore();
      expect(givenUp()).toEqual([expect.stringContaining(reason === 4 ? 'the agent was removed from it' : 'it was deleted')]);
    } else {
      // Taken over by a connection of the same name: only after the longest wait
      await joinsAfter(reason === 2 ? 300 : 5);
      expect(givenUp()).toEqual([]);
    }
  });

  describe('the token', () => {
    it('is the newest one the voice server handed out', async () => {
      await start({ token: jwt(60) });
      await seconds(3600);
      rooms[0].token = jwt(3600 + 600, 'fresh');
      rooms[0].lose(3);
      await joinsAfter(5);
      expect(rooms[1].connectedTo[1]).toBe(jwt(3600 + 600, 'fresh'));
    });

    it('is not used once it has run out, give or take a minute for the clocks: says so and gives up', async () => {
      const failed = new Error('x');
      // Tries at 5, 15 and 35 s; the one at 75 s would be too late
      await start({ token: jwt(14), how: failed });
      for (const wait of [5, 10, 20]) {
        await joinsAfter(wait);
        await answer(failed);
      }
      await joinsNoMore();
      expect(givenUp()).toEqual([expect.stringContaining('the token for it runs out')]);
    });

    it.each(['', 'opaque-token-that-says-nothing'])('that does not say when it runs out (%j) is used', async (token) => {
      await start({ token });
      rooms[0].token = undefined;
      rooms[0].lose(3);
      await joinsAfter(5);
      expect(rooms[1].connectedTo[1]).toBe(token);
    });

    it('is in no line of the log, whatever the voice server answers', async () => {
      const token = jwt(DAY);
      const echo = new Error(`401 Unauthorized - invalid token: ${token}`);
      await start({ token, how: echo });
      await joinsAfter(5);
      await answer(echo);
      const all = JSON.stringify((['log', 'warn', 'error'] as const).map((level) => vi.mocked(console[level]).mock.calls));
      expect(all).toContain('invalid token: <long word>');
      for (const part of token.split('.')) expect(all).not.toContain(part);
    });
  });

  describe('the voice server the world names', () => {
    const worldThat = (check: () => Promise<string | null>) => {
      const world = {};
      installWorldNet(world, { voiceUrlProblem: check } as never);
      return world;
    };

    it('is judged each time, and a refusal ends the tries', async () => {
      const answers = [null, null, 'lk.test resolves to 10.0.0.9, which is a private address'];
      await start({ world: worldThat(async () => answers.shift()!), how: new Error('x') });
      await joinsAfter(5);
      await answer(new Error('x'));
      await seconds(10);
      expect(rooms).toHaveLength(2);
      expect(lines('warn', /is refused/)).toHaveLength(1);
      await joinsNoMore();
    });

    it.each([
      ['passes', () => null],
      ['fails', () => { throw new SafeFetchError('network', 'could not resolve lk.test (EAI_AGAIN)'); }],
    ])('no room is made for a join that ended while it was looked up, when that %s: after a teardown, and after a newer snapshot', async (_what, result) => {
      const lookUps: Array<() => void> = [];
      const livekit = new AgentLiveKit(worldThat(() => new Promise((resolve) => lookUps.push(() => resolve(null))).then(result)));
      void livekit.deserialize({ ...opts, token: jwt(DAY) });
      await seconds(0);
      await livekit.disconnectRoom();
      lookUps[0]();
      await seconds(0);
      await joinsNoMore();
      expect(rooms).toHaveLength(0);

      void livekit.deserialize({ ...opts, token: jwt(DAY, 'old') });
      await seconds(0);
      void livekit.deserialize({ ...opts, token: jwt(DAY, 'new') });
      await seconds(0);
      lookUps[1]();
      await seconds(0);
      expect(rooms).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(console.error).not.toHaveBeenCalled();
    });

    it('is not tried again, and that is said, when it is no string', async () => {
      const livekit = new AgentLiveKit(worldOnLk());
      await livekit.deserialize({ wsUrl: { toString: 'lk.test' } as never, token: jwt(DAY) });
      expect([...lines('warn', /Voice chat off/), ...lines('error', /Voice chat off/)]).toHaveLength(1);
      await joinsNoMore();
    });

    it('is not even looked up for a join that was ended while the room before it was being left', async () => {
      const check = vi.fn(async () => null);
      const livekit = await start({ world: worldThat(check) });
      vi.spyOn(livekit as any, 'convertToPcm').mockResolvedValue(new Int16Array(4800));
      await livekit.publishAudioStream(Buffer.from('audio'));
      let left!: () => void;
      rooms[0].localParticipant.unpublishTrack.mockImplementation(() => new Promise<void>((resolve) => (left = resolve)));
      const joining = livekit.deserialize({ ...opts, token: jwt(DAY) });
      await seconds(0);
      await livekit.disconnectRoom();
      left();
      await joining;
      expect(check).toHaveBeenCalledTimes(1);
      expect(rooms).toHaveLength(1);
    });

    it('is tried again when its name could not be resolved', async () => {
      let down = true;
      const livekit = new AgentLiveKit(worldThat(async () => {
        if (down) throw new SafeFetchError('network', 'could not resolve lk.test (EAI_AGAIN)');
        return null;
      }));
      await livekit.deserialize({ ...opts, token: jwt(DAY) });
      expect(rooms).toHaveLength(0);
      expect(lines('error', /look up/)).toEqual(['[LiveKit] Failed to look up the voice server wss://lk.test/: could not resolve lk.test (EAI_AGAIN)']);
      down = false;
      await joinsAfter(5);
    });

    it('is not tried again after a fault of our own', async () => {
      await new AgentLiveKit(worldThat(async () => { throw new Error('a bug'); })).deserialize({ ...opts, token: jwt(DAY) });
      expect(lines('error', /Voice chat off/)).toEqual(['[LiveKit] Voice chat off: joining the voice room failed: a bug']);
      await joinsNoMore();
    });

    it('is left after a fault of our own once the room was joined', async () => {
      const livekit = new AgentLiveKit(worldOnLk());
      void livekit.deserialize({ ...opts, token: jwt(DAY) });
      await seconds(0);
      rooms[0].on.mockImplementation(() => { throw new Error('a bug'); });
      await answer();
      expect(lines('error', /Voice chat off/)).toHaveLength(1);
      expect([rooms[0].connected, (livekit as any).room]).toEqual([false, null]);
      await joinsNoMore();
    });
  });

  describe('ends', () => {
    const ends: Array<[string, (livekit: AgentLiveKit) => unknown]> = [
      ['the agent leaves the world', (livekit) => livekit.disconnectRoom()],
      ['the world is destroyed', (livekit) => livekit.destroy()],
      ['the world names no voice room any more', (livekit) => livekit.deserialize(undefined as never)],
    ];

    it.each(ends)('during the wait when %s', async (_what, end) => {
      const livekit = await start();
      rooms[0].lose(3);
      await end(livekit);
      await joinsNoMore();
    });

    it.each(ends)('during a try when %s, whether the join then succeeds or fails: nothing is kept, and no failure is said', async (_what, end) => {
      for (const how of ['joined', new Error('x')] as const) {
        rooms.length = 0;
        const livekit = await start();
        rooms[0].lose(3);
        await joinsAfter(5);
        await end(livekit);
        vi.mocked(console.error).mockClear();
        await answer(how);
        expect(rooms[1].connected).toBe(false);
        expect((livekit as any).room).toBeNull();
        expect(console.error).not.toHaveBeenCalled();
        expect(givenUp()).toEqual([]);
        await joinsNoMore();
      }
    });

    it('while the room is joined when the world names no voice room any more: the room is left', async () => {
      const livekit = await start();
      await livekit.deserialize(undefined as never);
      expect(rooms[0].connected).toBe(false);
      await joinsNoMore();
    });

    it('for the old room when a new one was joined before the next try was due: the new one stays', async () => {
      const livekit = await start();
      rooms[0].lose(3);
      await seconds(1);
      void livekit.deserialize({ ...opts, token: jwt(DAY, 'new') });
      await seconds(0);
      const current = await answer();
      await joinsNoMore();
      expect(current.connected).toBe(true);
    });

    it('for the old room when the world names a new one, during the wait and during a try; the new one has its own 20 tries', async () => {
      const livekit = await start();
      rooms[0].lose(3);
      await seconds(0);
      for (const n of [1, 2]) {
        void livekit.deserialize({ wsUrl: 'wss://lk.test/new', token: jwt(DAY, `new${n}`) });
        await seconds(0);
        expect(rooms.at(-1).connectedTo.slice(0, 2)).toEqual(['wss://lk.test/new', jwt(DAY, `new${n}`)]);
        if (n === 2) break;
        await answer(new Error('x'));
        await joinsAfter(5);
      }
      const [old, current] = rooms.slice(-2);
      old.resolveConnect();
      current.resolveConnect();
      await seconds(0);
      expect([old.connected, current.connected]).toEqual([false, true]);
      current.lose(3);
      await joinsAfter(5);
      expect(lines('log', /try 1 of 20/)).toHaveLength(3);
    });
  });

  it('leaves nothing of its own on a room that is lost while it is being left', async () => {
    const livekit = await start();
    vi.spyOn(livekit as any, 'convertToPcm').mockResolvedValue(new Int16Array(4800));
    await livekit.publishAudioStream(Buffer.from('audio'));
    rooms[0].localParticipant.unpublishTrack.mockImplementation(async () => rooms[0].lose(3));
    await livekit.disconnectRoom();
    expect(rooms[0].removeAllListeners).toHaveBeenCalled();
    await joinsNoMore();
  });
});

describe('AgentLiveKit and the voice server the world names', () => {
  const quiet = () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    return vi.spyOn(console, 'warn').mockImplementation(() => {});
  };
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['a private address', 'wss://10.0.0.7', '10.0.0.7 is a private address'],
    ['loopback while the world is elsewhere', 'ws://127.0.0.1:7880', "ws:// is only allowed on the world's own host"],
    ['the metadata address', 'wss://169.254.169.254', 'cloud metadata'],
    ['a host that resolves to a private address', 'wss://lk.internal', 'lk.internal resolves to 10.0.0.9, which is a private address'],
    ['another port elsewhere', 'wss://lk.example:7880', 'port 7880 is not allowed'],
    ['credentials', 'wss://user:pw@lk.test', 'user name or password'],
    ['another scheme', 'https://lk.example', 'https:// is not a voice server URL'],
  ])('hands the native client nothing for %s, and says why in one line without the token', async (_name, wsUrl, why) => {
    rooms.length = 0;
    const warn = quiet();
    const world = {};
    installWorldNet(world, new NetPolicy({ worldOrigin: 'https://world.example', resolve: async (host) => [{ address: host === 'lk.internal' ? '10.0.0.9' : PUBLIC_ADDRESS, family: 4 }] }));
    const joining = new AgentLiveKit(world).deserialize({ wsUrl, token: 'secret-livekit-token' });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    // No room is made after the refusal (a join would wait on it: checked before the join is awaited)
    expect(rooms).toHaveLength(0);
    await joining;
    expect(rooms).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(' ')).toContain('Voice chat off');
    expect(warn.mock.calls[0].join(' ')).toContain(why);
    expect(warn.mock.calls[0].join(' ')).not.toContain('secret-livekit-token');
  });

  it("connects to the world's own host (by ws: on another port) and to wss: on a public host", async () => {
    quiet();
    for (const [origin, wsUrl] of [['http://127.0.0.1:3000', 'ws://localhost:7880'], ['https://world.example', 'wss://lk.example']]) {
      rooms.length = 0;
      const world = {};
      installWorldNet(world, new NetPolicy({ worldOrigin: origin, resolve: async () => [{ address: PUBLIC_ADDRESS, family: 4 }] }));
      const joining = new AgentLiveKit(world).deserialize({ wsUrl, token: 't' });
      await vi.waitFor(() => expect(rooms).toHaveLength(1));
      rooms[0].resolveConnect();
      await joining;
      expect(rooms[0].connectedTo.slice(0, 2)).toEqual([wsUrl, 't']);
    }
  });
});

/*
 * Playback takes encoded audio (MP3 or WAV by its first bytes) and has ffmpeg decode it. Here a
 * stand-in `ffmpeg` at the front of PATH gives back what follows the four header bytes, as PCM.
 */
describe('AgentLiveKit playback outcome', () => {
  const FRAME_BYTES = 4800 * 2;
  /** Encoded audio that decodes to `frames` frames of 100 ms */
  const mp3 = (frames = 1) => Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(FRAME_BYTES * frames)]);
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'coo-ffmpeg-'));
    // ...and writes down the input format it was told (`-f <format>`)
    writeFileSync(path.join(dir, 'ffmpeg'), `#!/bin/sh\necho "$2" >> '${path.join(dir, 'formats')}'\ntail -c +5\n`);
    chmodSync(path.join(dir, 'ffmpeg'), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function joined() {
    rooms.length = 0;
    tracks.length = 0;
    released.length = 0;
    vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const livekit = new AgentLiveKit(worldOnLk());
    const joining = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    rooms[0].resolveConnect();
    await joining;
    return livekit;
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is in the room from the join until it is left or lost, also when the room has not said so yet', async () => {
    rooms.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const livekit = new AgentLiveKit(worldOnLk());
    expect(livekit.inRoom).toBe(false);
    const joining = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    expect(livekit.inRoom).toBe(false);
    rooms[0].resolveConnect();
    await joining;
    expect(livekit.inRoom).toBe(true);
    rooms[0].connected = false;
    expect(livekit.inRoom).toBe(false);
    rooms[0].connected = true;
    await livekit.disconnectRoom();
    expect(livekit.inRoom).toBe(false);
  });

  it('reports nothing played when no room is connected', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(new AgentLiveKit({}).publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'not connected to a voice room' });
  });

  it('reports played once audio went out to the room: one track published, the lead-in silence and the decoded frame captured', async () => {
    const livekit = await joined();
    const audio = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(FRAME_BYTES, 3)]);
    await expect(livekit.publishAudioStream(audio)).resolves.toEqual({ played: 'all' });
    expect(tracks).toHaveLength(1);
    expect(rooms[0].localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    expect(rooms[0].localParticipant.publishTrack.mock.calls[0][0]).toBe(tracks[0]);
    const frames = tracks[0].source.captureFrame.mock.calls.map(([frame]: [{ data: Int16Array; sampleRate: number; channels: number }]) => frame);
    expect(frames.map((frame: { sampleRate: number; channels: number }) => [frame.sampleRate, frame.channels])).toEqual([[48000, 1], [48000, 1]]);
    // 100 ms of silence, then the 100 ms the stand-in ffmpeg decoded (every byte 3)
    expect(Array.from(new Set(frames[0].data))).toEqual([0]);
    expect(frames[1].data).toHaveLength(4800);
    expect(Array.from(new Set(frames[1].data))).toEqual([0x0303]);
  });

  it.each([
    ['raw 16-bit PCM', Buffer.alloc(FRAME_BYTES, 1)],
    ['bytes of no audio format', Buffer.from('<html><body>503 Service Unavailable</body></html>')],
    ['an Ogg file', Buffer.concat([Buffer.from('OggS'), Buffer.alloc(FRAME_BYTES)])],
    ['nothing', Buffer.alloc(0)],
  ])('does not play %s as if it were PCM: nothing goes out, and no track is published for it', async (_what, audio) => {
    const livekit = await joined();
    await expect(livekit.publishAudioStream(audio)).resolves.toEqual({ played: 'none', reason: 'the audio is in no format the agent plays (MP3 or WAV)' });
    expect(rooms[0].localParticipant.publishTrack).not.toHaveBeenCalled();
    expect(tracks).toEqual([]);
    // ...and a track there already takes no frame of it
    await livekit.publishAudioStream(mp3());
    const capture = (livekit as any).audioSource.captureFrame;
    const before = capture.mock.calls.length;
    await expect(livekit.publishAudioStream(audio)).resolves.toMatchObject({ played: 'none' });
    expect(capture.mock.calls.length).toBe(before);
  });

  it('takes MP3 (frame sync or ID3 tag) and WAV by their first bytes, and tells ffmpeg which it is', async () => {
    const livekit = await joined();
    writeFileSync(path.join(dir, 'formats'), '');
    for (const header of [[0xff, 0xfb, 0x90, 0x00], [0x49, 0x44, 0x33, 0x04], [0x52, 0x49, 0x46, 0x46]]) {
      await expect(livekit.publishAudioStream(Buffer.concat([Buffer.from(header), Buffer.alloc(FRAME_BYTES)]))).resolves.toEqual({ played: 'all' });
    }
    expect(readFileSync(path.join(dir, 'formats'), 'utf8').trim().split('\n')).toEqual(['mp3', 'mp3', 'wav']);
  });

  it('reports nothing played when stopped before the first frame, or when the room went away while the track was published', async () => {
    const livekit = await joined();
    const stopped = new AbortController();
    stopped.abort();
    await expect(livekit.publishAudioStream(mp3(), { signal: stopped.signal })).resolves.toEqual({ played: 'none', reason: 'stopped' });
    rooms[0].localParticipant.publishTrack.mockImplementation(async () => {
      await livekit.disconnectRoom();
    });
    await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'the voice room went away' });
    // The track made for the room that went away is closed, with its source: nobody else holds it
    expect(tracks).toHaveLength(1);
    expect(tracks[0].close).toHaveBeenCalledTimes(1);
    expect(tracks[0].source.close).toHaveBeenCalledTimes(1);
  });

  it('reports nothing played when it was stopped before the first frame went out (during the lead-in silence)', async () => {
    const livekit = await joined();
    await livekit.publishAudioStream(mp3());
    const stop = new AbortController();
    (livekit as any).audioSource.captureFrame.mockImplementationOnce(async () => stop.abort());
    await expect(livekit.publishAudioStream(mp3(), { signal: stop.signal })).resolves.toEqual({ played: 'none', reason: 'stopped' });
  });

  it('plays nothing when asked so right before the first frame: after decoding and publishing the track', async () => {
    const livekit = await joined();
    let admitted = true;
    let decoded!: () => void;
    const decode = (livekit as any).convertToPcm.bind(livekit);
    vi.spyOn(livekit as any, 'convertToPcm').mockImplementationOnce(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => (decoded = resolve));
      return decode(...args);
    });
    const playing = livekit.publishAudioStream(mp3(2), { admit: () => admitted });
    await vi.waitFor(() => expect(decoded).toBeDefined());
    admitted = false;
    decoded();
    await expect(playing).resolves.toEqual({ played: 'none', reason: 'no longer admitted' });
    // The lead-in silence went out, no frame of the audio did
    expect((livekit as any).audioSource.captureFrame).toHaveBeenCalledTimes(1);
  });

  describe('once a playback has to stop', () => {
    afterEach(() => vi.useRealTimers());

    /** Plays `frames` frames on a clock the test moves (nothing real is waited for: the audio is decoded at once) */
    async function playing(frames: number) {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      const capture = (livekit as any).audioSource.captureFrame;
      capture.mockClear();
      vi.spyOn(livekit as any, 'convertToPcm').mockResolvedValue(new Int16Array(4800 * frames));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const stop = new AbortController();
      const state = { admitted: true, ended: false };
      const progress = { frames: 0 };
      const outcome = livekit.publishAudioStream(mp3(), { signal: stop.signal, admit: () => state.admitted, progress }).finally(() => (state.ended = true));
      return { livekit, capture, stop, state, progress, outcome };
    }
    type Playing = Awaited<ReturnType<typeof playing>>;
    const ways: [string, (p: Playing) => void, string][] = [
      ['its signal fires', (p) => p.stop.abort(), 'stopped'],
      ['the voice room is lost', () => rooms[0].lose(3), 'the voice room went away'],
      ['it is no longer admitted', (p) => void (p.state.admitted = false), 'no longer admitted'],
    ];

    it.each(ways)('plays no further frame when %s while the time of the next one is waited for', async (_what, end, reason) => {
      const p = await playing(5);
      await vi.advanceTimersByTimeAsync(150);
      expect(p.progress.frames).toBe(2);
      end(p);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(p.outcome).resolves.toEqual({ played: 'partial', reason });
      // The lead-in silence and the two frames
      expect([p.progress.frames, p.capture.mock.calls.length]).toEqual([2, 3]);
    });

    it.each(ways.slice(0, 2))('ends at once, without waiting for the time of the next frame, when %s while a frame is taken', async (_what, end, reason) => {
      const p = await playing(5);
      p.capture.mockImplementation(async () => {
        if (p.progress.frames === 1) end(p);
      });
      await vi.advanceTimersByTimeAsync(100);
      // The second frame counts, unless the room went away with it
      expect([p.progress.frames, p.state.ended]).toEqual([reason === 'stopped' ? 2 : 1, true]);
      await expect(p.outcome).resolves.toEqual({ played: 'partial', reason });
    });
  });

  /** A voice turn delivering `content` over the real VoiceManager and this AgentLiveKit; posts and memories recorded */
  async function deliverOver(livekit: AgentLiveKit, content: any) {
    const { sessionFor } = await import('../test-support/session');
    const { deliverReply } = await import('../session/deliver-reply');
    const { currentTurn } = await import('../lib/turn-context');
    const world = { livekit, entities: { player: { setSpeaking: vi.fn() } } };
    const session = sessionFor(world);
    const posted: string[] = [];
    const stored: string[] = [];
    const delivery = await session.runTurn({ origin: 'voice', requesterId: 'p1' }, () =>
      deliverReply(
        {
          turn: currentTurn()!,
          session: { ended: false, emotes: { playEmote: () => {} }, messages: { sendMessage: async (text: string) => (posted.push(text), true) }, voice: session.voice },
          runtime: { agentId: '00000000-0000-0000-0000-0000000000aa' as any, createMemory: async (memory: any) => (stored.push(memory.content.text), 'id' as any) },
          roomId: '00000000-0000-0000-0000-0000000000bb' as any,
        },
        content
      )
    );
    return { delivery, posted, stored };
  }

  describe('a voice room that is lost', () => {
    const lines = (level: 'log' | 'warn') => vi.mocked(console[level]).mock.calls.map((call) => call.join(' '));

    it('is let go: the voice track is closed with its source (not unpublished from a room that is gone), and it is said once with the reason', async () => {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      rooms[0].lose(3);
      await vi.waitFor(() => expect(released).toContain('source closed'));
      expect(released.filter((step) => step !== 'room left')).toEqual(['closed TR_1', 'source closed']);
      expect(rooms[0].removeAllListeners).toHaveBeenCalledTimes(1);
      expect(lines('warn').filter((line) => line.includes('voice room'))).toEqual(['[LiveKit] The connection to the voice room was lost (SERVER_SHUTDOWN): replies go out as text']);
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'not connected to a voice room' });
    });

    it('is noticed also when it was lost before its events were followed', async () => {
      rooms.length = 0;
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const livekit = new AgentLiveKit(worldOnLk());
      const joining = livekit.deserialize(opts);
      await vi.waitFor(() => expect(rooms).toHaveLength(1));
      rooms[0].resolveConnect();
      rooms[0].lose(3);
      await joining;
      expect(lines('warn').filter((line) => line.includes('voice room'))).toEqual(['[LiveKit] The connection to the voice room was lost (no reason given): replies go out as text']);
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'not connected to a voice room' });
    });

    it('leaves the room that came after it alone, which plays; leaving a room oneself says nothing of a loss', async () => {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      const again = livekit.deserialize(opts);
      await vi.waitFor(() => expect(rooms).toHaveLength(2));
      rooms[1].resolveConnect();
      await again;
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'all' });
      // Late, from the first room
      rooms[0].lose(3);
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'all' });
      // The SDK says it for a disconnect() of one's own as well
      rooms[1].disconnect.mockImplementation(async () => rooms[1].lose(1));
      await livekit.disconnectRoom();
      expect(rooms[1].disconnect).toHaveBeenCalledTimes(1);
      expect(lines('warn')).toEqual([]);
    });

    it('can be followed by another join, which plays', async () => {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      rooms[0].lose(3);
      const again = livekit.deserialize(opts);
      await vi.waitFor(() => expect(rooms).toHaveLength(2));
      rooms[1].resolveConnect();
      await again;
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'all' });
      expect(rooms[1].localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    });

    it('closes the voice track that was being published when it was lost', async () => {
      const livekit = await joined();
      rooms[0].localParticipant.publishTrack.mockImplementation(async () => {
        rooms[0].lose(3);
        throw new Error('aborted');
      });
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', error: 'aborted' });
      expect(released.filter((step) => step !== 'room left')).toEqual(['closed TR_1', 'source closed']);
    });

    /** Plays two frames of audio; `at` is the capture (1: the lead-in silence) that is held until the test answers it */
    async function held(at: number) {
      const livekit = await joined();
      let answer!: () => void;
      const holding = new Promise<void>((resolve) => {
        rooms[0].localParticipant.publishTrack.mockImplementation(async (track: any) => {
          track.source.captureFrame.mockImplementation(() => {
            if (track.source.captureFrame.mock.calls.length !== at) return Promise.resolve();
            resolve();
            return new Promise<void>((done) => (answer = done));
          });
        });
      });
      const progress = { frames: 0 };
      const outcome = livekit.publishAudioStream(mp3(2), { progress });
      await holding;
      // The capture is being waited for by now
      await new Promise((resolve) => setImmediate(resolve));
      return { livekit, progress, outcome, answer };
    }

    it.each([
      ['is lost', async () => rooms[0].lose(3)],
      ['is left', async (livekit: AgentLiveKit) => livekit.disconnectRoom()],
      [
        'is replaced',
        async (livekit: AgentLiveKit) => {
          const joining = livekit.deserialize(opts);
          await vi.waitFor(() => expect(rooms).toHaveLength(2));
          rooms[1].resolveConnect();
          await joining;
          expect(rooms[1].connected).toBe(true);
        },
      ],
    ])('a frame under way when the room %s is neither waited for nor counted', async (_what, end) => {
      for (const [at, played, frames] of [[1, 'none', 0], [2, 'none', 0], [3, 'partial', 1]] as const) {
        const { livekit, progress, outcome } = await held(at);
        await end(livekit);
        // The capture is never answered
        await expect(outcome).resolves.toEqual({ played, reason: 'the voice room went away' });
        expect(progress.frames).toBe(frames);
        await livekit.disconnectRoom();
      }
    });

    it('does not count the last frame when the connection is gone already, though the room has not said so yet', async () => {
      const { progress, outcome, answer } = await held(3);
      rooms[0].connected = false;
      answer();
      await expect(outcome).resolves.toEqual({ played: 'partial', reason: 'the voice room went away' });
      expect(progress.frames).toBe(1);
    });

    it('publishes nothing in a room whose connection went away while the audio was decoded, though the room has not said so yet', async () => {
      const livekit = await joined();
      vi.spyOn(livekit as any, 'convertToPcm').mockImplementation(async () => {
        rooms[0].connected = false;
        return new Int16Array(4800);
      });
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'the voice room is not connected' });
      expect(tracks).toEqual([]);
      expect(rooms[0].localParticipant.publishTrack).not.toHaveBeenCalled();
    });

    it('keeps nothing waiting for the end of the room once a playback is over', async () => {
      const livekit = await joined();
      const add = vi.spyOn(AbortSignal.prototype, 'addEventListener');
      await livekit.publishAudioStream(mp3(2));
      const signals = [...new Set(add.mock.contexts as AbortSignal[])];
      expect(signals).toHaveLength(1);
      expect(getEventListeners(signals[0], 'abort')).toEqual([]);
    });

    it('makes no voice track while the room is still being joined', async () => {
      rooms.length = 0;
      tracks.length = 0;
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const livekit = new AgentLiveKit(worldOnLk());
      const joining = livekit.deserialize(opts);
      await vi.waitFor(() => expect(rooms).toHaveLength(1));
      vi.spyOn(livekit as any, 'convertToPcm').mockResolvedValue(new Int16Array(4800));
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'the voice room is not connected' });
      expect(tracks).toEqual([]);
      rooms[0].resolveConnect();
      await joining;
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'all' });
    });

    it('while a reply is spoken: the reply is posted as text, and so is the next one', async () => {
      const livekit = await joined();
      const utils = await import('../utils');
      const synthesized = vi.spyOn(utils, 'generateSpeech').mockResolvedValue(mp3(3));
      const publish = rooms[0].localParticipant.publishTrack;
      publish.mockImplementation(async (track: any) => {
        // With the second frame after the lead-in silence
        track.source.captureFrame.mockImplementation(async () => {
          if (track.source.captureFrame.mock.calls.length === 3) rooms[0].lose(3);
        });
      });
      const first = await deliverOver(livekit, { text: 'Hello there!' });
      expect(first).toMatchObject({ delivery: { spoken: 'partial', posted: true }, posted: ['Hello there!'] });
      const second = await deliverOver(livekit, { text: 'Still here.' });
      expect(second).toMatchObject({ delivery: { spoken: 'none', posted: true }, posted: ['Still here.'] });
      // No speech is asked for that nobody would hear
      expect(synthesized.mock.calls.map(([text]) => text)).toEqual(['Hello there!']);
    });
  });

  describe('a privileged report through the real delivery and voice', () => {
    const REPORT = 'I moved the box up!';
    const NEUTRAL = 'I cannot go any further with that request.';

    it.each([
      ['while its audio is decoded', 'decode'],
      ['while its track is published', 'publish'],
    ])('says the neutral line instead when the requester loses the right %s', async (_when, step) => {
      const livekit = await joined();
      const { reportsPrivilegedAction } = await import('../lib/authorization');
      const utils = await import('../utils');
      // The report is three frames long, the neutral line one
      vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => mp3(text === REPORT ? 3 : 1));
      let allowed = true;
      let ready!: () => void;
      const held = new Promise<void>((resolve) => (ready = resolve));
      if (step === 'decode') {
        const decode = (livekit as any).convertToPcm.bind(livekit);
        vi.spyOn(livekit as any, 'convertToPcm').mockImplementationOnce(async (...args: unknown[]) => {
          allowed = false;
          await held;
          return decode(...args);
        });
      } else {
        rooms[0].localParticipant.publishTrack.mockImplementationOnce(async () => {
          allowed = false;
          await held;
        });
      }
      const report = reportsPrivilegedAction({ text: REPORT } as any, { refusal: () => (allowed ? null : 'the requester is no longer a builder'), instead: { text: NEUTRAL } });
      const delivering = deliverOver(livekit, report);
      await new Promise((resolve) => setTimeout(resolve, 20));
      ready();
      const { delivery, posted, stored } = await delivering;
      expect(delivery).toMatchObject({ spoken: 'all', posted: false, stored: true });
      // Two lead-in silences and the neutral line's one frame: none of the report's three
      expect((livekit as any).audioSource.captureFrame).toHaveBeenCalledTimes(3);
      expect(posted).toEqual([]);
      expect(stored).toEqual([NEUTRAL]);
    });

    it('cuts the report and says the neutral line when the requester loses the right while it plays', async () => {
      const livekit = await joined();
      const { reportsPrivilegedAction } = await import('../lib/authorization');
      const utils = await import('../utils');
      const synthesized = vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => mp3(text === REPORT ? 5 : 1));
      // The report is five frames long, what follows it one; the clock is the test's to move
      vi.spyOn(livekit as any, 'convertToPcm').mockImplementation(async (audio: any) => new Int16Array((audio.length - 4) / 2));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let allowed = true;
        const report = reportsPrivilegedAction({ text: REPORT } as any, { refusal: () => (allowed ? null : 'the requester is no longer a builder'), instead: { text: NEUTRAL } });
        const captured = () => (livekit as any).audioSource?.captureFrame.mock.calls.length;
        const delivering = deliverOver(livekit, report);
        // The lead-in silence and the first frame, then the second
        await vi.waitUntil(() => captured() === 2, { timeout: 100_000 });
        const before = Date.now();
        while (captured() < 3 && Date.now() - before < 1_000) await vi.advanceTimersByTimeAsync(10);
        expect(captured()).toBe(3);
        allowed = false;
        await vi.advanceTimersByTimeAsync(1_000);
        const { delivery, posted, stored } = await delivering;
        expect(synthesized.mock.calls.map(([text]) => text)).toEqual([REPORT, NEUTRAL]);
        expect(delivery).toMatchObject({ spoken: 'all', posted: false, stored: true });
        // Then the neutral line's: a silence and one frame
        expect(captured()).toBe(5);
        expect(posted).toEqual([]);
        expect(stored).toEqual([NEUTRAL]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('reports nothing played, without rejecting, when ffmpeg fails or is not there: no track is published', async () => {
    const livekit = await joined();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = mkdtempSync(path.join(tmpdir(), 'coo-ffmpeg-failing-'));
    const empty = mkdtempSync(path.join(tmpdir(), 'coo-ffmpeg-none-'));
    try {
      writeFileSync(path.join(failing, 'ffmpeg'), '#!/bin/sh\ncat > /dev/null\nexit 3\n');
      chmodSync(path.join(failing, 'ffmpeg'), 0o755);
      // /bin for the stand-in's `cat`
      vi.stubEnv('PATH', `${failing}${path.delimiter}/bin`);
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', error: 'ffmpeg failed (code 3)' });
      vi.stubEnv('PATH', empty);
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', error: expect.stringContaining('ENOENT') });
      expect(tracks).toEqual([]);
      expect(rooms[0].localParticipant.publishTrack).not.toHaveBeenCalled();
    } finally {
      rmSync(failing, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('reports nothing played for audio that decodes to nothing', async () => {
    const livekit = await joined();
    await expect(livekit.publishAudioStream(mp3(0))).resolves.toEqual({ played: 'none', reason: 'no audio was decoded' });
  });

  it('reports partly played, never nothing, when the stream fails after a frame went out, and counts frames as they go', async () => {
    const livekit = await joined();
    await livekit.publishAudioStream(mp3());
    const capture = (livekit as any).audioSource.captureFrame;
    // The lead-in silence, the first frame, then a failure
    capture.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
      throw new Error('capture failed');
    });
    const progress = { frames: 0 };
    await expect(livekit.publishAudioStream(mp3(3), { progress })).resolves.toEqual({ played: 'partial', error: 'capture failed' });
    expect(progress.frames).toBe(1);
    // A capture that never returns: the count holds what went out before it
    capture.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {}).mockImplementationOnce(() => new Promise(() => {}));
    const hung = { frames: 0 };
    void livekit.publishAudioStream(mp3(3), { progress: hung });
    // 2 for the first playback, 3 for the failed one, 3 for this one (silence, a frame, the hung one)
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2 + 3 + 3));
    expect(hung.frames).toBe(1);
  });

  it('reports nothing played, without rejecting, when the stream fails before any frame went out', async () => {
    const livekit = await joined();
    await livekit.publishAudioStream(mp3());
    (livekit as any).audioSource.captureFrame.mockImplementationOnce(async () => {
      throw new Error('capture failed');
    });
    await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', error: 'capture failed' });
  });

  describe("the agent's own voice track when its room is left", () => {
    it.each([
      ['a disconnect', (livekit: AgentLiveKit) => livekit.disconnectRoom()],
      ['the world being destroyed', async (livekit: AgentLiveKit) => {
        livekit.destroy();
        await vi.waitFor(() => expect(released).toContain('room left'));
      }],
    ])('is unpublished from that room and closed with its source, before the room is left (%s)', async (_what, leave) => {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      expect(tracks).toHaveLength(1);
      released.length = 0;
      await leave(livekit);
      expect(released).toEqual(['unpublished TR_1', 'closed TR_1', 'source closed', 'room left']);
      expect(rooms[0].localParticipant.unpublishTrack).toHaveBeenCalledWith('TR_1');
    });

    it('is released when a new join replaces the room, and the new room gets a track of its own', async () => {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      released.length = 0;
      const rejoining = livekit.deserialize(opts);
      await vi.waitFor(() => expect(rooms).toHaveLength(2));
      rooms[1].resolveConnect();
      await rejoining;
      expect(released).toEqual(['unpublished TR_1', 'closed TR_1', 'source closed', 'room left']);
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'all' });
      expect(tracks).toHaveLength(2);
      expect(tracks[1].close).not.toHaveBeenCalled();
    });

    it('leaving goes on when the native unpublish or close fails or never returns', async () => {
      const livekit = await joined();
      await livekit.publishAudioStream(mp3());
      released.length = 0;
      rooms[0].localParticipant.unpublishTrack.mockImplementation(() => new Promise(() => {}));
      tracks[0].close.mockRejectedValue(new Error('handle already disposed'));
      vi.useFakeTimers();
      try {
        const leaving = livekit.disconnectRoom();
        await vi.advanceTimersByTimeAsync(5_000);
        await leaving;
      } finally {
        vi.useRealTimers();
      }
      expect(tracks[0].close).toHaveBeenCalledTimes(1);
      expect(released).toEqual(['room left']);
      // Nothing of the old room is used again
      await expect(livekit.publishAudioStream(mp3())).resolves.toEqual({ played: 'none', reason: 'not connected to a voice room' });
    });
  });
});

/*
 * What the room's other participants say: the frames of a subscribed audio track, handed on as
 * 'audio' events (the voice manager listens for them).
 */
describe('AgentLiveKit and the audio of other participants', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A joined AgentLiveKit, what it emitted as 'audio', and the handler it wired for subscribed tracks */
  async function listening(world: object = worldOnLk()) {
    rooms.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const livekit = new AgentLiveKit(world);
    const joining = livekit.deserialize(opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    rooms[0].resolveConnect();
    await joining;
    const heard: { participant: string; buffer: Buffer }[] = [];
    (livekit as any).on('audio', (data: { participant: string; buffer: Buffer }) => heard.push(data));
    const subscribed: (track: unknown, publication: unknown, participant: { identity: string }) => Promise<void> = rooms[0].on.mock.calls.find(([event]: [string]) => event === 'trackSubscribed')[1];
    return { livekit, heard, subscribed };
  }

  it("emits each frame of a subscribed audio track with its participant's identity, and nothing for a video track", async () => {
    const { heard, subscribed } = await listening();
    const first = new Int16Array([1, -2, 3]);
    const second = new Int16Array([4, 5]);
    await subscribed({ kind: 1, sid: 'TR_alice', async *frames() { yield { data: first }; yield { data: second }; } }, {}, { identity: 'alice' });
    expect(heard).toEqual([
      { participant: 'alice', buffer: Buffer.from(first.buffer) },
      { participant: 'alice', buffer: Buffer.from(second.buffer) },
    ]);
    const video = vi.fn();
    await subscribed({ kind: 2, sid: 'TR_video', frames: video }, {}, { identity: 'bob' });
    expect(video).not.toHaveBeenCalled();
    expect(heard).toHaveLength(2);
  });

  it('takes a track announced for someone the SDK does not know, and a subscribed one that is neither audio nor video, without failing', async () => {
    const { heard, subscribed } = await listening();
    const published = rooms[0].on.mock.calls.find(([event]: [string]) => event === 'trackPublished')[1];
    // What the SDK hands over then: no participant, and no track
    expect(() => published({}, undefined)).not.toThrow();
    expect(() => published({}, { identity: 'alice' })).not.toThrow();
    await expect(subscribed(undefined, {}, { identity: 'alice' })).resolves.toBeUndefined();
    expect(heard).toEqual([]);
    expect(vi.mocked(console.log).mock.calls.map(([line]) => line).filter((line) => /Track/.test(line))).toEqual([
      '[LiveKit] TrackPublished by someone unknown',
      '[LiveKit] TrackPublished by alice',
      '[LiveKit] TrackSubscribed: neither audio nor video, from alice',
    ]);
  });

  it('goes on with the frames when a listener throws on one, saying so once for the track; a stream that fails ends there, said once, without rejecting', async () => {
    const { livekit, heard, subscribed } = await listening();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    (livekit as any).on('audio', () => {
      throw new Error('handler broke');
    });
    const frame = { data: new Int16Array([1, 2]) };
    await expect(subscribed({ kind: 1, sid: 'TR_alice', async *frames() { yield frame; yield frame; yield frame; } }, {}, { identity: 'alice' })).resolves.toBeUndefined();
    // The listener before the throwing one heard every frame
    expect(heard).toHaveLength(3);
    expect(error.mock.calls.map((call) => call.join(' '))).toEqual(['[LiveKit] Handling the audio of alice failed (further failures on this track are not logged): handler broke']);
    error.mockClear();
    await expect(subscribed({ kind: 1, sid: 'TR_bob', async *frames() { yield frame; throw new Error('stream broke'); } }, {}, { identity: 'bob' })).resolves.toBeUndefined();
    expect(error.mock.calls.map((call) => call.join(' '))).toEqual([
      '[LiveKit] Handling the audio of bob failed (further failures on this track are not logged): handler broke',
      '[LiveKit] The audio track of bob ended with an error: stream broke',
    ]);
  });

  it('emits no frame of someone while the world has them muted or voice switched off for them, on a track that goes on', async () => {
    const network = { enqueue: (_handler: string, _data: unknown) => {} };
    const world = Object.assign(worldOnLk(), { network });
    trackWorldVoice(world);
    const { heard, subscribed } = await listening(world);
    network.enqueue('onSnapshot', cooWorldSnapshot({ livekit: { wsUrl: opts.wsUrl, token: 't', levels: { bob: 'disabled' }, muted: new Set(['alice']) } }));
    const frame = (n: number) => ({ data: new Int16Array([n]) });
    const said = async (identity: string) => {
      heard.length = 0;
      await subscribed({ kind: 1, sid: `TR_${identity}`, async *frames() {
        yield frame(1);
        network.enqueue('onMute', { playerId: 'alice', muted: false });
        network.enqueue('onLiveKitLevel', { playerId: 'bob', level: null });
        yield frame(2);
        network.enqueue('onMute', { playerId: 'alice', muted: true });
        network.enqueue('onLiveKitLevel', { playerId: 'bob', level: 'disabled' });
        yield frame(3);
      } }, {}, { identity });
      return heard.map(({ buffer }) => buffer.readInt16LE(0));
    };
    expect(await said('alice')).toEqual([2]);
    expect(await said('bob')).toEqual([2]);
    expect(await said('carol')).toEqual([1, 2, 3]);
  });

  it('emits no frame of a room that was left, also when its track goes on yielding', async () => {
    const { livekit, heard, subscribed } = await listening();
    let more!: () => void;
    const held = new Promise<void>((resolve) => (more = resolve));
    const frame = { data: new Int16Array([7, 8]) };
    const done = subscribed({ kind: 1, sid: 'TR_alice', async *frames() { yield frame; await held; yield frame; yield frame; } }, {}, { identity: 'alice' });
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    await livekit.disconnectRoom();
    more();
    await done;
    expect(heard).toHaveLength(1);
  });
});

describe('AgentLiveKit and ffmpeg', () => {
  it("runs ffmpeg without the agent's environment", async () => {
    // A stand-in `ffmpeg` at the front of PATH: it writes down the environment it was given and
    // answers with four bytes of "PCM"
    const dir = mkdtempSync(path.join(tmpdir(), 'coo-ffmpeg-'));
    const seen = path.join(dir, 'environment');
    writeFileSync(path.join(dir, 'ffmpeg'), `#!/bin/sh\nenv > '${seen}'\ncat > /dev/null\nprintf 'abcd'\n`);
    chmodSync(path.join(dir, 'ffmpeg'), 0o755);
    const agentOnly = { ANTHROPIC_API_KEY: 'value-of-the-anthropic-key', ELIZA_SERVER_AUTH_TOKEN: 'value-of-the-api-token', POSTGRES_URL: 'value-of-the-database-url', HTTPS_PROXY: 'value-of-the-proxy' };
    for (const [name, value] of Object.entries(agentOnly)) vi.stubEnv(name, value);
    vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
      const pcm: Int16Array = await (new AgentLiveKit({}) as any).convertToPcm(mp3);

      expect(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString()).toBe('abcd');
      const environment = readFileSync(seen, 'utf8');
      expect(environment).toContain(`PATH=${dir}`);
      for (const [name, value] of Object.entries(agentOnly)) {
        expect(environment).not.toContain(name);
        expect(environment).not.toContain(value);
      }
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
