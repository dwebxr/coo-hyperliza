import { Packr } from 'msgpackr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Never the agent's saved session (the engine's storage is localstorage.json next to its own files)
const { saved } = vi.hoisted(() => ({ saved: new Map<string, unknown>() }));
vi.mock('../hyperfy/src/core/storage.js', () => ({
  storage: { get: (key: string) => saved.get(key) ?? null, set: (key: string, value: unknown) => void (value === null ? saved.delete(key) : saved.set(key, value)), remove: (key: string) => void saved.delete(key) },
}));
// What the engine's own PhysX loader gives once PhysX could not start: a promise that never
// settles (the failure itself surfaces as an unhandled rejection, see boundPhysicsInit)
vi.mock('../hyperfy/src/core/loadPhysX.js', () => ({ loadPhysX: () => new Promise(() => {}) }));

import { PHYSICS_INIT_TIMEOUT_MS, boundPhysicsInit, createAgentWorld, sessionTokens } from './create-agent-world';
import { destroyWorld } from '../lib/world-teardown';
import { PACKET_NAMES } from '../lib/world-protocol';
import { earlierSessionOrigin } from '../lib/world-url';
import { worldVoice } from '../lib/world-voice';
import { cooWorldSnapshot } from '../test-support/world-packets';
import { closeServers, startServer } from '../test-support/net';

beforeEach(() => {
  vi.useFakeTimers();
  for (const method of ['info', 'log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('starting the engine when PhysX cannot start', () => {
  it("world.init() of the agent's world rejects after the physics deadline instead of waiting for ever", async () => {
    // The real engine world with the engine's real Physics system; nothing is connected: physics
    // starts before the network system does
    const agentWorld = createAgentWorld({ wsUrl: 'ws://127.0.0.1:9/ws', sandboxedScripts: false });
    try {
      let outcome: unknown = 'pending';
      void agentWorld.init().then(
        () => (outcome = 'started'),
        (error: unknown) => (outcome = error)
      );
      await vi.advanceTimersByTimeAsync(PHYSICS_INIT_TIMEOUT_MS - 1);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(`[Hyperfy] The engine's physics (PhysX) did not start within ${PHYSICS_INIT_TIMEOUT_MS} ms`);
      // The socket was never opened: the engine stopped at its physics
      expect(agentWorld.world.network.ws).toBeFalsy();
    } finally {
      destroyWorld(agentWorld.world);
    }
  });
});

describe("the world's voice settings", () => {
  it('are followed from each packet as it is received, before the engine hands it out; the engine still gets it', () => {
    const { world } = createAgentWorld({ wsUrl: 'ws://127.0.0.1:9/ws', sandboxedScripts: false });
    try {
      const packr = new Packr({ structuredClone: true });
      const receive = (name: string, data: unknown) => world.network.onPacket({ data: packr.pack([PACKET_NAMES.indexOf(name as never), data]) });
      const heard = () => ['p1', 'p2', 'p3'].filter((id) => worldVoice(world)!.hears(id));
      const atJoin: string[][] = [];
      world.livekit.deserialize = async () => void atJoin.push(heard());
      const livekit = { wsUrl: 'wss://lk.test', token: 't', levels: { p2: 'disabled' }, muted: new Set(['p1']) };
      receive('snapshot', { ...cooWorldSnapshot({ livekit }), entities: [] });
      expect(heard()).toEqual(['p3']);
      receive('mute', { playerId: 'p1', muted: false });
      receive('mute', { playerId: 'p3', muted: true });
      receive('liveKitLevel', { playerId: 'p2', level: null });
      expect(heard()).toEqual(['p1', 'p2']);
      receive('liveKitLevel', { playerId: 'p1', level: 'global' });
      receive('settingsModified', { key: 'voice', value: 'disabled' });
      expect(heard()).toEqual(['p1']);
      receive('entityRemoved', 'p1');
      expect(heard()).toEqual([]);
      expect(world.network.queue.map(([handler]: [string]) => handler)).toEqual(['onSnapshot', 'onMute', 'onMute', 'onLiveKitLevel', 'onLiveKitLevel', 'onSettingsModified', 'onEntityRemoved']);
      world.network.flush();
      expect(atJoin).toHaveLength(1);
    } finally {
      destroyWorld(world);
    }
  });
});

describe('the session token of each world', () => {
  it('is what the socket and the uploads of that world carry, through a renewal and a change of WS_URL', async () => {
    vi.useRealTimers();
    saved.clear();
    const urls: URL[] = [];
    vi.stubGlobal('WebSocket', class {
      constructor(url: string) { urls.push(new URL(url)); }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    });
    const answer = (_request: unknown, response: any) => response.setHeader('content-type', 'application/json').end('{"exists":true}');
    const [a, b] = [await startServer(answer), await startServer(answer)];
    /** Joins the world on `server`, which issues `token`; what the socket carried, then what an upload did */
    const visit = async (server: typeof a, token: string) => {
      const { world } = createAgentWorld({ wsUrl: `ws://127.0.0.1:${server.port}/ws`, sandboxedScripts: false });
      try {
        world.network.init({ wsUrl: `ws://127.0.0.1:${server.port}/ws` });
        world.livekit.deserialize = async () => {};
        world.network.onSnapshot({ ...cooWorldSnapshot(), entities: [], apiUrl: `http://127.0.0.1:${server.port}/api`, authToken: token });
        await world.network.upload(new File([new Uint8Array([1])], 'a.glb'));
        return [urls.at(-1)!.searchParams.get('authToken'), server.hits.at(-1)!.headers.authorization];
      } finally {
        destroyWorld(world);
      }
    };
    try {
      expect(await visit(a, 'a-1')).toEqual([null, 'Bearer a-1']);
      expect(await visit(b, 'b-1')).toEqual([null, 'Bearer b-1']);
      expect(await visit(a, 'a-2')).toEqual(['a-1', 'Bearer a-2']);
      expect(await visit(b, 'b-1')).toEqual(['b-1', 'Bearer b-1']);
      expect(saved.has('authToken')).toBe(false);
      // Under the origin as it is, not encrypted: where start() files an earlier version's token too
      expect(saved.get('authTokens')).toEqual({ [`http://127.0.0.1:${a.port}`]: 'a-2', [`http://127.0.0.1:${b.port}`]: 'b-1' });
      saved.clear();
      saved.set('authToken', 'earlier');
      sessionTokens.takeOver(earlierSessionOrigin(`ws://127.0.0.1:${a.port}/ws`)!);
      expect(await visit(b, 'b-2')).toEqual([null, 'Bearer b-2']);
      expect(await visit(a, 'earlier')).toEqual(['earlier', 'Bearer earlier']);
    } finally {
      vi.unstubAllGlobals();
      await closeServers();
    }
  });
});

describe('boundPhysicsInit', () => {
  it('passes the engine init through when it finishes in time, with its arguments, and leaves no timer behind', async () => {
    const physics = { name: 'physics', init: vi.fn(async function (this: unknown, options: unknown) { return [this, options]; }) };
    const engineInit = physics.init;
    boundPhysicsInit(physics);
    const options = { wsUrl: 'x' };
    await expect(physics.init(options)).resolves.toEqual([physics, options]);
    expect(engineInit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the engine's own error when the engine init rejects or throws", async () => {
    const rejecting = { init: async () => { throw new Error('no scene'); } };
    boundPhysicsInit(rejecting);
    await expect(rejecting.init()).rejects.toThrow('no scene');
    const throwing = { init: (() => { throw new Error('threw at once'); }) as () => Promise<unknown> };
    boundPhysicsInit(throwing);
    await expect(throwing.init()).rejects.toThrow('threw at once');
    expect(vi.getTimerCount()).toBe(0);
  });
});
