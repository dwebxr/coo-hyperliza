import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hyperfy/src/core/storage.js', () => ({ storage: { get: () => null, set: () => {}, remove: () => {} } }));

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import contract from '../test-support/coo-world-contract.json';
import { BLUEPRINTS, ENTITIES, POLICY_OPTIONS, REFERENCES, SENDER, outcome } from '../test-support/world-contract-cases';
import { cooWorldSnapshot } from '../test-support/world-packets';
import { createAgentWorld } from '../session/create-agent-world';
import { CHAT_BODY_MAX_CODE_POINTS, CHAT_ID_MAX_LENGTH, CHAT_KINDS, readChatMessage } from './chat-intake';
import { TipWallet } from './tip-wallet';
import { isBlueprintURL, sanitizeBlueprintAdd, sanitizeEntityAdd } from './world-add-policy';
import { type PacketName, PACKET_NAMES, PROTOCOL_VERSION, SERVER_PACKETS, outgoingPacketProblem, writeClientPacket } from './world-protocol';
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

  it('has the limits the agent holds its own packets to', () => {
    // Never sent by the agent, so without their (smaller) limits in its table
    const neverSent = ['tokenBalanceRequest', 'requestBuilderRecheck', 'revokeEvmWallet', 'requestEvmTipIntent', 'evmTip'];
    const { bytes, nodes, defaultBytes, defaultNodes, nestedLists } = contract.inbound;
    expect([...Object.keys(bytes), ...Object.keys(nodes)].filter((name) => !contract.packetNames.includes(name))).toEqual([]);
    const text = (name: string, size: number) => {
      // [id, str32]: the header of a text this long is 3 or 5 bytes
      const data = 'x'.repeat(size - 2 - (size > 0xffff + 5 ? 5 : size > 0xff + 4 ? 3 : size > 31 + 3 ? 2 : 1));
      expect(writeClientPacket(name, data).byteLength).toBe(size);
      return outgoingPacketProblem(name, data);
    };
    for (const name of PACKET_NAMES.filter((name) => !neverSent.includes(name))) {
      const byteLimit = (bytes as Record<string, number>)[name] ?? defaultBytes;
      expect(text(name, byteLimit), name).toBeNull();
      expect(text(name, byteLimit + 1), name).toContain(`more than the ${byteLimit}`);
      // The packet's list and its two elements count too. A packet of few bytes never gets there
      const nodeLimit = (nodes as Record<string, number>)[name] ?? defaultNodes;
      if (byteLimit < nodeLimit + 5) continue;
      expect(outgoingPacketProblem(name, new Array(nodeLimit - 3).fill(0)), name).toBeNull();
      expect(outgoingPacketProblem(name, new Array(nodeLimit - 2).fill(0)), name).toContain(`more than the ${nodeLimit} values`);
    }
    const lists = (levels: number): unknown => (levels === 0 ? 0 : [lists(levels - 1)]);
    expect(outgoingPacketProblem('entityEvent', lists(nestedLists))).toBeNull();
    expect(outgoingPacketProblem('entityEvent', lists(nestedLists + 1))).toContain('nests deeper');
  });

  it('has the kinds of chat message, and the lengths, that the agent reads', () => {
    expect(CHAT_KINDS).toEqual(contract.chat.kinds);
    for (const kind of contract.chat.kinds) expect(readChatMessage({ id: 'm', body: 'hi', kind })?.kind).toBe(kind);
    expect(CHAT_BODY_MAX_CODE_POINTS).toBe(contract.chat.bodyLength);
    expect(CHAT_ID_MAX_LENGTH).toBe(contract.chat.idLength);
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
    expect([Object.keys(contract.blueprints), Object.keys(contract.entities)]).toEqual([Object.keys(BLUEPRINTS), Object.keys(ENTITIES)]);
  });
});
