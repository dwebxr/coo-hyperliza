import type { IAgentRuntime } from "@elizaos/core";
import type { ConnectionSession } from "../session/connection-session";
import type { Played } from "../lib/playback";
import { VoiceInput } from "./voice-input";
import { VoicePlayback } from "./voice-playback";

/**
 * The voice of one connection: what it hears (VoiceInput) and what it says (VoicePlayback). The
 * rest of the code uses both through this class only; the two parts are readable for the tests.
 */
export class VoiceManager {
  readonly playback: VoicePlayback;
  readonly input: VoiceInput;

  constructor(runtime: IAgentRuntime, session: ConnectionSession) {
    this.playback = new VoicePlayback(session);
    this.input = new VoiceInput(runtime, session, () => this.playback.speaking);
  }

  /** Begins to listen. Speaking needs no start. */
  start() {
    this.input.start();
  }

  /** Nothing more is heard, then nothing more is said; a second start() does not undo it. */
  stop() {
    this.input.stop();
    this.playback.stop();
  }

  /** Says `text` in the world (VoicePlayback.speak). */
  speak(text: string, options?: { admit?: () => boolean }): Promise<Played> {
    return this.playback.speak(text, options);
  }
}
