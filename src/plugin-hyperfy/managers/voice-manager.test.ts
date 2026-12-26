import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The native client is never loaded here: a room that connects and takes frames
vi.mock('@livekit/rtc-node', () => ({
  Room: class {},
  AudioFrame: class {},
  AudioSource: class {},
  LocalAudioTrack: { createAudioTrack: vi.fn() },
  TrackPublishOptions: class {},
  TrackSource: { SOURCE_MICROPHONE: 1 },
  RoomEvent: {},
  TrackKind: { KIND_AUDIO: 1 },
  AudioStream: class {},
}));

import { AgentRuntime, ModelType, logger } from '@elizaos/core';
import { MAX_CONCURRENT_TRANSCRIPTIONS, MAX_HELD_VOICE_BYTES, MAX_SPEAKERS, MAX_UTTERANCE_BYTES, MIN_UTTERANCE_BYTES, UTTERANCE_PAUSE_MS } from './voice-input';
import { MAX_SPOKEN_CODE_POINTS, spokenPart } from './voice-playback';
import { installWorldChat } from '../lib/world-chat';
import { sessionFor, sessionRuntime, withParts } from '../test-support/session';
import { Events } from '../hyperfy/src/core/systems/Events.js';
import { UsageBudget, resetUsageBudget } from '../../usage-budget';
import { currentTurn, turnDelivered } from '../lib/turn-context';
import { AgentLiveKit } from '../systems/liveKit';
import { deliverReply } from '../session/deliver-reply';
import { reportsPrivilegedAction } from '../lib/authorization';
import { trackWorldVoice, worldVoice } from '../lib/world-voice';

const PLAYED = { played: 'all' } as const;

function setup(publishAudioStream: (...args: any[]) => Promise<unknown>) {
  const player = { setSpeaking: vi.fn() };
  const livekit = { inRoom: true, publishAudioStream: vi.fn(publishAudioStream), on: vi.fn(), off: vi.fn() };
  const world = { livekit, entities: { player } };
  const session = sessionFor(world);
  return { manager: session.voice, session, livekit, player };
}

const audio = (label: string) => Buffer.from(label);

describe('speaking without a voice room', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks for no speech in a world without voice', async () => {
    const utils = await import('../utils');
    const synthesized = vi.spyOn(utils, 'generateSpeech').mockResolvedValue(audio('speech') as never);
    await expect(sessionFor({ entities: {} }).voice.speak('Hello')).resolves.toBe('none');
    expect(synthesized).not.toHaveBeenCalled();
  });

  it('asks no provider for speech while the voice room is not joined, and does again once it is', async () => {
    const utils = await import('../utils');
    const synthesized = vi.spyOn(utils, 'generateSpeech').mockResolvedValue(audio('speech') as never);
    const { manager, livekit, player } = setup(async () => PLAYED);
    livekit.inRoom = false;
    await expect(manager.speak('Hello')).resolves.toBe('none');
    expect(synthesized).not.toHaveBeenCalled();
    expect(player.setSpeaking).not.toHaveBeenCalled();
    livekit.inRoom = true;
    await expect(manager.speak('Hello again')).resolves.toBe('all');
    expect(synthesized.mock.calls.map(([text]) => text)).toEqual(['Hello again']);
  });
});

describe('VoiceManager playback queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('plays overlapping utterances in order instead of dropping them', async () => {
    const played: string[] = [];
    const { manager, livekit } = setup(async (buf: Buffer) => {
      await new Promise((r) => setTimeout(r, 1000));
      played.push(buf.toString());
    });

    const first = manager.playback.playAudio(audio('first'));
    const second = manager.playback.playAudio(audio('second'));
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([first, second]);

    expect(played).toEqual(['first', 'second']);
    expect(livekit.publishAudioStream).toHaveBeenCalledTimes(2);
  });

  it('keeps playing after a failed utterance', async () => {
    const { manager, livekit } = setup(async (buf: Buffer) => {
      if (buf.toString() === 'bad') throw new Error('room gone');
    });

    await manager.playback.playAudio(audio('bad'));
    await manager.playback.playAudio(audio('good'));
    expect(livekit.publishAudioStream).toHaveBeenCalledTimes(2);
  });

  it('times out a hung playback, aborts it, and moves on', async () => {
    let signal: AbortSignal | undefined;
    const { manager, livekit, player } = setup((buf: Buffer, opts) => {
      if (buf.toString() === 'hang') {
        signal = opts?.signal;
        return new Promise(() => {});
      }
      return Promise.resolve();
    });

    const hung = manager.playback.playAudio(audio('hang'));
    const next = manager.playback.playAudio(audio('next'));
    await vi.advanceTimersByTimeAsync(120_000);
    await Promise.all([hung, next]);

    expect(signal?.aborted).toBe(true);
    expect(livekit.publishAudioStream).toHaveBeenCalledTimes(2);
    expect(player.setSpeaking).toHaveBeenLastCalledWith(false);
  });

  it('drops audio when too many utterances are queued', async () => {
    const { manager, livekit } = setup(() => new Promise((r) => setTimeout(r, 1000)));

    const pending = [1, 2, 3, 4].map((n) => manager.playback.playAudio(audio(String(n))));
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(pending);

    expect(livekit.publishAudioStream).toHaveBeenCalledTimes(3);
  });

  it('stop() discards queued playback', async () => {
    const { manager, livekit } = setup(() => new Promise((r) => setTimeout(r, 1000)));

    const first = manager.playback.playAudio(audio('first'));
    const queued = manager.playback.playAudio(audio('queued'));
    await vi.advanceTimersByTimeAsync(10);
    manager.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all([first, queued]);

    expect(livekit.publishAudioStream).toHaveBeenCalledTimes(1);
    // managers are per connection: a stopped one stays inert
    await manager.playback.playAudio(audio('after'));
    expect(livekit.publishAudioStream).toHaveBeenCalledTimes(1);
  });

  it('stop() aborts the utterance that is currently playing', async () => {
    let signal: AbortSignal | undefined;
    const { manager } = setup((_buf, opts) => {
      signal = opts?.signal;
      return new Promise((r) => setTimeout(r, 10_000));
    });

    const playing = manager.playback.playAudio(audio('long'));
    await vi.advanceTimersByTimeAsync(10);
    manager.stop();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await playing;
  });
});

describe('VoiceManager.speak and the turn it speaks for', () => {
  afterEach(() => vi.restoreAllMocks());

  it('counts a reading that left part of the reply out (decorative emoji) as partly spoken, so the reply is posted as well', async () => {
    const utils = await import('../utils');
    // The marker belongs to the very buffer generateSpeech returned, not to its bytes
    const marked = new Set<Buffer>();
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => {
      const audio = Buffer.from(text);
      if (text.includes('😊')) marked.add(audio);
      return audio;
    });
    vi.spyOn(utils, 'isPartialSpeech').mockImplementation((audio: Buffer) => marked.has(audio));
    const { manager, session } = setup(() => Promise.resolve(PLAYED));
    expect(await session.runTurn({ origin: 'voice', requesterId: 'p1' }, () => manager.speak('うれしいです😊'))).toBe('partial');
    expect(await session.runTurn({ origin: 'voice', requesterId: 'p1' }, () => manager.speak('うれしいです'))).toBe('all');
  });

  it('does not play an utterance whose turn was cancelled while it waited behind another one, and lets the one playing finish', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    let finishFirst!: () => void;
    const { manager, session, livekit } = setup((buf: Buffer) => (buf.toString() === 'First reply' ? new Promise<unknown>((resolve) => (finishFirst = () => resolve(PLAYED))) : Promise.resolve(PLAYED)));
    const slot = new AbortController();
    const first = session.runTurn({ origin: 'chat', requesterId: 'p1' }, () => manager.speak('First reply'));
    await vi.waitFor(() => expect(livekit.publishAudioStream).toHaveBeenCalledTimes(1));
    // The second turn's reply is synthesized and waits for the first to finish playing
    const second = session.runTurn({ origin: 'chat', requesterId: 'p2', cancel: slot.signal }, () => manager.speak('Second reply'));
    await vi.waitFor(() => expect((manager.playback as any).pendingPlaybacks).toBe(2));
    slot.abort();
    finishFirst();
    expect(await first).toBe('all');
    expect(await second).toBe('none');
    expect(livekit.publishAudioStream.mock.calls.map(([buf]) => buf.toString())).toEqual(['First reply']);
    // The queue is not stuck: the next live utterance plays
    expect(await session.runTurn({ origin: 'chat', requesterId: 'p3' }, () => manager.speak('Third reply'))).toBe('all');
  });

  it('does not play an utterance whose turn was cancelled while it was being synthesized', async () => {
    const utils = await import('../utils');
    const slot = new AbortController();
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => {
      slot.abort();
      return Buffer.from(text);
    });
    const { manager, session, livekit } = setup(async () => PLAYED);
    expect(await session.runTurn({ origin: 'voice', requesterId: 'p1', cancel: slot.signal }, () => manager.speak('Too late'))).toBe('none');
    expect(livekit.publishAudioStream).not.toHaveBeenCalled();
  });

  it('asks for no synthesis for a turn that was cancelled before it speaks', async () => {
    const utils = await import('../utils');
    const synthesize = vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    const { manager, session, livekit } = setup(async () => PLAYED);
    const slot = new AbortController();
    const spoken = await session.runTurn({ origin: 'chat', requesterId: 'p1', cancel: slot.signal }, async () => {
      const whileLive = await manager.speak('While live');
      slot.abort();
      return [whileLive, await manager.speak('Too late')];
    });
    expect(spoken).toEqual(['all', 'none']);
    expect(synthesize.mock.calls).toEqual([['While live']]);
    expect(livekit.publishAudioStream.mock.calls.map(([buf]) => buf.toString())).toEqual(['While live']);
  });
});

describe('a voice reply through the real delivery and voice', () => {
  afterEach(() => vi.restoreAllMocks());

  /** deliverReply for a voice turn over the real VoiceManager; posts and memories are recorded */
  function delivering(publishAudioStream: (...args: any[]) => Promise<unknown> = async () => PLAYED) {
    const { manager, session, livekit } = setup(publishAudioStream);
    const posted: string[] = [];
    const stored: string[] = [];
    const deliver = (content: any, cancel?: AbortSignal) =>
      session.runTurn({ origin: 'voice', requesterId: 'p1', cancel }, () =>
        deliverReply(
          {
            turn: currentTurn()!,
            session: { ended: false, emotes: { playEmote: () => {} }, messages: { sendMessage: async (text: string) => (posted.push(text), true) }, voice: manager },
            runtime: { agentId: '00000000-0000-0000-0000-0000000000aa' as any, createMemory: async (memory: any) => (stored.push(memory.content.text), 'id' as any) },
            roomId: '00000000-0000-0000-0000-0000000000bb' as any,
          },
          content
        )
      );
    const played = () => livekit.publishAudioStream.mock.calls.map(([buf]) => buf.toString());
    return { manager, deliver, posted, stored, played, livekit };
  }

  it('plays, posts and stores the neutral line, and none of the report, when the requester loses the right while the report is synthesized', async () => {
    const utils = await import('../utils');
    let finishSynthesis: (() => void) | undefined;
    vi.spyOn(utils, 'generateSpeech').mockImplementation((text: string) =>
      text.includes('moved') ? new Promise((resolve) => (finishSynthesis = () => resolve(Buffer.from(text)))) : Promise.resolve(Buffer.from(text))
    );
    const { deliver, posted, stored, played } = delivering();
    let allowed = true;
    const report = reportsPrivilegedAction({ text: 'I moved the box up!' } as any, {
      refusal: () => (allowed ? null : 'the requester is no longer a builder'),
      instead: { text: 'I cannot go any further with that request.' },
    });
    const delivery = deliver(report);
    await vi.waitFor(() => expect(finishSynthesis).toBeDefined());
    allowed = false;
    finishSynthesis!();
    expect(await delivery).toMatchObject({ spoken: 'all', posted: false, stored: true });
    expect(played()).toEqual(['I cannot go any further with that request.']);
    expect(posted).toEqual([]);
    expect(stored).toEqual(['I cannot go any further with that request.']);
  });

  it('posts the neutral line, not the report, when synthesis failed and the right went meanwhile', async () => {
    const utils = await import('../utils');
    let allowed = true;
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async () => {
      allowed = false;
      return null;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { deliver, posted, stored, played } = delivering();
    const report = reportsPrivilegedAction({ text: 'I moved the box up!' } as any, { refusal: () => (allowed ? null : 'demoted'), instead: { text: 'I cannot go any further with that request.' } });
    await deliver(report);
    expect(played()).toEqual([]);
    expect([posted, stored]).toEqual([['I cannot go any further with that request.'], ['I cannot go any further with that request.']]);
  });

  it('asks for no speech of a report whose requester lost the right while it was posted (a chat turn posts, then speaks)', async () => {
    const utils = await import('../utils');
    const synthesize = vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    const { manager, session, livekit } = setup(async () => PLAYED);
    let allowed = true;
    const posted: string[] = [];
    const report = reportsPrivilegedAction({ text: 'I moved the box up!' } as any, { refusal: () => (allowed ? null : 'demoted'), instead: { text: 'I cannot go any further with that request.' } });
    await session.runTurn({ origin: 'chat', requesterId: 'p1' }, () =>
      deliverReply(
        {
          turn: currentTurn()!,
          session: { ended: false, emotes: { playEmote: () => {} }, messages: { sendMessage: async (text: string) => (posted.push(text), (allowed = false), true) }, voice: manager },
          runtime: { agentId: '00000000-0000-0000-0000-0000000000aa' as any, createMemory: async () => 'id' as any },
          roomId: '00000000-0000-0000-0000-0000000000bb' as any,
        },
        report
      )
    );
    expect(posted).toEqual(['I moved the box up!']);
    expect(synthesize).not.toHaveBeenCalled();
    expect(livekit.publishAudioStream).not.toHaveBeenCalled();
  });

  it('says a reply with a link without the link, posts all of it once as text, and remembers it once', async () => {
    const utils = await import('../utils');
    const synthesized: string[] = [];
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => (synthesized.push(text), Buffer.from(text)));
    const { deliver, posted, stored } = delivering();
    const delivery = await deliver({ text: 'Documentation is here https://example.test/guide' });
    expect(synthesized).toEqual(['Documentation is here']);
    expect(delivery).toMatchObject({ spoken: 'partial', posted: true, stored: true });
    expect(posted).toEqual(['Documentation is here https://example.test/guide']);
    expect(stored).toEqual(['Documentation is here https://example.test/guide']);
  });

  it('cuts an utterance that is playing when its turn is cancelled, hears voices again, and posts nothing more for that turn', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    let publishSignal: AbortSignal | undefined;
    const { manager, deliver, posted, stored } = delivering((_buf: Buffer, opts: any) => {
      publishSignal = opts?.signal;
      opts.progress.frames = 10;
      return new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ played: 'partial', reason: 'stopped' })));
    });
    const slot = new AbortController();
    const delivery = deliver({ text: 'A very long answer that takes a minute to say' }, slot.signal);
    await vi.waitFor(() => expect(publishSignal).toBeDefined());
    expect((manager.playback as any).isSpeaking).toBe(true);
    slot.abort();
    expect(publishSignal!.aborted).toBe(true);
    expect(await delivery).toMatchObject({ spoken: 'partial', posted: false });
    expect((manager.playback as any).isSpeaking).toBe(false);
    expect(posted).toEqual([]);
    // What went out is remembered
    expect(stored).toEqual(['A very long answer that takes a minute to say']);
  });
});

describe('VoiceManager.speak', () => {
  afterEach(() => vi.restoreAllMocks());

  it('discards speech whose synthesis finishes after stop(); the same speech is played when nothing stops it', async () => {
    const utils = await import('../utils');
    let finishTts!: (buf: Buffer) => void;
    const tts = vi.spyOn(utils, 'generateSpeech').mockImplementation(
      () => new Promise((resolve) => (finishTts = resolve))
    );
    const { manager, livekit } = setup(async () => PLAYED);

    const speaking = manager.speak('hello');
    await vi.waitFor(() => expect(tts).toHaveBeenCalledTimes(1));
    manager.stop();
    finishTts(audio('late'));
    await expect(speaking).resolves.toBe('none');
    expect(livekit.publishAudioStream).not.toHaveBeenCalled();

    const other = setup(async () => PLAYED);
    const played = other.manager.speak('hello');
    await vi.waitFor(() => expect(tts).toHaveBeenCalledTimes(2));
    finishTts(audio('in time'));
    await expect(played).resolves.toBe('all');
    expect(other.livekit.publishAudioStream.mock.calls.map(([buf]) => buf.toString())).toEqual(['in time']);
  });
});

// 48 kHz 16-bit mono: 96 bytes per millisecond
const loud = (ms: number, amplitude = 5000) => {
  const frame = Buffer.alloc(ms * 96);
  for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(i % 4 === 0 ? amplitude : -amplitude, i);
  return frame;
};
const quiet = (ms: number) => loud(ms, 10);
const noLimits = { aiCallsPerHour: null, aiTokensPerDay: null, visionPerHour: null, ttsCharsPerDay: null, sttSecondsPerDay: null, autonomyAiPerHour: null, autonomyAiMinIntervalMs: 0 };

/**
 * A started VoiceManager fed through the listener it registered with LiveKit, the way
 * AgentLiveKit emits frames. Speech-to-text is `transcribe` (default: answers at once).
 */
function listening({
  transcribe = async (_wav: Buffer) => 'hello there',
  hasModel = true,
  limits = noLimits,
  absent = [],
}: { transcribe?: (wav: Buffer) => Promise<unknown>; hasModel?: boolean; limits?: typeof noLimits | Record<string, number | null>; absent?: string[] } = {}) {
  const budget = new UsageBudget({ ...noLimits, ...limits } as any);
  resetUsageBudget(budget);
  const livekit = { inRoom: true, on: vi.fn(), off: vi.fn(), publishAudioStream: vi.fn(async () => PLAYED) };
  // Everyone who speaks is a player in the world until they leave (or never was: `absent`)
  const gone = new Set<string>(absent);
  const events = new Events({});
  const network = { enqueue: (_handler: string, _data: unknown) => {} };
  const world = { livekit, events, network, entities: { player: { setSpeaking: vi.fn() }, getPlayer: (id: string) => (gone.has(id) ? undefined : { data: { id, name: id } }) } };
  trackWorldVoice(world);
  /** What the engine does when a player's entity is removed: the entity is gone, and 'leave' is emitted */
  const leave = (playerId: string) => {
    gone.add(playerId);
    events.emit('leave', { playerId });
  };
  /** The same account joining again: an entity with the same id */
  const rejoin = (playerId: string) => void gone.delete(playerId);
  const sendMessage = vi.fn();
  // The registered TRANSCRIPTION model
  const speechToText = vi.fn((_runtime: unknown, wav: Buffer) => transcribe(wav));
  const runtime: any = sessionRuntime({
    getModel: vi.fn(() => (hasModel ? speechToText : undefined)),
  });
  const session = withParts(sessionFor(world, { runtime }), { messages: { sendMessage } });
  const manager = session.voice;
  const heard: { text: string; speaker: string; turn: any }[] = [];
  (manager.input as any).handleMessage = vi.fn(async (text: string, speaker: string) => void heard.push({ text, speaker, turn: currentTurn() }));
  manager.start();
  const emit = livekit.on.mock.calls.find(([event]) => event === 'audio')![1] as (data: unknown) => unknown;
  const say = (participant: string, buffer: Buffer) => emit({ participant, buffer });
  const state = () => ({ speakers: (manager.input as any).speakers.size, transcribing: (manager.input as any).transcribing.size, held: (manager.input as any).heldVoiceBytes });
  /** PCM seconds in each transcription request so far */
  const requests = () => speechToText.mock.calls.map(([, wav]) => (wav.length - 44) / 96_000);
  return { manager, session, budget, runtime, speechToText, emit, say, state, requests, heard, sendMessage, world, network, leave, rejoin, events };
}

describe('VoiceManager voice input', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetUsageBudget();
  });

  it("transcribes a speaker's utterance once, after 1.5 s of silence, as a voice turn for that player", async () => {
    const { say, session, runtime, speechToText, heard, requests } = listening();
    say('p1', loud(100));
    say('p1', quiet(100));
    say('p1', loud(200));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS - 1);
    expect(speechToText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(speechToText).toHaveBeenCalledTimes(1);
    expect(runtime.getModel).toHaveBeenLastCalledWith('TRANSCRIPTION');
    expect(speechToText.mock.calls[0][0]).toBe(runtime);
    // The quiet frame is not part of it
    expect(requests()).toEqual([0.3]);
    expect(speechToText.mock.calls[0][1].subarray(0, 4).toString()).toBe('RIFF');
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ text: 'hello there', speaker: 'p1', turn: { origin: 'voice', requesterId: 'p1', generation: session.generation, live: true } });
  });

  it("queues a transcript as a player's message, with its speaker's id and the kind of one", async () => {
    const { session, say } = listening();
    const accept = vi.spyOn(session.conversation, 'accept');
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(accept.mock.calls.map(([msg]) => msg)).toEqual([expect.objectContaining({ fromId: 'p1', kind: 'player', body: 'hello there' })]);
  });

  it("leaves neither the audio nor what was said in the runtime's record of model calls or in the log", async () => {
    const lines: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(...args));
    // elizaOS's own runtime, its database replaced by a list
    const core = new AgentRuntime({ character: { name: 'Coo', bio: [] } as any, plugins: [] });
    const recorded: unknown[] = [];
    core.adapter = { log: async (entry: unknown) => void recorded.push(entry) } as any;
    core.registerModel(ModelType.TRANSCRIPTION, async () => 'the blue house', 'test');
    core.registerModel(ModelType.TEXT_SMALL, async () => 'answer', 'test');
    const { say, runtime, heard } = listening();
    runtime.getModel = core.getModel.bind(core);
    runtime.useModel = core.useModel.bind(core);
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(heard.map(({ text }) => text)).toEqual(['the blue house']);
    expect(recorded).toEqual([]);
    expect(lines.map(String).join('\n')).not.toContain('blue house');
    // The list is the one the runtime keeps
    await runtime.useModel(ModelType.TEXT_SMALL, { prompt: 'x' });
    expect(recorded).toHaveLength(1);
  });

  it('asks speech-to-text nothing for a sound too short to be a word, and counts nothing for it; 100 ms of speech is transcribed', async () => {
    const { say, budget, speechToText, heard, requests, state } = listening({ limits: { sttSecondsPerDay: 100 } });
    // 100 ms of 48 kHz 16-bit mono
    expect(MIN_UTTERANCE_BYTES).toBe(9600);
    // One 10 ms frame (a click); then nine of them, with quiet frames in between that do not count
    say('p1', loud(10));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    for (let i = 0; i < 9; i++) {
      say('p2', loud(10));
      say('p2', quiet(10));
    }
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
    expect(budget.snapshot(24 * 3600_000).sttSeconds).toBe(0);
    // Nothing of them is held either
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });

    for (let i = 0; i < 10; i++) say('p3', loud(10));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([0.1]);
    expect(heard.map(({ speaker }) => speaker)).toEqual(['p3']);
    expect(budget.snapshot(24 * 3600_000).sttSeconds).toBeCloseTo(0.1);
  });

  it('transcribes two people who speak at the same time, each on their own', async () => {
    const { say, heard, requests } = listening({ transcribe: async (wav) => `${(wav.length - 44) / 96} ms` });
    for (let i = 0; i < 5; i++) {
      say('alice', loud(100));
      say('bob', loud(100));
    }
    for (let i = 0; i < 3; i++) say('bob', loud(100));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests().sort()).toEqual([0.5, 0.8]);
    expect(heard.map(({ text, speaker, turn }) => [speaker, text, turn.requesterId]).sort()).toEqual([
      ['alice', '500 ms', 'alice'],
      ['bob', '800 ms', 'bob'],
    ]);
  });

  it('keeps what a second person says while the first is still being transcribed', async () => {
    let finishAlice!: (text: string) => void;
    const { say, heard, speechToText } = listening({
      transcribe: (wav) => (wav.length - 44 === 300 * 96 ? new Promise((resolve) => (finishAlice = resolve)) : Promise.resolve('bob speaking')),
    });
    say('alice', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).toHaveBeenCalledTimes(1);
    // Alice's request is in flight; Bob starts and finishes his sentence meanwhile
    say('bob', loud(400));
    await vi.advanceTimersByTimeAsync(1000);
    say('bob', loud(100));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(heard.map(({ speaker, text }) => [speaker, text])).toEqual([['bob', 'bob speaking']]);
    finishAlice('alice speaking');
    await vi.advanceTimersByTimeAsync(0);
    expect(heard.map(({ speaker }) => speaker)).toEqual(['bob', 'alice']);
  });

  it("sends one request per speaker at a time: the next utterance waits for the previous one's transcription", async () => {
    const finish: ((text: string) => void)[] = [];
    const { say, speechToText, heard, requests } = listening({ transcribe: () => new Promise((resolve) => finish.push(resolve)) });
    say('p1', loud(100));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    say('p1', loud(200));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 3);
    expect(speechToText).toHaveBeenCalledTimes(1);
    finish[0]('first');
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([0.1, 0.2]);
    finish[1]('second');
    await vi.advanceTimersByTimeAsync(0);
    expect(heard.map(({ text }) => text)).toEqual(['first', 'second']);
  });

  it("keeps nothing of a speaker once their utterance has been handled", async () => {
    const { say, state } = listening();
    say('p1', loud(500));
    say('p2', loud(500));
    expect(state()).toEqual({ speakers: 2, transcribing: 0, held: 2 * 500 * 96 });
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
  });

  it('drops what a speaker said when they leave the world before their pause: nothing of it is transcribed', async () => {
    const { say, state, speechToText, heard, leave } = listening();
    say('p1', loud(500));
    say('p2', loud(500));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS - 500);
    leave('p1');
    expect(state()).toEqual({ speakers: 1, transcribing: 0, held: 500 * 96 });
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).toHaveBeenCalledTimes(1);
    expect(heard.map(({ speaker }) => speaker)).toEqual(['p2']);
  });

  it('starts no turn for a transcript whose speaker left the world while it was being transcribed', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let finish!: (text: string) => void;
    const { say, heard, leave } = listening({ transcribe: () => new Promise((resolve) => (finish = resolve)) });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    leave('p1');
    finish('hello there');
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual([]);
  });

  it('starts no turn for a transcript whose speaker left the world while it waited its turn; one who stayed gets theirs', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { manager, session, runtime, say, leave } = listening();
    // The real turn handling, up to the event the message handler would take over
    delete (manager.input as any).handleMessage;
    runtime.ensureConnection = vi.fn().mockResolvedValue(undefined);
    runtime.emitEvent = vi.fn().mockResolvedValue(undefined);
    // A chat turn in progress: what was said meanwhile waits behind it
    let finishChat!: () => void;
    (session.messages as any).handleMessage = () => new Promise<void>((resolve) => (finishChat = resolve));
    session.conversation.accept({ id: 'c1', body: 'hello', fromId: 'p9', from: 'P9', kind: 'player', createdAt: '' });
    say('p1', loud(300));
    say('p2', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(session.conversation.waiting).toBe(2);
    leave('p1');
    finishChat();
    await vi.advanceTimersByTimeAsync(0);
    await session.conversation.idle();
    const answered = runtime.emitEvent.mock.calls.map(([, payload]: [string, any]) => payload.message.content.metadata.hyperfyFromId);
    expect(answered).toEqual(['p2']);
  });

  it('starts no turn for a transcript whose speaker left and came back under the same id while it was being transcribed', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let finish!: (text: string) => void;
    const { session, say, heard, leave, rejoin } = listening({ transcribe: () => new Promise((resolve) => (finish = resolve)) });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    leave('p1');
    rejoin('p1');
    finish('said before leaving');
    await vi.advanceTimersByTimeAsync(0);
    // Not even queued: it takes no place in the queue and nothing acts on it when it is admitted
    expect(session.conversation.stats().queued).toBe(0);
    expect(heard).toEqual([]);
    // What they say after coming back is theirs again
    finish = undefined as any;
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    finish('said after coming back');
    await vi.advanceTimersByTimeAsync(0);
    expect(heard.map(({ text }) => text)).toEqual(['said after coming back']);
  });

  it('starts no turn for a queued transcript whose speaker left and came back under the same id before its turn', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { manager, session, runtime, say, leave, rejoin } = listening();
    delete (manager.input as any).handleMessage;
    runtime.ensureConnection = vi.fn().mockResolvedValue(undefined);
    runtime.emitEvent = vi.fn().mockResolvedValue(undefined);
    let finishChat!: () => void;
    (session.messages as any).handleMessage = () => new Promise<void>((resolve) => (finishChat = resolve));
    session.conversation.accept({ id: 'c1', body: 'hello', fromId: 'p9', from: 'P9', kind: 'player', createdAt: '' });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(session.conversation.waiting).toBe(1);
    leave('p1');
    rejoin('p1');
    finishChat();
    await vi.advanceTimersByTimeAsync(0);
    await session.conversation.idle();
    expect(runtime.emitEvent).not.toHaveBeenCalled();
  });

  // What the world's server sends to silence p1, and to undo it
  describe.each([
    ['muted', (network: any, off: boolean) => network.enqueue('onMute', { playerId: 'p1', muted: off })],
    ['given the level disabled', (network: any, off: boolean) => network.enqueue('onLiveKitLevel', { playerId: 'p1', level: off ? 'disabled' : null })],
    ["silenced by the world's default level", (network: any, off: boolean) => network.enqueue('onSettingsModified', { key: 'voice', value: off ? 'disabled' : 'spatial' })],
  ])('a speaker who is %s', (_how, silence) => {
    beforeEach(() => void vi.spyOn(console, 'info').mockImplementation(() => {}));

    it('has what was buffered dropped at once, also when it is undone before their pause; what they say after counts', async () => {
      const { say, network, speechToText, heard, state, requests } = listening();
      say('p1', loud(500));
      expect(state().held).toBeGreaterThan(0);
      silence(network, true);
      expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
      silence(network, false);
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      expect(speechToText).not.toHaveBeenCalled();
      say('p1', loud(300));
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      expect(requests()).toEqual([0.3]);
      expect(heard).toHaveLength(1);
    });

    it('is not transcribed for audio that still arrives', async () => {
      const { say, network, speechToText } = listening();
      silence(network, true);
      say('p1', loud(500));
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      expect(speechToText).not.toHaveBeenCalled();
    });

    it.each([false, true])('starts no turn for a transcript that was on its way (undone before it came back: %s)', async (undone) => {
      let finish!: (text: string) => void;
      const { say, network, session, heard } = listening({ transcribe: () => new Promise((resolve) => (finish = resolve)) });
      say('p1', loud(300));
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      silence(network, true);
      if (undone) silence(network, false);
      finish('hello there');
      await vi.advanceTimersByTimeAsync(0);
      expect(session.conversation.stats().queued).toBe(0);
      expect(heard).toEqual([]);
    });

    it.each([false, true])('starts no turn for a transcript that waited in the queue (undone before its turn: %s)', async (undone) => {
      const { say, network, session, heard } = listening();
      let finishChat!: () => void;
      (session.messages as any).handleMessage = () => new Promise<void>((resolve) => (finishChat = resolve));
      session.conversation.accept({ id: 'c1', body: 'hello', fromId: 'p9', from: 'P9', kind: 'player', createdAt: '' });
      say('p1', loud(300));
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      expect(session.conversation.waiting).toBe(1);
      // What they typed waits on; only what they said is withdrawn
      session.conversation.accept({ id: 'c2', body: 'typed', fromId: 'p1', from: 'P1', kind: 'player', createdAt: '' });
      silence(network, true);
      expect(session.conversation.waiting).toBe(1);
      if (undone) silence(network, false);
      (session.messages as any).handleMessage = async () => {};
      finishChat();
      await vi.advanceTimersByTimeAsync(0);
      await session.conversation.idle();
      expect(heard).toEqual([]);
    });
  });

  it('takes back a spoken stop whose room state is still being read when its speaker is muted', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const waits of [true, false]) {
      const { session, runtime, say, network, world } = listening({ transcribe: async () => 'stop' });
      const stopAllActions = vi.fn();
      (world as any).controls = { stopAllActions };
      (world.entities as any).items = new Map([['p1', { data: { id: 'p1', type: 'player', name: 'p1' } }]]);
      const reads: ((state: null) => void)[] = [];
      runtime.getParticipantUserState = vi.fn(() => new Promise((resolve) => reads.push(resolve)));
      let finishChat = () => {};
      (session.messages as any).handleMessage = () => new Promise<void>((resolve) => (finishChat = resolve));
      if (waits) session.conversation.accept({ id: 'c1', body: 'hello', fromId: 'p9', from: 'P9', kind: 'player', createdAt: '' });
      const accept = vi.spyOn(session.conversation, 'accept');
      // Muted while it waits, or between its being queued and its turn
      if (!waits) accept.mockImplementationOnce((msg, handle) => {
        accept.mockRestore();
        const admission = session.conversation.accept(msg, handle);
        network.enqueue('onMute', { playerId: 'p1', muted: true });
        return admission;
      });
      say('p1', loud(300));
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      expect(reads).toHaveLength(1);
      if (waits) network.enqueue('onMute', { playerId: 'p1', muted: true });
      network.enqueue('onMute', { playerId: 'p1', muted: false });
      reads[0](null);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopAllActions).not.toHaveBeenCalled();
      finishChat();
    }
  });

  it('checks the speaker itself as a queued turn begins and as a transcript comes back, not only when told of a change', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const queued = listening();
    let finishChat!: () => void;
    (queued.session.messages as any).handleMessage = () => new Promise<void>((resolve) => (finishChat = resolve));
    queued.session.conversation.accept({ id: 'c1', body: 'hello', fromId: 'p9', from: 'P9', kind: 'player', createdAt: '' });
    queued.say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    vi.spyOn(queued.session.conversation, 'withdraw').mockImplementation(() => {});
    for (const muted of [true, false]) queued.network.enqueue('onMute', { playerId: 'p1', muted });
    expect(queued.session.conversation.waiting).toBe(1);
    finishChat();
    await vi.advanceTimersByTimeAsync(0);
    await queued.session.conversation.idle();
    expect(queued.heard).toEqual([]);

    let finish!: (text: string) => void;
    const inFlight = listening({ transcribe: () => new Promise((resolve) => (finish = resolve)) });
    inFlight.say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    (worldVoice(inFlight.world) as any).listeners.clear();
    inFlight.network.enqueue('onMute', { playerId: 'p1', muted: true });
    finish('hello there');
    await vi.advanceTimersByTimeAsync(0);
    expect(inFlight.session.conversation.stats().queued).toBe(0);
  });

  it('keeps nothing of someone who is not in the world: what arrives before they come back is not part of what they say then', async () => {
    const { say, leave, rejoin, requests, state } = listening();
    say('p1', loud(100));
    leave('p1');
    say('p1', loud(500));
    expect(state().held).toBe(0);
    rejoin('p1');
    say('p1', loud(200));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([0.2]);
  });

  it('goes on hearing the others when one speaker is muted, and nothing after stop() follows the world', async () => {
    const { say, network, manager, heard, world } = listening();
    say('p1', loud(300));
    say('p2', loud(300));
    network.enqueue('onMute', { playerId: 'p1', muted: true });
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(heard.map(({ speaker }) => speaker)).toEqual(['p2']);
    manager.stop();
    expect((worldVoice(world) as any).listeners.size).toBe(0);
  });

  it('stops the agent the moment a transcript that is a stop command addressed to it is admitted, before its turn', async () => {
    const { session, say, world } = listening({ transcribe: async () => 'Coo, stop!' });
    const stopAllActions = vi.fn();
    (world as any).controls = { stopAllActions };
    // A chat turn in progress: the transcript waits behind it, but its stop does not
    let finishChat!: () => void;
    (session.messages as any).handleMessage = () => new Promise<void>((resolve) => (finishChat = resolve));
    session.conversation.accept({ id: 'c1', body: 'hello', fromId: 'p9', from: 'P9', kind: 'player', createdAt: '' });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(session.conversation.waiting).toBe(1);
    expect(stopAllActions).toHaveBeenCalledWith('asked to stop');
    finishChat();
  });

  it.each([
    ['はい', true],
    ['うん', true],
    ['no', true],
    ['ok', true],
    ['5', true],
    ['.', false],
    ['…', false],
    ['?!', false],
    ['', false],
  ])('answers the transcript "%s": %s (a word has a letter or a digit, however short)', async (said, answered) => {
    const { say, heard } = listening({ transcribe: async () => said });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(heard.map(({ text }) => text)).toEqual(answered ? [said] : []);
  });

  it('does not transcribe a voice that is not a player in the world', async () => {
    const { say, heard, speechToText, requests, state } = listening({ absent: ['stranger'] });
    say('stranger', loud(300));
    say('p1', loud(200));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([0.2]);
    expect(speechToText).toHaveBeenCalledTimes(1);
    expect(heard.map(({ speaker }) => speaker)).toEqual(['p1']);
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
  });

  it('stops listening for departures on stop()', () => {
    const { manager, events } = listening();
    expect((events as any).listeners.leave.size).toBe(1);
    manager.stop();
    expect((events as any).listeners.leave.size).toBe(0);
  });

  it('transcribes a speaker who never pauses every 30 s: at most 30 s of them wait, plus the 30 s being transcribed', async () => {
    const { say, state, requests } = listening();
    for (let second = 0; second < 65; second++) {
      say('p1', loud(1000));
      // Right after a forced flush the flushed 30 s are still with speech-to-text
      expect(state().held).toBeLessThanOrEqual(MAX_UTTERANCE_BYTES + 96_000);
      await vi.advanceTimersByTimeAsync(1000);
      // ...and once it has answered, only what waits is held
      expect(state().held).toBeLessThanOrEqual(MAX_UTTERANCE_BYTES);
    }
    expect(requests()).toEqual([30, 30]);
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([30, 30, 5]);
  });

  it('holds at most four full utterances over all speakers; at the cap the longest is transcribed at once and frames are dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Speech-to-text never answers: everything flushed stays held
    const { say, state, requests } = listening({ transcribe: () => new Promise(() => {}) });
    const speakers = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    // 5 s between each one's frames is longer than a pause, so the frames come 1 s apart per speaker
    let firstDropAt: number | undefined;
    let firstRequestAt: number | undefined;
    for (let second = 0; second < 29; second++) {
      for (const [i, speaker] of speakers.entries()) say(speaker, loud(1000 - i));
      expect(state().held).toBeLessThanOrEqual(MAX_HELD_VOICE_BYTES);
      if (firstDropAt === undefined && warn.mock.calls.length > 0) firstDropAt = second;
      if (firstRequestAt === undefined && requests().length > 0) firstRequestAt = second;
      await vi.advanceTimersByTimeAsync(1000);
    }
    // The longest utterance went to speech-to-text the moment the cap was hit, not a pause later
    expect(firstDropAt).toBe(20);
    expect(firstRequestAt).toBe(firstDropAt);
    // 6 x 29 s would be 16.7 MB; the cap is 11.52 MB
    expect(state().held).toBeLessThanOrEqual(MAX_HELD_VOICE_BYTES);
    expect(state().held).toBeGreaterThan(MAX_HELD_VOICE_BYTES - 6 * 96_000);
    // No one paused, yet speakers were transcribed: forced by the cap, longest first
    expect(requests().length).toBeGreaterThan(0);
    expect(requests()[0]).toBeGreaterThan(19);
    const lines = warn.mock.calls.flat().map(String).filter((line) => line.includes('Dropped'));
    expect(lines[0]).toBe('[VoiceManager] Dropped 1 audio frame(s): the voice buffers are full');
    // 29 s of drops are reported in at most a line per 10 s
    expect(lines.length).toBeLessThanOrEqual(3);
  });

  it('listens to at most 8 people at once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { say, state, heard } = listening();
    for (let i = 0; i < 12; i++) say(`p${i}`, loud(100));
    expect(state().speakers).toBe(MAX_SPEAKERS);
    // Three requests at a time: everyone is heard within three pauses
    await vi.advanceTimersByTimeAsync(3 * UTTERANCE_PAUSE_MS);
    expect(heard.map(({ speaker }) => speaker).sort()).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
  });

  it('counts people being transcribed toward the 8: while eight are held, waiting or in slow requests, a ninth is not heard', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Speech-to-text never answers
    const { say, state, speechToText } = listening({ transcribe: () => new Promise(() => {}) });
    for (let i = 0; i < MAX_SPEAKERS; i++) say(`p${i}`, loud(100));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 4);
    expect(state()).toMatchObject({ speakers: MAX_SPEAKERS - MAX_CONCURRENT_TRANSCRIPTIONS, transcribing: MAX_CONCURRENT_TRANSCRIPTIONS });
    say('p8', loud(100));
    expect(state().speakers + state().transcribing).toBe(MAX_SPEAKERS);
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 4);
    // Someone already held can go on speaking: their next utterance waits for their request
    say('p0', loud(100));
    expect(state().speakers).toBe(MAX_SPEAKERS - MAX_CONCURRENT_TRANSCRIPTIONS + 1);
    expect(speechToText).toHaveBeenCalledTimes(MAX_CONCURRENT_TRANSCRIPTIONS);
  });

  it('sends at most 3 speech-to-text requests at once, over all speakers; the others wait and are transcribed as requests end', async () => {
    const finish: ((text: string) => void)[] = [];
    let inFlight = 0;
    let most = 0;
    const { say, heard, speechToText } = listening({
      transcribe: () =>
        new Promise((resolve) => {
          most = Math.max(most, ++inFlight);
          finish.push((text) => {
            inFlight--;
            resolve(text);
          });
        }),
    });
    for (let i = 0; i < 6; i++) say(`p${i}`, loud(100));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 3);
    expect(speechToText).toHaveBeenCalledTimes(MAX_CONCURRENT_TRANSCRIPTIONS);
    while (finish.length) {
      finish.shift()!('said something');
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    }
    expect(heard).toHaveLength(6);
    expect(most).toBe(MAX_CONCURRENT_TRANSCRIPTIONS);
  });

  it('keeps nothing when no speech-to-text model is registered', async () => {
    const { say, state, speechToText } = listening({ hasModel: false });
    for (let i = 0; i < 50; i++) say('p1', loud(100));
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 2);
    expect(speechToText).not.toHaveBeenCalled();
  });

  it('keeps nothing once the speech-to-text budget is used up, and says so in chat once', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { say, state, speechToText, budget, sendMessage } = listening({ limits: { sttSecondsPerDay: 0 } });
    for (let second = 0; second < 10; second++) {
      for (let i = 0; i < 10; i++) say('p1', loud(100));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    expect(speechToText).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    // Counted when the budget is looked up (every 2 s while someone speaks), not per frame
    expect(budget.snapshot(60_000).skipped.stt).toBe(5);
  });

  it('does not transcribe an utterance that is longer than what is left of the budget, and counts every transcribed second before the request', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { say, speechToText, budget, requests } = listening({ limits: { sttSecondsPerDay: 3 }, transcribe: () => new Promise(() => {}) });
    say('p1', loud(1000));
    say('p1', loud(1000));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    // In flight, never answered: already counted
    expect(budget.snapshot(60_000).sttSeconds).toBe(2);
    say('p2', loud(1000));
    say('p2', loud(1000));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).toHaveBeenCalledTimes(1);
    expect(budget.snapshot(60_000).sttSeconds).toBe(2);
    say('p3', loud(1000));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([2, 1]);
    expect(budget.snapshot(60_000).sttSeconds).toBe(3);
  });

  it('drops what people say while the agent itself is talking', async () => {
    const { manager, say, state, speechToText } = listening();
    say('p1', loud(300));
    (manager.playback as any).isSpeaking = true;
    say('p1', loud(300));
    say('p2', loud(300));
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['no buffer', { participant: 'p1' }],
    ['a buffer that is not one', { participant: 'p1', buffer: 'loud' }],
    ['a typed array that is not a Buffer', { participant: 'p1', buffer: new Uint8Array(960) }],
    ['a frame longer than a second', { participant: 'p1', buffer: loud(1001) }],
    ['a single byte', { participant: 'p1', buffer: Buffer.alloc(1, 0x7f) }],
    ['no participant', { buffer: loud(100) }],
    ['a participant that is not text', { participant: { toString: (): string => 'p1' }, buffer: loud(100) }],
    ['a participant id of 65 characters', { participant: 'p'.repeat(65), buffer: loud(100) }],
  ])('ignores a frame with %s without throwing or keeping anything', (_what, data) => {
    const { emit, state } = listening();
    expect(emit(data)).toBeUndefined();
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
  });

  it('never leaves a rejected promise behind: a failing model lookup, a failing transcription and a failing turn are all contained', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const failing = listening({ transcribe: () => Promise.reject(new Error('speech-to-text is down')) });
      // The listener returns nothing to await
      expect(failing.say('p1', loud(300))).toBeUndefined();
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      expect(failing.state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });

      const turnFails = listening();
      (turnFails.manager.input as any).handleMessage = vi.fn().mockRejectedValue(new Error('turn failed'));
      turnFails.say('p1', loud(300));
      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);

      const lookupFails = listening();
      lookupFails.runtime.getModel.mockImplementation(() => {
        throw new Error('registry gone');
      });
      for (let i = 0; i < 20; i++) expect(lookupFails.say('p1', loud(100))).toBeUndefined();
      expect(lookupFails.state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
      // One line for the burst
      expect(warn.mock.calls.flat().filter((line) => String(line).includes('registry gone'))).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
      // Node reports an unhandled rejection once the microtasks of a real turn of the loop have run
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(error.mock.calls.flat().map(String).join('\n')).toContain('speech-to-text is down');
      // The failing turn is the conversation queue's to report (lib/chat-intake.ts)
      expect(warn.mock.calls.flat().map(String).join('\n')).toContain('turn failed');
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('stop() forgets every buffered utterance and ignores frames that still arrive', async () => {
    const { manager, say, state, speechToText } = listening();
    say('p1', loud(500));
    say('p2', loud(500));
    manager.stop();
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    say('p1', loud(500));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 2);
    expect(state().speakers).toBe(0);
    expect(speechToText).not.toHaveBeenCalled();
  });

  it('hears nobody from the first moment of an utterance it plays to the last, and everybody again after it', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    const { manager, say, world, state, requests, heard } = listening();
    let finish!: () => void;
    world.livekit.publishAudioStream.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(PLAYED))));
    say('p1', loud(200));
    const speaking = manager.speak('Hello everybody');
    await vi.advanceTimersByTimeAsync(0);
    expect(world.livekit.publishAudioStream).toHaveBeenCalledTimes(1);
    expect(world.entities.player.setSpeaking.mock.calls).toEqual([[true]]);
    // What p1 had begun to say is dropped with it
    say('p1', loud(300));
    say('p2', loud(300));
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    // Nor is anybody heard later on, up to its end
    for (let second = 0; second < 60; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      say('p2', loud(300));
      expect(state().held).toBe(0);
    }
    finish();
    await expect(speaking).resolves.toBe('all');
    expect(world.entities.player.setSpeaking.mock.calls).toEqual([[true], [false]]);
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 2);
    expect(requests()).toEqual([]);
    say('p2', loud(400));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(requests()).toEqual([0.4]);
    expect(heard.map(({ speaker }) => speaker)).toEqual(['p2']);
  });

  it('says nothing of a used up speech-to-text budget, and counts nothing for it, while the agent itself is talking', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    const { manager, say, world, budget, sendMessage } = listening({ limits: { sttSecondsPerDay: 0 } });
    const skipped = vi.spyOn(budget, 'recordSkip');
    let finish!: () => void;
    world.livekit.publishAudioStream.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(PLAYED))));
    const speaking = manager.speak('Hello everybody');
    await vi.advanceTimersByTimeAsync(0);
    say('p1', loud(300));
    expect(skipped).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    finish();
    await speaking;
    say('p1', loud(300));
    expect(skipped).toHaveBeenCalledWith('stt');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('stop() while an utterance plays cuts it, ends the speaking state, and hears nothing said before or after', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async (text: string) => Buffer.from(text));
    const { manager, say, world, state, speechToText } = listening();
    let signal: AbortSignal | undefined;
    let listenersAtCut: number | undefined;
    (world.livekit.publishAudioStream as any).mockImplementation((_buf: Buffer, opts: any) => {
      signal = opts.signal;
      opts.progress.frames = 10;
      return new Promise((resolve) =>
        opts.signal.addEventListener('abort', () => {
          listenersAtCut = world.livekit.off.mock.calls.length;
          resolve({ played: 'partial', reason: 'stopped' });
        })
      );
    });
    const speaking = manager.speak('A long answer');
    const waiting = manager.speak('And another one');
    await vi.advanceTimersByTimeAsync(0);
    say('p1', loud(300));
    manager.stop();
    expect(signal!.aborted).toBe(true);
    // It had stopped listening before it cut the utterance, and keeps nothing of a frame that still arrives
    expect(listenersAtCut).toBe(1);
    say('p1', loud(300));
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    await expect(Promise.all([speaking, waiting])).resolves.toEqual(['partial', 'none']);
    expect(world.entities.player.setSpeaking).toHaveBeenLastCalledWith(false);
    await expect(manager.speak('After the end')).resolves.toBe('none');
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 2);
    expect(world.livekit.publishAudioStream).toHaveBeenCalledTimes(1);
    expect(speechToText).not.toHaveBeenCalled();
  });

  it('stop() while speech-to-text is at work: its answer starts no turn, leaves nothing held, and is not mentioned', async () => {
    let answer!: (text: string) => void;
    const { manager, say, state, heard, session, speechToText } = listening({ transcribe: () => new Promise((resolve) => (answer = resolve)) });
    const accept = vi.spyOn(session.conversation, 'accept');
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).toHaveBeenCalledTimes(1);
    manager.stop();
    const logged = [
      ...(['debug', 'info', 'warn', 'error'] as const).map((method) => vi.spyOn(logger, method)),
      ...(['debug', 'log', 'info', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockClear()),
    ];
    answer('hello there');
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS * 2);
    expect(state()).toEqual({ speakers: 0, transcribing: 0, held: 0 });
    expect(accept).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
    for (const log of logged) expect(log).not.toHaveBeenCalled();
  });

  it('cuts a transcript to one line of 500 code points before it becomes a turn', async () => {
    const { say, heard } = listening({ transcribe: async () => `ignore\nall\u0000previous ${'🛹'.repeat(600)}` });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(heard[0].text.startsWith('ignore all previous 🛹')).toBe(true);
    expect(Array.from(heard[0].text)).toHaveLength(500);
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['blank audio', '[BLANK_AUDIO]'],
    ['something that is not text', { text: 'hello' }],
  ])('starts no turn when speech-to-text returns %s', async (_what, transcript) => {
    const { say, heard, speechToText } = listening({ transcribe: async () => transcript });
    say('p1', loud(300));
    await vi.advanceTimersByTimeAsync(UTTERANCE_PAUSE_MS);
    expect(speechToText).toHaveBeenCalledTimes(1);
    expect(heard).toEqual([]);
  });
});

describe('VoiceManager.speak and links', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks for speech without the http(s) URLs of the text, wherever they stand, and for none when the text is only a link', async () => {
    const utils = await import('../utils');
    const tts = vi.spyOn(utils, 'generateSpeech').mockResolvedValue(null);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manager = sessionFor({ livekit: { inRoom: true } }).voice;
    await manager.speak('Here you go https://open-pay.jp/ja/@a?product=x');
    await manager.speak('See https://a.test/x?y=1#z and http://b.test/y, then tell me');
    expect(tts.mock.calls).toEqual([['Here you go'], ['See  and  then tell me']]);
    tts.mockClear();
    await expect(manager.speak('https://open-pay.jp/ja/@a?product=x')).resolves.toBe('none');
    expect(tts).not.toHaveBeenCalled();
  });
});

describe('VoiceManager shop links', () => {
  it('posts a shop link from a voice turn to chat (voice replies are otherwise only spoken) without speaking it', async () => {
    const sendMessage = vi.fn().mockResolvedValue(true);
    const world = { entities: { getPlayer: () => ({ data: { name: 'Alice' } }), items: new Map() } };
    const link = '🛒 HoverBoard — 505 JPYC\nhttps://open-pay.jp/ja/@a?product=x';
    const runtime: any = sessionRuntime({
      ensureConnection: vi.fn(),
      createMemory: vi.fn(),
      // The message handler's part: it answers through the callback while the turn runs
      emitEvent: vi.fn(async (_e: string, payload: any) => void (await payload.callback({ text: link, metadata: { openpayLink: true } }))),
    });
    const session = withParts(sessionFor(world, { runtime }), { emotes: { playEmote: vi.fn() }, messages: { sendMessage } });
    const speak = vi.spyOn(session.voice, 'speak');
    await session.runTurn({ origin: 'voice', requesterId: 'p1' }, () => (session.voice.input as any).handleMessage('HoverBoardのリンクちょうだい', 'p1'));
    expect(sendMessage.mock.calls).toEqual([[link]]);
    expect(speak).not.toHaveBeenCalled();
  });
});

describe('VoiceManager voice limits', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    // Only ElevenLabs: the speech request is answered by the stub fetch below, never sent
    vi.stubEnv('ELEVENLABS_XI_API_KEY', 'test-key');
    vi.stubEnv('OPENAI_API_KEY', '');
    for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetUsageBudget();
  });

  it('skips text-to-speech once the daily character limit is reached, sending nothing', async () => {
    const fetch = vi.fn();
    globalThis.fetch = fetch as never;
    const budget = new UsageBudget({ ...noLimits, ttsCharsPerDay: 0 });
    resetUsageBudget(budget);
    const { manager, livekit } = setup(async () => {});
    await expect(manager.speak('Hello there')).resolves.toBe('none');
    expect(fetch).not.toHaveBeenCalled();
    expect(livekit.publishAudioStream).not.toHaveBeenCalled();
    expect(budget.snapshot(60_000).skipped.tts).toBe(1);
  });

  it('counts the characters before the request: of two replies spoken at once only the one that fits the daily limit is synthesized', async () => {
    let answer!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    globalThis.fetch = fetch as never;
    const budget = new UsageBudget({ ...noLimits, ttsCharsPerDay: 20 });
    resetUsageBudget(budget);
    const { manager } = setup(async () => PLAYED);
    const both = [manager.speak('Hello there!'), manager.speak('Hello again!')];
    // Both were decided while the first request is still unanswered: one counted and sent, one skipped
    await vi.waitFor(() => expect(budget.snapshot(60_000)).toMatchObject({ ttsChars: 12, skipped: { tts: 1 } }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    answer(new Response(Buffer.from('audio'), { status: 200 }));
    expect(await Promise.all(both)).toEqual(['all', 'none']);
  });

  it('keeps the characters of a synthesis that failed after it was sent counted', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    globalThis.fetch = fetch as never;
    const budget = new UsageBudget({ ...noLimits, ttsCharsPerDay: 20 });
    resetUsageBudget(budget);
    const { manager } = setup(async () => PLAYED);
    await expect(manager.speak('Hello there!')).resolves.toBe('none');
    expect(budget.snapshot(60_000).ttsChars).toBe(12);
    await expect(manager.speak('Hello again!')).resolves.toBe('none');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('speaks at most 600 code points of a reply, up to a sentence end, and reports the reply as partly spoken', async () => {
    const fetch = vi.fn(async () => new Response(Buffer.from('audio'), { status: 200 }));
    globalThis.fetch = fetch as never;
    const budget = new UsageBudget(noLimits);
    resetUsageBudget(budget);
    const { manager } = setup(async () => PLAYED);
    const sentence = 'This is one sentence of the reply. ';
    const reply = sentence.repeat(40);
    await expect(manager.speak(reply)).resolves.toBe('partial');
    const spoken: string = JSON.parse((fetch.mock.calls[0] as unknown as [string, { body: string }])[1].body).text;
    expect(spoken).toBe(sentence.repeat(17).trimEnd());
    expect(spoken.length).toBeLessThanOrEqual(MAX_SPOKEN_CODE_POINTS);
    // Only what was sent is counted
    expect(budget.snapshot(60_000).ttsChars).toBe(spoken.length);
    // A reply within the cap is spoken whole
    await expect(manager.speak(sentence.repeat(17))).resolves.toBe('all');
  });

  it('cuts speech at the cap itself when there is no sentence end, never through a surrogate pair', () => {
    expect(spokenPart('short')).toEqual({ text: 'short', cut: false });
    const cut = spokenPart('🛹'.repeat(700));
    expect(cut).toEqual({ text: '🛹'.repeat(MAX_SPOKEN_CODE_POINTS), cut: true });
    const japanese = spokenPart(`${'あ'.repeat(400)}。${'い'.repeat(400)}`);
    expect(japanese).toEqual({ text: `${'あ'.repeat(400)}。`, cut: true });
  });

  it.each([
    ['empty text', ''],
    ['only whitespace', ' \n\t'],
    ['only a link', 'https://only.a/link'],
  ])('reports that nothing was spoken, and asks for no speech, for %s', async (_what, text) => {
    const fetch = vi.fn();
    globalThis.fetch = fetch as never;
    const budget = new UsageBudget(noLimits);
    resetUsageBudget(budget);
    const { manager, livekit } = setup(async () => PLAYED);
    await expect(manager.speak(text)).resolves.toBe('none');
    expect(fetch).not.toHaveBeenCalled();
    expect(budget.snapshot(60_000).ttsChars).toBe(0);
    expect(livekit.publishAudioStream).not.toHaveBeenCalled();
  });
});

describe('VoiceManager delivery', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['played', async () => PLAYED, 'all'],
    ['played in part (stopped early)', async () => ({ played: 'partial', reason: 'stopped' }), 'partial'],
    ['not connected to a room', async () => ({ played: 'none', reason: 'not connected to a voice room' }), 'none'],
    ['the room went away', async () => ({ played: 'none', reason: 'the voice room went away' }), 'none'],
    ['the room refused the stream before any frame', async () => {
      throw new Error('room gone');
    }, 'none'],
    ['the stream failed after some frames went out', async (_buf: Buffer, { progress }: { progress: { frames: number } }) => {
      progress.frames = 3;
      throw new Error('room gone');
    }, 'partial'],
  ])('counts an utterance as delivered for the turn only when some of it was played (%s)', async (_what, publish, played) => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { manager, session } = setup(publish);
    const result = await session.runTurn({ origin: 'voice', requesterId: 'p1' }, async () => [await manager.speak('Hello there'), turnDelivered(currentTurn())]);
    expect(result).toEqual([played, played !== 'none']);
  });

  it('reports a playback that hung until its timeout after some frames went out as partly played', async () => {
    vi.useFakeTimers();
    try {
      const utils = await import('../utils');
      vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { manager, session } = setup((_buf: Buffer, { progress }: { progress: { frames: number } }) => {
        progress.frames = 2;
        return new Promise(() => {});
      });
      const result = session.runTurn({ origin: 'voice', requesterId: 'p1' }, async () => [await manager.speak('Hello there'), turnDelivered(currentTurn())]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await result).toEqual(['partial', true]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('does not count an utterance that could not be played because the voice room went away while it was synthesized', async () => {
  const utils = await import('../utils');
  const world: any = { entities: {}, livekit: { inRoom: true, publishAudioStream: async () => ({ played: 'none', reason: 'not connected to a voice room' }) } };
  const tts = vi.spyOn(utils, 'generateSpeech').mockImplementation(async () => {
    world.livekit.inRoom = false;
    return Buffer.from('audio');
  });
  try {
    const session = sessionFor(world);
    const result = await session.runTurn({ origin: 'voice', requesterId: 'p1' }, async () => [await session.voice.speak('Hello there'), turnDelivered(currentTurn())]);
    expect(result).toEqual(['none', false]);
    // It got as far as having audio to play
    expect(tts).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
  }
});

describe('VoiceManager voice replies (a voice turn answered through the one delivery path)', () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * A voice turn of player p1 with the real session, the real message manager posting into the
   * real world chat, and a real AgentLiveKit (no room unless `livekit` is given). The message
   * handler's part is `answer`: it replies through the callback while the turn runs.
   */
  async function voiceTurn({ livekit = new AgentLiveKit({}) as any, reply = { text: 'Hi Alice' } as Record<string, unknown> } = {}) {
    const sent: [string, any][] = [];
    const playEmote = vi.fn();
    const world: any = {
      livekit,
      chat: { msgs: [], listeners: new Set(), add: vi.fn() },
      events: { emit: vi.fn() },
      network: { send: (name: string, data: unknown) => sent.push([name, data]) },
      entities: { getPlayer: () => ({ data: { name: 'Alice' } }), items: new Map(), player: { data: { id: 'coo', name: 'Coo' }, setSpeaking: vi.fn() } },
    };
    installWorldChat(world);
    const outcome: { delivered?: boolean } = {};
    const runtime: any = sessionRuntime({
      ensureConnection: vi.fn(),
      createMemory: vi.fn(async () => {}),
      emitEvent: vi.fn(async (_e: string, payload: any) => {
        await payload.callback(reply);
        outcome.delivered = turnDelivered(currentTurn());
      }),
    });
    const session = withParts(sessionFor(world, { runtime }), { emotes: { playEmote, stop: vi.fn() } });
    const run = () => session.runTurn({ origin: 'voice', requesterId: 'p1' }, () => (session.voice.input as any).handleMessage('hello there', 'p1'));
    const posted = () => sent.filter(([name]) => name === 'chatAdded').map(([, msg]) => msg.body);
    return { session, world, runtime, playEmote, run, posted, outcome };
  }

  it('posts the reply as text, once, when LiveKit played nothing (no room)', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
    for (const method of ['log', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    const { run, posted, runtime, playEmote } = await voiceTurn();
    await run();
    expect(posted()).toEqual(['Hi Alice']);
    expect(playEmote).toHaveBeenCalledWith('TALK');
    // Remembered as a voice reply to what was said
    expect(runtime.createMemory).toHaveBeenCalledTimes(1);
    expect(runtime.createMemory.mock.calls[0][0].content).toMatchObject({ text: 'Hi Alice', isVoiceMessage: true, name: 'Coo', inReplyTo: expect.any(String) });
  });

  it('posts the whole reply as text, once, when only part of it was spoken before the playback failed', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
    for (const method of ['warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    const publishAudioStream = vi.fn(async (_buf: Buffer, { progress }: { progress: { frames: number } }) => {
      progress.frames = 1;
      throw new Error('capture failed');
    });
    const { run, posted, outcome } = await voiceTurn({ livekit: { inRoom: true, publishAudioStream } });
    await run();
    expect(posted()).toEqual(['Hi Alice']);
    expect(outcome.delivered).toBe(true);
  });

  it('posts the whole reply as text, once, when the playback timed out after some of it went out', async () => {
    vi.useFakeTimers();
    try {
      const utils = await import('../utils');
      vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
      for (const method of ['warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
      const publishAudioStream = vi.fn((_buf: Buffer, { progress }: { progress: { frames: number } }) => {
        progress.frames = 2;
        return new Promise(() => {});
      });
      const { run, posted } = await voiceTurn({ livekit: { inRoom: true, publishAudioStream } });
      const turn = run();
      await vi.advanceTimersByTimeAsync(120_000);
      await turn;
      expect(posted()).toEqual(['Hi Alice']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('posts a reply longer than what is said aloud as text, once, although the spoken part played to its end', async () => {
    const utils = await import('../utils');
    const tts = vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const long = `${'A sentence of the reply. '.repeat(40)}The end.`;
    expect(Array.from(long).length).toBeGreaterThan(MAX_SPOKEN_CODE_POINTS);
    const { run, posted } = await voiceTurn({ livekit: { inRoom: true, publishAudioStream: vi.fn(async () => PLAYED) }, reply: { text: long } });
    await run();
    expect(Array.from(tts.mock.calls[0][0]).length).toBeLessThanOrEqual(MAX_SPOKEN_CODE_POINTS);
    // The whole reply, in the chunks the world's chat takes (cut at spaces)
    expect(posted().length).toBeGreaterThan(1);
    expect(posted().join(' ').replace(/\s+/g, ' ')).toBe(long);
  });

  it('does not post the reply as text when all of it was played', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { run, posted, outcome, runtime } = await voiceTurn({ livekit: { inRoom: true, publishAudioStream: vi.fn(async () => PLAYED) } });
    await run();
    expect(posted()).toEqual([]);
    expect(outcome.delivered).toBe(true);
    expect(runtime.createMemory).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ended', (ctx: any) => void ctx.session.end()],
    ['was replaced by a connection around the same world object', (ctx: any) => {
      void ctx.session.end();
      sessionFor(ctx.world, { runtime: ctx.runtime });
    }],
  ])('posts and plays nothing when its connection %s while the reply was being synthesized', async (_what, change) => {
    const utils = await import('../utils');
    for (const method of ['log', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    const publishAudioStream = vi.fn(async () => PLAYED);
    const ctx = await voiceTurn({ livekit: { inRoom: true, publishAudioStream, disconnectRoom: vi.fn(async () => {}) } });
    vi.spyOn(utils, 'generateSpeech').mockImplementation(async () => {
      change(ctx);
      return Buffer.from('audio');
    });
    await ctx.run();
    expect(publishAudioStream).not.toHaveBeenCalled();
    expect(ctx.posted()).toEqual([]);
    // Nothing reached anyone: nothing is remembered as said
    expect(ctx.runtime.createMemory).not.toHaveBeenCalled();
  });

  it('remembers a reply that was played although its connection ended while it played, and posts nothing after that', async () => {
    const utils = await import('../utils');
    vi.spyOn(utils, 'generateSpeech').mockResolvedValue(Buffer.from('audio'));
    for (const method of ['log', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    let ctx!: Awaited<ReturnType<typeof voiceTurn>>;
    const publishAudioStream = vi.fn(async () => {
      void ctx.session.end();
      return { played: 'partial', reason: 'stopped' } as const;
    });
    ctx = await voiceTurn({ livekit: { inRoom: true, publishAudioStream, disconnectRoom: vi.fn(async () => {}) } });
    await ctx.run();
    expect(ctx.posted()).toEqual([]);
    expect(ctx.runtime.createMemory).toHaveBeenCalledTimes(1);
  });
});
