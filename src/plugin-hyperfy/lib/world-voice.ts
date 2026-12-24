/**
 * Whose voice the connected world lets be heard, as its server says: who is muted, the voice level
 * of a player who has one of their own, and the world's default level. Kept per connection and
 * independently of the engine, from the packets the world's server sends (snapshot,
 * settingsModified, mute, liveKitLevel, entityRemoved), as each is received: the engine hands them
 * out only at its next tick.
 *
 * coo-world: src/core/systems/ServerLiveKit.js and ClientLiveKit.js. A mute outlives the player's
 * leaving, a level does not; a level of null puts the player back on the world's default. A world
 * that says nothing about voice mutes nobody.
 */

type Data = Record<string, unknown>;

/** At 'disabled' Coo does not listen to the player; the other two make no difference to it */
const LEVELS = ['disabled', 'spatial', 'global'] as const;
type Level = (typeof LEVELS)[number];
const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level);

const isData = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);

export class WorldVoice {
  private defaultLevel: Level | undefined;
  private levels = new Map<string, Level>();
  private muted = new Set<unknown>();
  private readonly listeners = new Set<() => void>();

  /** Whether what this player says may be listened to now. */
  hears(playerId: string): boolean {
    return !this.muted.has(playerId) && (this.levels.get(playerId) ?? this.defaultLevel) !== 'disabled';
  }

  /** Calls `listener` after every packet that may have changed the answer of hears(). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** One packet of the world's server, by the name of the handler the engine will give it to. A snapshot replaces everything recorded; a malformed change changes nothing. */
  receive(handler: string, data: unknown): void {
    if (handler === 'onEntityRemoved') {
      if (typeof data !== 'string' || !this.levels.delete(data)) return;
    } else if (!isData(data)) {
      return;
    } else if (handler === 'onSnapshot') {
      const voice = isData(data.livekit) ? data.livekit : {};
      this.defaultLevel = isData(data.settings) && isLevel(data.settings.voice) ? data.settings.voice : undefined;
      this.levels = new Map(Object.entries(isData(voice.levels) ? voice.levels : {}).filter((entry): entry is [string, Level] => isLevel(entry[1])));
      this.muted = new Set(voice.muted instanceof Set ? voice.muted : []);
    } else if (handler === 'onSettingsModified') {
      if (data.key !== 'voice' || !isLevel(data.value)) return;
      this.defaultLevel = data.value;
    } else if (handler === 'onMute') {
      if (typeof data.playerId !== 'string' || typeof data.muted !== 'boolean') return;
      if (data.muted) this.muted.add(data.playerId);
      else this.muted.delete(data.playerId);
    } else if (handler === 'onLiveKitLevel') {
      if (typeof data.playerId !== 'string') return;
      if (isLevel(data.level)) this.levels.set(data.playerId, data.level);
      else if (data.level === null) this.levels.delete(data.playerId);
      else return;
    } else {
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error(`[Voice] A listener for the world's voice settings failed: ${error instanceof Error ? error.message : 'something that is not an Error was thrown'}`);
      }
    }
  }
}

const voices = new WeakMap<object, WorldVoice>();

/**
 * Starts recording the world's voice settings. Call before world.init(), on a fresh world: every
 * packet is read as it is put into the engine's queue (network.enqueue, lib/world-protocol.ts
 * onPacket), and dispatched by the engine as before.
 */
export function trackWorldVoice(world: { network: { enqueue(handler: string, data: unknown): unknown } }): WorldVoice {
  const voice = new WorldVoice();
  const network = world.network;
  const enqueue = network.enqueue;
  network.enqueue = (handler, data) => {
    voice.receive(handler, data);
    return enqueue.call(network, handler, data);
  };
  voices.set(world, voice);
  return voice;
}

/** The voice settings recorded for a world, or undefined when they are not tracked. */
export function worldVoice(world: object): WorldVoice | undefined {
  return voices.get(world);
}
