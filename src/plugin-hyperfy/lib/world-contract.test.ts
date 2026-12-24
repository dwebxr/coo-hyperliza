import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hyperfy/src/core/storage.js', () => ({ storage: { get: () => null, set: () => {}, remove: () => {} } }));

import { Packr } from 'msgpackr';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import contract from '../test-support/coo-world-contract.json';
import { namesSent } from '../test-support/packet-sends';
import { BLUEPRINTS, ENTITIES, PACKETS, POLICY_OPTIONS, REFERENCES, SENDER, outcome, textFor } from '../test-support/world-contract-cases';
import { cooWorldSnapshot } from '../test-support/world-packets';
import { createAgentWorld } from '../session/create-agent-world';
import { CHAT_BODY_MAX_CODE_POINTS, CHAT_ID_MAX_LENGTH, CHAT_KINDS, readChatMessage } from './chat-intake';
import { WORLD_CHAT_MAX_LENGTH } from './chat-chunks';
import { TipWallet } from './tip-wallet';
import { isBlueprintURL, sanitizeBlueprintAdd, sanitizeEntityAdd } from './world-add-policy';
import { type PacketName, PACKET_NAMES, PROTOCOL_VERSION, SERVER_PACKETS, adaptToWorldProtocol, outgoingPacketProblem, readServerPacket, writeClientPacket } from './world-protocol';
import { destroyWorld } from './world-teardown';
import { worldVoice } from './world-voice';

/*
 * The agent's copy of coo-world's protocol against coo-world-contract.json: what
 * scripts/world-contract.mjs took from coo-world at the commit the file names. When coo-world
 * changes, write the file anew from it and see here what the agent has to follow.
 */

afterEach(() => vi.restoreAllMocks());

const byUse = (use: (typeof SERVER_PACKETS)[PacketName]) => PACKET_NAMES.filter((name) => SERVER_PACKETS[name] === use);
const methodOf = (name: string) => `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;

describe(`the protocol of coo-world ${contract.commit.slice(0, 7)}`, () => {
  it('has the version and the packets, in this order, that the agent speaks', () => {
    expect(PROTOCOL_VERSION).toBe(contract.protocolVersion);
    expect(PACKET_NAMES).toEqual(contract.packetNames);
  });

  it('numbers the packets the agent writes and reads by that order', () => {
    const packr = new Packr({ structuredClone: true });
    contract.packetNames.forEach((name, id) => {
      expect([...writeClientPacket(name, 0)], name).toEqual([0x92, id, 0]);
      expect(readServerPacket(packr.pack([id, { a: 1 }])).slice(0, 2), name).toEqual([methodOf(name), { a: 1 }]);
    });
  });

  it('has the limits the agent holds its own packets to', () => {
    // Never sent by the agent, so without their (smaller) limits in its table
    const neverSent = ['tokenBalanceRequest', 'requestBuilderRecheck', 'revokeEvmWallet', 'requestEvmTipIntent', 'evmTip'];
    const { bytes, nodes, defaultBytes, defaultNodes } = contract.inbound;
    expect([...Object.keys(bytes), ...Object.keys(nodes)].filter((name) => !contract.packetNames.includes(name))).toEqual([]);
    for (const name of PACKET_NAMES.filter((name) => !neverSent.includes(name))) {
      const byteLimit = (bytes as Record<string, number>)[name] ?? defaultBytes;
      expect(writeClientPacket(name, textFor(byteLimit)).byteLength).toBe(byteLimit);
      expect(outgoingPacketProblem(name, textFor(byteLimit)), name).toBeNull();
      expect(outgoingPacketProblem(name, textFor(byteLimit + 1)), name).toContain(`more than the ${byteLimit}`);
      const nodeLimit = (nodes as Record<string, number>)[name] ?? defaultNodes;
      if (byteLimit < nodeLimit + 5) continue;
      // The packet's list and its two elements count too
      expect(outgoingPacketProblem(name, new Array(nodeLimit - 3).fill(0)), name).toBeNull();
      expect(outgoingPacketProblem(name, new Array(nodeLimit - 2).fill(0)), name).toContain(`more than the ${nodeLimit} values`);
    }
  });

  it('takes the packets the agent holds to be within the limits, and no other', () => {
    expect(Object.fromEntries(Object.entries(PACKETS).map(([what, [name, data]]) => [what, outgoingPacketProblem(name, data) === null]))).toEqual(contract.inbound.admits);
  });

  it('is sent no packet over its byte limit', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const network: any = { onClose() {}, flush() {}, queue: [], ws: { send: vi.fn() } };
    adaptToWorldProtocol(network, { get: () => null, save() {}, engineValue: () => null });
    for (const [what, [name, data]] of Object.entries(PACKETS).filter(([what]) => what.endsWith(' bytes'))) {
      network.ws.send.mockClear();
      const taken = (contract.inbound.admits as Record<string, boolean>)[what];
      expect([network.send(name, data), network.ws.send.mock.calls.length], what).toEqual([taken, taken ? 1 : 0]);
    }
  });

  it('has the kinds of chat message, and the lengths, that the agent keeps to', () => {
    expect(CHAT_KINDS).toEqual(contract.chat.kinds);
    for (const kind of contract.chat.kinds) expect(readChatMessage({ id: 'm', body: 'hi', kind })?.kind).toBe(kind);
    expect(CHAT_ID_MAX_LENGTH).toBe(contract.chat.idLength);
    // The world counts UTF-16 units, as what the agent posts is cut. What it reads it counts in code
    // points, of which a body the world sends never has more
    expect(WORLD_CHAT_MAX_LENGTH).toBe(contract.chat.bodyLength);
    expect(contract.chat.emojiBodyLength).toBe(contract.chat.bodyLength);
    expect(CHAT_BODY_MAX_CODE_POINTS).toBeGreaterThanOrEqual(contract.chat.bodyLength);
  });
});

describe('what the agent does with each packet the world sends', () => {
  it('is said for every packet, and none the server sends is taken for one only clients send', () => {
    expect(Object.keys(SERVER_PACKETS).sort()).toEqual([...contract.packetNames].sort());
    expect(contract.serverPackets.filter((name) => !['handle', 'ignore'].includes(SERVER_PACKETS[name as PacketName]))).toEqual([]);
  });

  it('is what it does: a handler for each it handles, none for the others', () => {
    for (const method of ['info', 'log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    const { world } = createAgentWorld({ wsUrl: 'ws://127.0.0.1:9/ws', sandboxedScripts: false });
    try {
      // With a tip wallet, which listens for its own packets
      new TipWallet(world.network, privateKeyToAccount(generatePrivateKey()), { host: 'world.test', selfId: () => 'coo' });
      const handled = PACKET_NAMES.filter((name) => typeof world.network[methodOf(name)] === 'function');
      // These two are read as they arrive and have no handler of the engine's (lib/world-voice.ts)
      const voice = worldVoice(world)!;
      world.network.enqueue('onSnapshot', cooWorldSnapshot({ players: [{ id: 'p1', name: 'P' }] }));
      expect(voice.hears('p1')).toBe(true);
      world.network.enqueue('onMute', { playerId: 'p1', muted: true });
      expect(voice.hears('p1')).toBe(false);
      world.network.enqueue('onMute', { playerId: 'p1', muted: false });
      world.network.enqueue('onLiveKitLevel', { playerId: 'p1', level: 'disabled' });
      expect(voice.hears('p1')).toBe(false);
      expect([...handled, 'mute', 'liveKitLevel'].sort()).toEqual([...byUse('handle')].sort());
    } finally {
      destroyWorld(world);
    }
  });
});

describe('namesSent, which finds the packets the server sends', () => {
  it.each([
    ["socket.send('kick', 'moderation')", ['kick', 'moderation']],
    ["world.network.sendTo(\n  this.ownerOf(socket, 1),\n  'playerPush',\n  { force: [1, 2] })", ['playerPush']],
    ["network.sendTo(id, `mute`, {})", ['mute']],
    ["network.reserve('entityModified', { a: 'pong' })", ['entityModified']],
    ["asScript(() => network.broadcast('entityEvent', event), 'x')", ['entityEvent']],
    ["write(ws, writePacket(\"kick\", 'x'), { name: 'pong' })", ['kick', 'x']],
    ["send(name, data); send(a ? 'ping' : 'pong'); resend('ping'); send(fn('ping'))", []],
  ])('in %j', (source, names) => {
    expect([...namesSent(source)]).toEqual(names);
  });
});

describe("the world's rules for what a builder adds", () => {
  it.each(Object.keys(BLUEPRINTS))('a blueprint with %s: the agent decides as the world did', (what) => {
    const result = sanitizeBlueprintAdd(BLUEPRINTS[what]);
    expect(outcome(result.ok ? result.value : null)).toEqual((contract.blueprints as Record<string, unknown>)[what]);
  });

  it.each(Object.keys(ENTITIES))('an app with %s: the agent decides as the world did', (what) => {
    const result = sanitizeEntityAdd(ENTITIES[what], SENDER, POLICY_OPTIONS);
    expect(outcome(result.ok ? result.value : null)).toEqual((contract.entities as Record<string, unknown>)[what]);
  });

  it('take the same references, and the contract has the outcome of every case and no other', () => {
    expect(Object.fromEntries(REFERENCES.map((url) => [url, isBlueprintURL(url)]))).toEqual(contract.references);
    expect([Object.keys(contract.blueprints), Object.keys(contract.entities), Object.keys(contract.inbound.admits)]).toEqual([Object.keys(BLUEPRINTS), Object.keys(ENTITIES), Object.keys(PACKETS)]);
  });
});
