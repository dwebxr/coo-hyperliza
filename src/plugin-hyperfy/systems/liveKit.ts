import {
  AudioFrame,
  AudioSource,
  DisconnectReason,
  LocalAudioTrack,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  TrackPublishOptions,
  TrackSource,
  RoomEvent,
  TrackKind,
  AudioStream
} from '@livekit/rtc-node';
import { System } from '../hyperfy/src/core/systems/System';
import { spawn } from 'node:child_process';
import { childEnv } from '../lib/child-env';
import { describeUrl } from '../lib/log-url';
import { jwtExpiry } from '../lib/jwt-expiry';
import { SafeFetchError, worldNet } from '../lib/net-policy';
import { computeReconnectDelay, RECONNECT_MAX_DELAY_MS } from '../lib/reconnect';
import { oneLine } from '../lib/text';
import { worldVoice } from '../lib/world-voice';
import type { Played } from '../lib/playback';

export interface LiveKitInitOptions {
  wsUrl: string;
  token: string;
}

export interface PublishAudioOptions {
  signal?: AbortSignal;
  /**
   * Asked right before each frame of the audio, the first once it is decoded and its track
   * published (a reply that reports a privileged action: session/deliver-reply.ts). No: the rest is
   * not played (all of it, at the first frame: only one frame of silence has gone out).
   */
  admit?: () => boolean;
  /** Counts the frames of the audio the room took as they go out, so it holds also when the stream fails or hangs */
  progress?: { frames: number };
}

export type { Played };

/** What publishAudioStream did, and why not all of it played (`reason`, or the `error` it ended with). */
export interface PlaybackOutcome {
  played: Played;
  reason?: string;
  error?: string;
}

const FFMPEG_TIMEOUT_MS = 30_000;
// How long leaving a room waits for each native step (unpublish, close): a join that replaces the room waits for it
const RELEASE_STEP_TIMEOUT_MS = 5_000;

/** How often the voice room is joined again in one connection to the world. The SDK keeps a little of every room it lost. */
const MAX_REJOINS = 20;
/** A room that held this long was a good one: the waits between the tries start over */
const GOOD_ROOM_MS = 60_000;
/** What this machine's clock may be ahead of the voice server's */
const CLOCK_SKEW_MS = 60_000;

/** The voice room the world named, and the tries to join it again (one per snapshot that names one) */
interface VoiceRoom {
  readonly wsUrl: string;
  /** The newest one: the voice server hands out fresh ones while the room is joined */
  token: string;
  /** Tries to join again, in all and since the last room that was a good one */
  rejoins: number;
  streak: number;
  joinedAt: number;
  timer?: NodeJS.Timeout;
}

/** Waits for `step` to settle, at most RELEASE_STEP_TIMEOUT_MS; a failure is logged, never thrown. */
async function released(what: string, step: () => Promise<unknown> | undefined): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(step),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[LiveKit] Gave up ${what} after ${RELEASE_STEP_TIMEOUT_MS} ms`);
          resolve(undefined);
        }, RELEASE_STEP_TIMEOUT_MS);
      }),
    ]);
  } catch (error: any) {
    console.warn(`[LiveKit] Error while ${what}:`, error?.message || error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a join failed, for the log: one line of at most 300 characters. The message can hold the
 * voice server's own answer, and that the token that lets its holder into the room, so no word
 * longer than 24 characters is written: a token is far longer, in any encoding that puts no space
 * or line break inside it. Never throws.
 */
function whyJoinFailed(error: any): string {
  try {
    const words = oneLine(String(error?.message || error), 2000).split(' ');
    return oneLine(words.map((word) => (word.length > 24 ? '<long word>' : word)).join(' '), 300);
  } catch {
    return 'an error without a text';
  }
}

export class AgentLiveKit extends System {
  private room: Room | null = null;
  private audioSource: AudioSource | null = null;
  private localTrack: LocalAudioTrack | null = null;
  /** What is joined, being joined or to be joined again. A join whose own is no longer this one stops. */
  private voice: VoiceRoom | null = null;
  /** Fires once the current room is left or lost; a new one for each room */
  private left = new AbortController();

  constructor(world: any) {
    super(world);
  }

  /** Whether the voice room is joined, and was not left or lost since (also while the SDK reconnects by itself) */
  get inRoom(): boolean {
    return this.room?.isConnected === true;
  }

  // Called by ClientNetwork without awaiting, so this never rejects: whatever fails is logged here
  async deserialize(opts: LiveKitInitOptions): Promise<void> {
    this.forgetVoice();
    if (!opts) {
      console.log('[LiveKit] No LiveKit options provided by server - voice chat not available');
      await this.leaveRoom();
      return;
    }
    // Set before the first await: a teardown (disconnectRoom) or a later snapshot from here on wins
    this.voice = { wsUrl: opts.wsUrl, token: opts.token, rejoins: 0, streak: 0, joinedAt: 0 };
    await this.tryJoin(this.voice);
  }

  /** Joins the room of `voice`. Never rejects. */
  private async tryJoin(voice: VoiceRoom): Promise<void> {
    try {
      await this.join(voice);
    } catch (error: any) {
      if (this.voice !== voice) return;
      // Nothing a later try would do better at
      this.voice = null;
      console.error('[LiveKit] Voice chat off: joining the voice room failed:', whyJoinFailed(error));
      await this.leaveRoom();
    }
  }

  /** Nothing is joined again from here on, and a join in progress stops. */
  private forgetVoice(): void {
    clearTimeout(this.voice?.timer);
    this.voice = null;
  }

  /** Plans the next try to join `voice`, which could not be joined or was lost for `reason`, or gives it up. */
  private joinAgainLater(voice: VoiceRoom, reason?: DisconnectReason): void {
    // Another connection of the same name took the place: most likely one that is about to end, and not to be fought over
    const delay = reason === DisconnectReason.DUPLICATE_IDENTITY ? RECONNECT_MAX_DELAY_MS : computeReconnectDelay(voice.streak);
    const expiry = jwtExpiry(voice.token);
    let why = '';
    if (reason === DisconnectReason.PARTICIPANT_REMOVED) why = 'the agent was removed from it';
    else if (reason === DisconnectReason.ROOM_DELETED) why = 'it was deleted';
    else if (voice.rejoins >= MAX_REJOINS) why = `${MAX_REJOINS} tries were made`;
    else if (expiry !== null && expiry + CLOCK_SKEW_MS < Date.now() + delay) why = 'the token for it runs out';
    if (why) {
      this.voice = null;
      console.warn(`[LiveKit] The voice room is not joined again (${why}): the voice is back with the next connection to the world`);
      return;
    }
    voice.rejoins++;
    voice.streak++;
    console.log(`[LiveKit] Joining the voice room again in ${Math.round(delay / 1000)} s (try ${voice.rejoins} of ${MAX_REJOINS})`);
    voice.timer = setTimeout(() => void this.tryJoin(voice), delay);
    voice.timer.unref?.();
  }

  private async join(voice: VoiceRoom): Promise<void> {
    const { wsUrl, token } = voice;
    await this.leaveRoom();
    if (this.voice !== voice) return;
    // The world names the voice server: judged like the world's downloads before the native client
    // gets it (lib/net-policy.ts voiceUrlProblem), each time
    let problem: string | null;
    try {
      problem = await worldNet(this.world).voiceUrlProblem(wsUrl);
    } catch (error: any) {
      if (!(error instanceof SafeFetchError)) throw error;
      if (this.voice !== voice) return;
      console.error(`[LiveKit] Failed to look up the voice server ${describeUrl(wsUrl)}:`, whyJoinFailed(error));
      this.joinAgainLater(voice);
      return;
    }
    if (this.voice !== voice) return;
    if (problem) {
      console.warn(`[LiveKit] Voice chat off: the voice server ${describeUrl(wsUrl)} the world named is refused (${problem})`);
      this.voice = null;
      return;
    }
    console.log('[LiveKit] Connecting to:', describeUrl(wsUrl));
    const room = new Room();
    this.room = room;
    this.left = new AbortController();
    try {
      await room.connect(wsUrl, token, {
        autoSubscribe: true,
        dynacast: true,
      });
    } catch (error: any) {
      if (this.room === room) this.room = null;
      if (this.voice !== voice) return;
      console.error('[LiveKit] Failed to connect to room:', whyJoinFailed(error));
      this.joinAgainLater(voice);
      return;
    }
    // Torn down or replaced while joining: disconnect() on a joining room is a no-op,
    // so the join has to be undone here or the connection lingers untracked.
    if (this.room !== room) {
      console.log('[LiveKit] Room superseded while connecting; leaving it');
      await room.disconnect().catch(() => { });
      return;
    }
    console.log('[LiveKit] Connected to room');
    voice.joinedAt = Date.now();
    this.setupRoomEvents(room);
    // Lost before its events were followed
    if (!room.isConnected) await this.lost(room);
  }

  /**
   * The connection to `room` is gone for good (the SDK has given up reconnecting by itself, or the
   * voice server ended it). When it is the current room, it is let go: a playback that has begun in it
   * stops there, and until it is joined again nothing is played, so replies go out as text. Never rejects.
   */
  private async lost(room: Room, reason?: DisconnectReason): Promise<void> {
    // One that was left or replaced: its end is no loss
    if (this.room !== room) return;
    console.warn(`[LiveKit] The connection to the voice room was lost (${DisconnectReason[reason ?? -1] ?? 'no reason given'}): replies go out as text`);
    // Planned before anything is awaited: a teardown or a newer snapshot from here on ends it
    const voice = this.voice;
    if (voice) {
      if (typeof room.token === 'string' && room.token) voice.token = room.token;
      if (Date.now() - voice.joinedAt >= GOOD_ROOM_MS) voice.streak = 0;
      this.joinAgainLater(voice, reason);
    }
    await this.leaveRoom();
  }

  /**
   * Leaves the current room for good, and stops a join in progress. Does not call rtc-node's dispose(),
   * which would shut down the native runtime and make later reconnects impossible.
   */
  async disconnectRoom(): Promise<void> {
    this.forgetVoice();
    await this.leaveRoom();
  }

  private async leaveRoom(): Promise<void> {
    const room = this.room;
    const track = this.localTrack;
    const source = this.audioSource;
    this.room = null;
    this.left.abort();
    // The SDK holds on to a room it lost, at whatever moment: not to this system and its world with it
    room?.removeAllListeners();
    // The track and source belong to the old room's publication.
    this.audioSource = null;
    this.localTrack = null;
    // The agent's own voice track: unpublished from the room it is in (unless the connection to it
    // is gone, and the publication with it), then closed with its source. These are native objects; dropping the references does not free them.
    if (track) {
      const sid = track.sid;
      if (room?.isConnected && sid) await released('unpublishing the voice track', () => room.localParticipant?.unpublishTrack(sid));
      // Closes its audio source with it
      await released('closing the voice track', () => track.close());
    } else if (source) {
      await released('closing the audio source', () => source.close());
    }
    if (room) {
      try {
        await room.disconnect();
      } catch (error: any) {
        console.warn('[LiveKit] Error while disconnecting room:', error?.message || error);
      }
    }
  }

  // World.destroy() calls this on every system.
  destroy() {
    this.disconnectRoom().catch(() => { });
  }

  // nodes/Video.js calls these on mount and unmount. The agent shows no screen shares: no screen
  // is registered, and the video node falls back to its own source.
  registerScreenNode(_node: unknown): undefined {
    return undefined;
  }

  unregisterScreenNode(_node: unknown): void {}

  private setupRoomEvents(room: Room): void {
    room.on(RoomEvent.ParticipantConnected, (p) => {
      console.log(`[LiveKit] Participant connected: ${p.identity}`);
    });

    room.on(RoomEvent.Disconnected, (reason) => {
      console.log('[LiveKit] Disconnected from room');
      void this.lost(room, reason);
    });

    // The SDK's types say there always is a participant: there is none when it does not know them (any more)
    room.on(RoomEvent.TrackPublished, (_publication, participant: RemoteParticipant | undefined) => {
      console.log(`[LiveKit] TrackPublished by ${participant ? participant.identity : 'someone unknown'}`);
    });

    // Never rejects (the room does not await it): a listener that throws on a frame is said once
    // for the track and the frames go on; a stream that fails ends there, said once
    room.on(RoomEvent.TrackSubscribed, async (track: RemoteTrack | undefined, _publication, participant) => {
      // The SDK can hand over no track, whatever its types say, for one of a kind it does not know
      if (!track) {
        console.log(`[LiveKit] TrackSubscribed: neither audio nor video, from ${participant.identity}`);
        return;
      }
      console.log(`[LiveKit] TrackSubscribed: ${track.kind} from ${participant.identity}`);
      if (track.kind !== TrackKind.KIND_AUDIO) return;
      let listenerFailed = false;
      try {
        const stream = new AudioStream(track);
        for await (const frame of stream) {
          if (!track.sid || this.room !== room) return;
          // Frames are skipped while the player is muted or their voice level is 'disabled'
          if (worldVoice(this.world)?.hears(participant.identity) === false) continue;
          const int16 = frame.data;
          try {
            (this as any).emit('audio', {
              participant: participant.identity,
              buffer: Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength),
            });
          } catch (error: any) {
            if (listenerFailed) continue;
            listenerFailed = true;
            console.error(`[LiveKit] Handling the audio of ${participant.identity} failed (further failures on this track are not logged):`, error?.message || error);
          }
        }
      } catch (error: any) {
        console.error(`[LiveKit] The audio track of ${participant.identity} ended with an error:`, error?.message || error);
      }
    });
  }

  // Framework stubs
  // init() {}
  preTick() { }
  preFixedUpdate() { }
  fixedUpdate() { }
  postFixedUpdate() { }
  preUpdate() { }
  update() { }
  postUpdate() { }
  lateUpdate() { }
  postLateUpdate() { }
  commit() { }
  postTick() { }
  start() { }

  /** Plays audio into the room. Never rejects: a failure ends the outcome with how much had played. */
  async publishAudioStream(audioBuffer: Buffer, { signal, progress = { frames: 0 }, admit }: PublishAudioOptions = {}): Promise<PlaybackOutcome> {
    const before = progress.frames;
    try {
      return await this.streamAudio(audioBuffer, signal, progress, admit);
    } catch (error: any) {
      const message = String(error?.message ?? error);
      console.warn('[LiveKit] Audio playback failed:', message);
      return { played: progress.frames > before ? 'partial' : 'none', error: message };
    }
  }

  private async streamAudio(audioBuffer: Buffer, signal: AbortSignal | undefined, progress: { frames: number }, admit?: () => boolean): Promise<PlaybackOutcome> {
    console.log('[LiveKit] publishAudioStream called with buffer size:', audioBuffer.length);
    if (!this.room) {
      console.warn('[LiveKit] Not connected to a room - skipping audio playback');
      return { played: 'none', reason: 'not connected to a voice room' };
    }
    const sampleRate = 48000;
    const numChannels = 1;
    const frameDurationMs = 100;
    const samplesPerFrame = (sampleRate * frameDurationMs) / 1000;

    console.log('[LiveKit] Converting to PCM...');
    const int16 = await this.convertToPcm(audioBuffer, sampleRate);
    if (int16 === null) {
      console.warn('[LiveKit] Not playing audio in a format that is neither MP3 nor WAV');
      return { played: 'none', reason: 'the audio is in no format the agent plays (MP3 or WAV)' };
    }
    if (int16.length === 0) {
      console.warn('[LiveKit] No PCM data decoded');
      return { played: 'none', reason: 'no audio was decoded' };
    }
    console.log('[LiveKit] PCM data decoded, samples:', int16.length);

    const room = this.room;
    if (!room) return { played: 'none', reason: 'the voice room went away' };
    if (signal?.aborted) return { played: 'none', reason: 'stopped' };
    // Still being joined, or its connection is gone and the room is about to say so
    if (!room.isConnected || !room.localParticipant) return { played: 'none', reason: 'the voice room is not connected' };

    const left = this.left.signal;

    if (!this.audioSource) {
      console.log('[LiveKit] Creating audio source and track...');
      const audioSource = new AudioSource(sampleRate, numChannels);
      const localTrack = LocalAudioTrack.createAudioTrack('agent-voice', audioSource);

      const options = new TrackPublishOptions();
      options.source = TrackSource.SOURCE_MICROPHONE;
      console.log('[LiveKit] Publishing track to room...');
      try {
        await room.localParticipant.publishTrack(localTrack, options);
      } catch (error) {
        // Nobody keeps it
        await localTrack.close().catch(() => { });
        throw error;
      }
      if (this.room !== room) {
        // Nobody keeps it: closed here (the room it was published to is being left)
        await localTrack.close().catch(() => { });
        return { played: 'none', reason: 'the voice room went away' };
      }
      this.audioSource = audioSource;
      this.localTrack = localTrack;
      console.log('[LiveKit] Track published successfully');
    }
    const audioSource = this.audioSource;

    // A frame handed over when the room goes away may never be answered: not waited for any longer.
    // The listener is taken off after each frame, as the room lives on for any number of them.
    const take = async (samples: Int16Array) => {
      let stopWaiting!: () => void;
      const gone = new Promise<void>((resolve) => (stopWaiting = resolve));
      left.addEventListener('abort', stopWaiting, { once: true });
      try {
        await Promise.race([audioSource.captureFrame(new AudioFrame(samples, sampleRate, numChannels, samples.length)), gone]);
      } finally {
        left.removeEventListener('abort', stopWaiting);
      }
    };
    await take(new Int16Array(samplesPerFrame));
    console.log('[LiveKit] Streaming audio frames...');
    const totalFrames = Math.ceil(int16.length / samplesPerFrame);
    const startTime = Date.now();
    let sent = 0;
    // The connection can be gone a moment before the room says so
    const roomGone = () => this.room !== room || !room.isConnected;
    const ended = () => (signal?.aborted ? 'stopped' : roomGone() ? 'the voice room went away' : '');
    let stoppedWhy = '';

    for (let i = 0; i < int16.length; i += samplesPerFrame) {
      const frameIndex = Math.floor(i / samplesPerFrame);
      const expectedTime = startTime + (frameIndex * frameDurationMs);
      const currentTime = Date.now();

      // Wait if we're ahead of schedule (not when it has ended already)
      if (!ended() && currentTime < expectedTime) {
        await new Promise(resolve => setTimeout(resolve, expectedTime - currentTime));
      }
      // After everything that was awaited, right before the frame goes out
      stoppedWhy = ended() || (admit && !admit() ? 'no longer admitted' : '');
      if (stoppedWhy) {
        console.warn(`[LiveKit] Audio streaming stopped early: ${stoppedWhy}`);
        break;
      }

      await take(int16.slice(i, i + samplesPerFrame));
      // The room went away with this frame (as the last one, it would pass for all of the audio)
      if (roomGone()) {
        stoppedWhy = ended();
        break;
      }
      sent++;
      progress.frames++;
    }

    if (sent === 0) return { played: 'none', reason: stoppedWhy };
    const actualDuration = Date.now() - startTime;
    console.log(`[LiveKit] Audio streaming complete (${sent} of ${totalFrames} frames, ${actualDuration}ms)`);
    return sent === totalFrames ? { played: 'all' } : { played: 'partial', reason: stoppedWhy };
  }

  /**
   * The audio as 16-bit mono PCM at `sampleRate`, decoded by ffmpeg, or null when it is neither
   * MP3 nor WAV by its first bytes: bytes in an unknown format are not played as if they were raw
   * PCM (that is noise at full volume, or speech at the wrong speed).
   */
  private async convertToPcm(buffer: Buffer, sampleRate = 48000): Promise<Int16Array | null> {
    const format = this.detectAudioFormat(buffer);
    console.log('[LiveKit] Detected audio format:', format ?? 'none recognised');
    if (format === null) return null;

    const ffmpegArgs: string[] = [
      '-f',
      format,
      '-i',
      'pipe:0',
      '-f',
      's16le',
      '-ar',
      sampleRate.toString(),
      '-ac',
      '1',
      'pipe:1',
    ];

    console.log('[LiveKit] Running ffmpeg to convert', format, 'to PCM...');
    return new Promise((resolve, reject) => {
      // Not the agent's environment, which holds API keys and tokens (lib/child-env.ts)
      const ff = spawn('ffmpeg', ffmpegArgs, { env: childEnv() });
      const chunks: Buffer[] = [];
      let stderrOutput = '';
      let settled = false;
      const finish = (error: Error | null, samples?: Int16Array) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(samples!);
      };
      const timer = setTimeout(() => {
        ff.kill('SIGKILL');
        finish(new Error(`ffmpeg timed out after ${FFMPEG_TIMEOUT_MS}ms`));
      }, FFMPEG_TIMEOUT_MS);

      ff.stdout.on('data', (chunk) => {
        chunks.push(chunk);
      });

      ff.stderr.on('data', (data) => {
        stderrOutput += data.toString();
      });

      ff.on('error', (err) => {
        console.error('[LiveKit] ffmpeg spawn error:', err.message);
        finish(err);
      });

      // Without this, ffmpeg exiting early (bad input) surfaces as an uncaught EPIPE.
      ff.stdin.on('error', (err) => {
        console.error('[LiveKit] ffmpeg stdin error:', err.message);
      });

      ff.on('close', (code) => {
        if (code !== 0) {
          console.error('[LiveKit] ffmpeg failed with code', code);
          console.error('[LiveKit] ffmpeg stderr:', stderrOutput);
          return finish(new Error(`ffmpeg failed (code ${code})`));
        }
        const raw = Buffer.concat(chunks);
        console.log('[LiveKit] ffmpeg conversion successful, output size:', raw.length);
        finish(null, toInt16Array(raw));
      });

      ff.stdin.write(buffer);
      ff.stdin.end();
    });
  }

  private detectAudioFormat(buffer: Buffer): 'mp3' | 'wav' | null {
    const header = buffer.slice(0, 4).toString('ascii');

    // Check for WAV (RIFF header)
    if (header === 'RIFF') return 'wav';

    // Check for MP3 frame sync (0xff followed by 0xe0-0xff)
    if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3';

    // Check for ID3 tag (ID3v2 header at start of mp3)
    if (header.startsWith('ID3')) return 'mp3';

    // Check for MP3 frame sync elsewhere in first 10 bytes (some mp3s have metadata at start)
    for (let i = 0; i < Math.min(10, buffer.length - 1); i++) {
      if (buffer[i] === 0xff && (buffer[i + 1] & 0xe0) === 0xe0) {
        console.log('[LiveKit] Found MP3 frame sync at offset', i);
        return 'mp3';
      }
    }

    return null;
  }
}

// Int16Array needs an even byteOffset; Buffers from pools or concat may not have one.
function toInt16Array(buffer: Buffer): Int16Array {
  const length = Math.floor(buffer.byteLength / 2);
  if (buffer.byteOffset % 2 === 0) {
    return new Int16Array(buffer.buffer, buffer.byteOffset, length);
  }
  const copy = new Uint8Array(length * 2);
  copy.set(buffer.subarray(0, length * 2));
  return new Int16Array(copy.buffer);
}
