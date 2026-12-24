import { describe, expect, it, vi } from 'vitest';
import { trackWorldVoice, worldVoice } from './world-voice';
import { cooWorldSnapshot, upstreamSnapshot } from '../test-support/world-packets';

const voiceRoom = (levels: unknown, muted: unknown) => ({ wsUrl: 'wss://lk.test', token: 't', levels, muted });

function tracked() {
  const engine = vi.fn(() => 'engine');
  const network: Record<string, any> = { onSnapshot: engine };
  const world = { network };
  return { world, network, engine, voice: trackWorldVoice(world) };
}

describe('WorldVoice', () => {
  it("takes who is muted, the players' own levels and the world's default from the snapshot, and lets the engine have it", () => {
    const { world, network, engine, voice } = tracked();
    expect(worldVoice(world)).toBe(voice);
    const snapshot = cooWorldSnapshot({ voice: 'disabled', livekit: voiceRoom({ p1: 'spatial', p2: 'global', p3: 'disabled' }, new Set(['p2'])) });
    expect(network.onSnapshot(snapshot)).toBe('engine');
    expect(engine).toHaveBeenCalledWith(snapshot);
    expect(['p1', 'p2', 'p3', 'p4'].map((id) => voice.hears(id))).toEqual([true, false, false, false]);
    // The next snapshot starts over
    network.onSnapshot(cooWorldSnapshot({ livekit: voiceRoom({}, new Set()) }));
    expect(['p1', 'p2', 'p3', 'p4'].map((id) => voice.hears(id))).toEqual([true, true, true, true]);
  });

  it('a mute holds whatever the level, and a level of null is the default again', () => {
    const { network, voice } = tracked();
    network.onSnapshot(cooWorldSnapshot());
    network.onMute({ playerId: 'p1', muted: true });
    network.onLiveKitLevel({ playerId: 'p1', level: 'global' });
    expect(voice.hears('p1')).toBe(false);
    network.onMute({ playerId: 'p1', muted: false });
    network.onSettingsModified({ key: 'voice', value: 'disabled' });
    expect(voice.hears('p1')).toBe(true);
    network.onLiveKitLevel({ playerId: 'p1', level: null });
    expect(voice.hears('p1')).toBe(false);
    network.onSettingsModified({ key: 'title', value: 'spatial' });
    expect(voice.hears('p1')).toBe(false);
  });

  it('hears everyone in a world that says nothing about voice, and changes nothing for a packet it cannot read', () => {
    const { network, voice } = tracked();
    expect(voice.hears('p1')).toBe(true);
    network.onSnapshot(upstreamSnapshot());
    expect(voice.hears('p1')).toBe(true);
    network.onMute({ playerId: 'p1', muted: true });
    for (const data of [null, 7, [], {}, { playerId: 'p1' }, { playerId: 'p1', muted: 0 }]) network.onMute(data);
    for (const data of [null, {}, { playerId: 7, level: 'disabled' }]) network.onLiveKitLevel(data);
    expect(voice.hears('p1')).toBe(false);
    expect(voice.hears('p2')).toBe(true);
    network.onSnapshot(cooWorldSnapshot({ livekit: voiceRoom(['x'], 'p1') }));
    expect(voice.hears('p1')).toBe(true);
  });

  it('tells its listeners of each change until they stop listening', () => {
    const { network, voice } = tracked();
    const listener = vi.fn();
    const stop = voice.onChange(listener);
    network.onMute({ playerId: 'p1', muted: true });
    network.onSettingsModified({ key: 'rank', value: 1 });
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    network.onMute({ playerId: 'p1', muted: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
