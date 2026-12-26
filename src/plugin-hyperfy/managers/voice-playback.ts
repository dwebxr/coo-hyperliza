import { logger } from "@elizaos/core";
import type { ConnectionSession } from "../session/connection-session";
import { TtsLimitReached, generateSpeech, isPartialSpeech } from "../utils";
import { getUsageBudget } from "../../usage-budget";
import { TurnCancelled, currentTurn, noteDelivered } from "../lib/turn-context";
import type { PlaybackOutcome } from "../systems/liveKit";
import type { Played } from "../lib/playback";
import { truncateCodePoints } from "../lib/text";
import { errorText } from "../lib/error-text";

// One utterance playing plus a couple queued; older replies beyond that are stale.
const MAX_PENDING_PLAYBACKS = 3;
const PLAYBACK_TIMEOUT_MS = 120_000;
// How often the log line about the daily speech limit may repeat
const VOICE_LIMIT_NOTICE_INTERVAL_MS = 10 * 60_000;
// What is said aloud of one reply. 600 code points are under a minute of speech in English and
// under two in Japanese, within PLAYBACK_TIMEOUT_MS; a longer reply is spoken up to a sentence end
// before that, and reported as partly spoken
export const MAX_SPOKEN_CODE_POINTS = 600;

/** `text` for speech: whole when short enough, else up to the last sentence end in the second half of the cap, else the cap itself. */
export function spokenPart(text: string): { text: string; cut: boolean } {
  if (Array.from(text).length <= MAX_SPOKEN_CODE_POINTS) return { text, cut: false };
  const head = truncateCodePoints(text, MAX_SPOKEN_CODE_POINTS);
  const end = Math.max(...['. ', '! ', '? ', '。', '！', '？', '\n'].map((mark) => head.lastIndexOf(mark)));
  // A sentence end in the second half; otherwise the cap itself
  return { text: end > head.length / 2 ? head.slice(0, end + 1).trimEnd() : head, cut: true };
}

/** What one connection says: replies synthesized and played in the world one after another. */
export class VoicePlayback {
  private isSpeaking: boolean = false;
  private playbackChain: Promise<void> = Promise.resolve();
  private pendingPlaybacks = 0;
  private playbackGeneration = 0;
  private activePlayback: AbortController | null = null;
  private halted = false;
  private lastTtsLimitLogAt = Number.NEGATIVE_INFINITY;

  constructor(private session: ConnectionSession) {}

  /** Whether an utterance is playing right now */
  get speaking(): boolean {
    return this.isSpeaking;
  }

  /** True once stop() ran or the connection ended: nothing more is played. */
  private get stopped(): boolean {
    return this.halted || this.session.ended;
  }

  /** Drops queued playback and cuts the one playing. */
  stop() {
    this.isSpeaking = false;
    this.halted = true;
    this.playbackGeneration++;
    this.playbackChain = Promise.resolve();
    this.pendingPlaybacks = 0;
    this.activePlayback?.abort();
    this.activePlayback = null;
  }

  /**
   * Synthesizes text and plays it in the world. Never throws. Resolves to how much of it was
   * played: 'none' when there is nothing to say, the voice room is not joined (no speech is asked for
   * then), the voice limit is reached, TTS failed, or no
   * audio went out (also when `admit` said no before any did); 'partial' when the playback stopped,
   * failed, timed out, or was cut by the end of its turn or by `admit` after some of it went out, and also when all of it played but not
   * all of the reply was said (it was longer than what is said aloud, or it had links, which are
   * never read aloud). An utterance some of which was played counts as delivered for the turn.
   * `admit`, when given, is asked before synthesis, before playback and before each frame (a reply
   * that reports a privileged action: deliver-reply.ts).
   */
  async speak(text: string, { admit }: { admit?: () => boolean } = {}): Promise<Played> {
    // Never read URLs aloud
    const hadLinks = /https?:\/\/\S+/.test(text ?? '');
    text = text?.replace(/https?:\/\/\S+/g, '').trim();
    // Nothing is synthesized (it costs money) or said for a turn that may no longer act
    const turn = currentTurn();
    if (!text || this.stopped || (turn && !turn.live)) return 'none';
    if (admit && !admit()) return 'none';
    if (!this.session.world?.livekit?.inRoom) {
      logger.info('[VoiceManager] Not speaking: the voice room is not joined');
      return 'none';
    }
    // Capped before anything is synthesized or counted
    const spoken = spokenPart(text);
    text = spoken.text;
    // Captured before synthesis so a stop() during the TTS request discards the result
    const generation = this.playbackGeneration;
    try {
      // Each provider request is counted against the daily limit before it is sent (utils.ts)
      const audioBuffer = await generateSpeech(text);
      if (!audioBuffer) {
        console.log('[VoiceManager] No audio: the reply goes out as text (the speech lines before this one say why)');
        return 'none';
      }
      const played = await this.playAudio(audioBuffer, generation, admit);
      if (played !== 'none') noteDelivered();
      // All of the capped text was played, but not all of the reply (or the reading left something out)
      return played === 'all' && (spoken.cut || hadLinks || isPartialSpeech(audioBuffer)) ? 'partial' : played;
    } catch (error) {
      if (error instanceof TurnCancelled) {
        logger.info(`[VoiceManager] Not speaking: ${error.message}`);
        return 'none';
      }
      if (error instanceof TtsLimitReached) {
        if (Date.now() - this.lastTtsLimitLogAt >= VOICE_LIMIT_NOTICE_INTERVAL_MS) {
          this.lastTtsLimitLogAt = Date.now();
          logger.info(`[VoiceManager] VOICE_TTS_MAX_CHARS_PER_DAY=${getUsageBudget().limits.ttsCharsPerDay} reached; replying in text only`);
        }
        return 'none';
      }
      logger.warn(`[VoiceManager] TTS failed, text-only response sent: ${errorText(error)}`);
      return 'none';
    }
  }

  /**
   * Queues audio so overlapping replies play one after another (at most MAX_PENDING_PLAYBACKS
   * playing or waiting; more is dropped).
   * A failed or hung playback never blocks the ones after it. Resolves to how much of it went out
   * to the room (AgentLiveKit.publishAudioStream counts the frames as they go): 'partial' also when
   * the playback failed or timed out after some of it had played.
   */
  async playAudio(audioBuffer: Buffer, generation: number = this.playbackGeneration, admit?: () => boolean): Promise<Played> {
    if (this.stopped || generation !== this.playbackGeneration) return 'none';
    if (this.pendingPlaybacks >= MAX_PENDING_PLAYBACKS) {
      logger.warn(`[VoiceManager] ${this.pendingPlaybacks} utterances already queued, dropping audio`);
      return 'none';
    }

    this.pendingPlaybacks++;
    const current = this.playbackChain.then((): Played | Promise<Played> =>
      generation === this.playbackGeneration ? this.playNow(audioBuffer, admit) : 'none'
    );
    this.playbackChain = current.then(() => { }, () => { });

    try {
      return await current;
    } catch (error) {
      logger.error(`[VoiceManager] Audio playback failed: ${errorText(error)}`);
      return 'none';
    } finally {
      if (generation === this.playbackGeneration) this.pendingPlaybacks--;
    }
  }

  private async playNow(audioBuffer: Buffer, admit?: () => boolean): Promise<Played> {
    const world = this.session.world;
    if (this.stopped || !world?.livekit) return 'none';
    // Cancelled while it was synthesized or waited behind another utterance: it is not said into what came after
    const turn = currentTurn();
    if (turn && !turn.live) return 'none';
    // No longer admitted (a privileged report whose requester lost the right meanwhile): the audio is discarded
    if (admit && !admit()) {
      logger.info('[VoiceManager] Not playing an utterance that is no longer admitted');
      return 'none';
    }

    // Speaking state makes the engine play the TALK emote
    const player = world.entities?.player;
    this.isSpeaking = true;
    player?.setSpeaking?.(true);

    const abort = new AbortController();
    this.activePlayback = abort;
    // One that is playing when its turn is cancelled is cut there (and stop() cuts any)
    const cut = () => abort.abort();
    turn?.signal.addEventListener('abort', cut, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`Audio playback timed out after ${PLAYBACK_TIMEOUT_MS}ms`));
      }, PLAYBACK_TIMEOUT_MS);
    });

    // Survives a failure or a timeout of the playback: how many frames the room took
    const progress = { frames: 0 };
    try {
      const outcome: PlaybackOutcome = await Promise.race([
        // Asked again by the streamer right before each frame: the answer may change while the audio
        // is decoded and its track published, and while it plays
        world.livekit.publishAudioStream(audioBuffer, { signal: abort.signal, progress, admit }),
        timeout,
      ]);
      const played: Played = outcome?.played === 'all' || outcome?.played === 'partial' ? outcome.played : progress.frames > 0 ? 'partial' : 'none';
      if (played !== 'all') logger.warn(`[VoiceManager] Audio ${played === 'none' ? 'not played' : 'only partly played'}: ${outcome?.reason ?? outcome?.error ?? 'no outcome'}`);
      return played;
    } catch (error) {
      const played: Played = progress.frames > 0 ? 'partial' : 'none';
      logger.warn(`[VoiceManager] Audio ${played === 'none' ? 'not played' : 'only partly played'}: ${error instanceof Error ? error.message : String(error)}`);
      return played;
    } finally {
      clearTimeout(timer);
      turn?.signal.removeEventListener('abort', cut);
      if (this.activePlayback === abort) this.activePlayback = null;
      this.isSpeaking = false;
      player?.setSpeaking?.(false);
    }
  }
}
