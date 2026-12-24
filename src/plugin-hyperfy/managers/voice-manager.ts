import type { IAgentRuntime } from "@elizaos/core";
import type { ConnectionSession } from "../session/connection-session";
import type { Played } from "../lib/playback";
import { VoiceInput } from "./voice-input";
import { VoicePlayback } from "./voice-playback";

/**
 * The voice of one connection: what it hears (VoiceInput) and what it says (VoicePlayback). Both
 * start and end together, through this class; the two parts are readable for tests only.
 */
export class VoiceManager {
  readonly playback: VoicePlayback;
  readonly input: VoiceInput;

  constructor(runtime: IAgentRuntime, session: ConnectionSession) {
    this.playback = new VoicePlayback(session);
    this.input = new VoiceInput(runtime, session, () => this.playback.speaking);
  }

  start() {
    this.input.start();
  }

  /** Nothing more is heard or said, for good: a connection that ended gets no second start. */
  stop() {
    this.input.stop();
    this.playback.stop();
  }

  /** Says `text` in the world (VoicePlayback.speak). Never throws. */
  speak(text: string, options?: { admit?: () => boolean }): Promise<Played> {
    return this.playback.speak(text, options);
  }
}
