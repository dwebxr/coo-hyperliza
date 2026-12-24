/**
 * Whose voice the connected world lets be heard, as its server says: who is muted, the voice level
 * of a player who has one of their own, and the world's default level. Fed from the world.network
 * handlers the server's packets are dispatched to (snapshot, settingsModified, mute, liveKitLevel),
 * per connection, like lib/world-identity.ts. The bundled engine keeps none of it.
 *
 * coo-world (src/core/systems/ServerLiveKit.js, ClientLiveKit.js) leaves carrying both out to the
 * clients that listen. A mute outlives the player's leaving; a level of null puts the player back
 * on the world's default. A world that says nothing about voice mutes nobody.
 */

type Data = Record<string, unknown>;
type Handler = (data: unknown) => unknown;

/** The level at which nobody hears the player; the others (spatial, global) differ only in how */
const OFF = 'disabled';

const isData = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);

export class WorldVoice {
  private defaultLevel: unknown;
  private levels = new Map<string, string>();
  private muted = new Set<string>();
  private readonly listeners = new Set<() => void>();

  /** Whether what this player says may be listened to now. */
  hears(playerId: string): boolean {
    return !this.muted.has(playerId) && (this.levels.get(playerId) ?? this.defaultLevel) !== OFF;
  }

  /** Calls `listener` after every packet that may have changed the answer of hears(). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  onSnapshot(data: unknown): void {
    if (!isData(data)) return;
    this.defaultLevel = isData(data.settings) ? data.settings.voice : undefined;
    const voice = isData(data.livekit) ? data.livekit : {};
    this.levels = new Map(Object.entries(isData(voice.levels) ? voice.levels : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    this.muted = new Set(voice.muted instanceof Set || Array.isArray(voice.muted) ? voice.muted : []);
    this.changed();
  }

  onSettingsModified(data: unknown): void {
    if (!isData(data) || data.key !== 'voice') return;
    this.defaultLevel = data.value;
    this.changed();
  }

  onMute(data: unknown): void {
    if (!isData(data) || typeof data.playerId !== 'string' || typeof data.muted !== 'boolean') return;
    if (data.muted) this.muted.add(data.playerId);
    else this.muted.delete(data.playerId);
    this.changed();
  }

  onLiveKitLevel(data: unknown): void {
    if (!isData(data) || typeof data.playerId !== 'string') return;
    if (typeof data.level === 'string') this.levels.set(data.playerId, data.level);
    else this.levels.delete(data.playerId);
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

const voices = new WeakMap<object, WorldVoice>();
const FEEDS = ['onSnapshot', 'onSettingsModified', 'onMute', 'onLiveKitLevel'] as const;

/**
 * Starts recording the world's voice settings from its network packets. Call before world.init(),
 * on a fresh world. Each handler is wrapped, and the engine's own, where it has one, runs after:
 * the snapshot's mutes are known before the engine joins the voice room.
 */
export function trackWorldVoice(world: { network: Record<string, unknown> }): WorldVoice {
  const voice = new WorldVoice();
  const network = world.network;
  for (const handler of FEEDS) {
    const previous = network[handler] as Handler | undefined;
    network[handler] = function (this: unknown, data: unknown) {
      voice[handler](data);
      return previous?.call(network, data);
    };
  }
  voices.set(world, voice);
  return voice;
}

/** The voice settings recorded for a world, or undefined when they are not tracked. */
export function worldVoice(world: object): WorldVoice | undefined {
  return voices.get(world);
}
