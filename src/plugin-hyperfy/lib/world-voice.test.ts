import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackWorldVoice, worldVoice } from './world-voice';
import { cooWorldSnapshot, upstreamSnapshot } from '../test-support/world-packets';

const voiceRoom = (levels: unknown, muted: unknown) => ({ wsUrl: 'wss://lk.test', token: 't', levels, muted });

function tracked() {
  const queue: [string, unknown][] = [];
  const world = { network: { enqueue: (handler: string, data: unknown) => void queue.push([handler, data]) } };
  const voice = trackWorldVoice(world);
  const heard = (...ids: string[]) => ids.filter((id) => voice.hears(id));
  return { world, queue, receive: (handler: string, data: unknown) => world.network.enqueue(handler, data), voice, heard };
}

describe('WorldVoice', () => {
  afterEach(() => vi.restoreAllMocks());

  it("takes who is muted, the players' own levels and the world's default from the snapshot, and passes it on", () => {
    const { world, queue, receive, voice, heard } = tracked();
    expect(worldVoice(world)).toBe(voice);
    const snapshot = cooWorldSnapshot({ voice: 'disabled', livekit: voiceRoom({ p1: 'spatial', p2: 'global', p3: 'disabled' }, new Set(['p2'])) });
    receive('onSnapshot', snapshot);
    expect(queue).toEqual([['onSnapshot', snapshot]]);
    expect(heard('p1', 'p2', 'p3', 'p4')).toEqual(['p1']);
    // The next snapshot starts over
    receive('onSnapshot', cooWorldSnapshot({ livekit: voiceRoom({}, new Set()) }));
    expect(heard('p1', 'p2', 'p3', 'p4')).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('a mute holds whatever the level, and a level of null is the default again', () => {
    const { receive, heard } = tracked();
    receive('onSnapshot', cooWorldSnapshot());
    receive('onMute', { playerId: 'p1', muted: true });
    receive('onLiveKitLevel', { playerId: 'p1', level: 'global' });
    expect(heard('p1')).toEqual([]);
    receive('onMute', { playerId: 'p1', muted: false });
    receive('onSettingsModified', { key: 'voice', value: 'disabled' });
    expect(heard('p1')).toEqual(['p1']);
    receive('onLiveKitLevel', { playerId: 'p1', level: null });
    expect(heard('p1')).toEqual([]);
    receive('onSettingsModified', { key: 'title', value: 'spatial' });
    expect(heard('p1')).toEqual([]);
  });

  it("keeps a mute when the player leaves, and forgets their own level", () => {
    const { receive, heard } = tracked();
    receive('onMute', { playerId: 'p1', muted: true });
    receive('onLiveKitLevel', { playerId: 'p2', level: 'disabled' });
    for (const id of ['p1', 'p2']) receive('onEntityRemoved', id);
    expect(heard('p1', 'p2')).toEqual(['p2']);
  });

  it('hears everyone in a world that says nothing about voice', () => {
    const { receive, heard } = tracked();
    expect(heard('p1')).toEqual(['p1']);
    receive('onSnapshot', upstreamSnapshot());
    expect(heard('p1')).toEqual(['p1']);
  });

  it('changes nothing for a packet it cannot read', () => {
    const { receive, voice, heard } = tracked();
    receive('onSnapshot', cooWorldSnapshot({ voice: 'disabled', livekit: voiceRoom({ on: 'global', muted: 'global' }, new Set(['muted'])) }));
    const listener = vi.fn();
    voice.onChange(listener);
    for (const handler of ['onSnapshot', 'onSettingsModified', 'onMute', 'onLiveKitLevel', 'onEntityRemoved']) for (const data of [undefined, null, 7, []]) receive(handler, data);
    for (const value of [undefined, null, 'loud']) receive('onSettingsModified', { key: 'voice', value });
    for (const muted of [undefined, null, 0]) receive('onMute', { playerId: 'muted', muted });
    for (const level of [undefined, 'loud', 1]) for (const playerId of ['on', 'other']) receive('onLiveKitLevel', { playerId, level });
    expect(heard('on', 'muted', 'other')).toEqual(['on']);
    expect(listener).not.toHaveBeenCalled();
  });

  it('tells each listener of each change until it stops listening, also when another one fails', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { queue, receive, voice } = tracked();
    voice.onChange(() => {
      // Not even readable as text
      throw Object.create(null);
    });
    const listener = vi.fn();
    const stop = voice.onChange(listener);
    receive('onMute', { playerId: 'p1', muted: true });
    receive('onSettingsModified', { key: 'rank', value: 1 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(queue).toHaveLength(2);
    stop();
    receive('onMute', { playerId: 'p1', muted: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
