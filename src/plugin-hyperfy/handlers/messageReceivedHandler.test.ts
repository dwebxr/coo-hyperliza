import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelType, logger } from '@elizaos/core';
import Anthropic from '@anthropic-ai/sdk';
import * as THREE from 'three';
import { messageReceivedHandler } from './messageReceivedHandler';
import { AiBudgetExceededError, UsageBudget, resetUsageBudget } from '../../usage-budget';
import { AnthropicRefusalError } from '../../anthropic-models';
import { installWorldChat } from '../lib/world-chat';
import { connectedService, createRuntime } from '../test-support/core-runtime';
import { serviceFor, sessionFor, withParts } from '../test-support/session';
import type { ConnectionSession } from '../session/connection-session';
import { hyperfyEventType, hyperfyEvents } from '../events';
import { cooWorldSnapshot } from '../test-support/world-packets';
import { inChatTurn, inTurn, worldFromSnapshot } from '../test-support/turns';
import { currentTurn, noteDelivered } from '../lib/turn-context';

function setup({ embeddingModel, embeddingError }: { embeddingModel: boolean; embeddingError?: Error }) {
  const runtime: any = {
    agentId: '00000000-0000-0000-0000-0000000000aa',
    character: { name: 'Coo', system: '' },
    emitEvent: vi.fn().mockResolvedValue(undefined),
    getModel: vi.fn((type: string) => (type === ModelType.TEXT_EMBEDDING && embeddingModel ? () => [] : undefined)),
    addEmbeddingToMemory: vi.fn(() => (embeddingError ? Promise.reject(embeddingError) : Promise.resolve())),
    createMemory: vi.fn().mockResolvedValue(undefined),
    getParticipantUserState: vi.fn().mockResolvedValue(null),
    composeState: vi.fn().mockResolvedValue({ values: {}, data: {}, text: '' }),
    useModel: vi.fn().mockResolvedValue('<response><thought>hi</thought><actions>REPLY</actions><text>Hello!</text></response>'),
    processActions: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(undefined),
  };
  const message: any = {
    id: '00000000-0000-0000-0000-000000000001',
    entityId: '00000000-0000-0000-0000-0000000000bb',
    roomId: '00000000-0000-0000-0000-0000000000cc',
    // directly addressed, so the handler goes straight to the reply
    content: { text: 'Coo, hello', metadata: { directlyAddressed: true } },
  };
  return { runtime, message };
}

describe('messageReceivedHandler reply fields', () => {
  it('passes extra reply tags such as <productId> through to the actions', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    runtime.useModel.mockResolvedValue(
      '<response><thought>sell</thought><actions>REPLY,OPENPAY_SHARE_PRODUCT</actions><text>Here!</text><productId>h_board</productId></response>'
    );
    await messageReceivedHandler({ runtime, message, callback: vi.fn() } as any);
    const responses = runtime.processActions.mock.calls[0][1];
    expect(responses[0].content.productId).toBe('h_board');
    expect(responses[0].content.actions).toEqual(['REPLY', 'OPENPAY_SHARE_PRODUCT']);
  });

  it('drops blank action names (core would run its first registered action for "")', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    runtime.useModel.mockResolvedValue('<response><thought>t</thought><actions>REPLY, ,HYPERFY_GOTO_ENTITY,</actions><text>Hi</text></response>');
    await messageReceivedHandler({ runtime, message, callback: vi.fn() } as any);
    expect(runtime.processActions.mock.calls[0][1][0].content.actions).toEqual(['REPLY', 'HYPERFY_GOTO_ENTITY']);
  });
});

describe('messageReceivedHandler and a turn that may no longer act', () => {
  it("runs none of the plan when the model's answer comes back after the turn was cancelled, and answers nothing", async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const slot = new AbortController();
    runtime.useModel.mockImplementation(async () => {
      // The turn's slot runs out while Claude is asked
      slot.abort();
      return '<response><thought>t</thought><actions>REPLY,HYPERFY_GOTO_ENTITY</actions><text>On my way!</text></response>';
    });
    const callback = vi.fn();
    await inTurn({ origin: 'chat', world: {}, requesterId: 'p1', cancel: slot.signal }, () => messageReceivedHandler({ runtime, message, callback } as any));
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    expect(runtime.processActions).not.toHaveBeenCalled();
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it('cancels the turn a newer message of the same room took the place of, so that nothing it started goes on', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    let finishFirst!: (answer: string) => void;
    const answer = '<response><thought>t</thought><actions>REPLY</actions><text>Hello!</text></response>';
    runtime.useModel.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve))).mockResolvedValue(answer);
    let older: ReturnType<typeof currentTurn>;
    const first = inTurn({ origin: 'chat', world: {}, requesterId: 'p1' }, async () => {
      older = currentTurn();
      await messageReceivedHandler({ runtime, message, callback: vi.fn() } as any);
    });
    await vi.waitFor(() => expect(runtime.useModel).toHaveBeenCalledTimes(1));
    // A second message in the same room is handled while the first still waits for its answer
    await inTurn({ origin: 'chat', world: {}, requesterId: 'p2' }, () => messageReceivedHandler({ runtime, message: { ...message, id: '00000000-0000-0000-0000-000000000002' }, callback: vi.fn() } as any));
    expect(runtime.processActions).toHaveBeenCalledTimes(1);
    finishFirst(answer);
    await first;
    expect(runtime.processActions).toHaveBeenCalledTimes(1);
    expect(older!.live).toBe(false);
    expect(() => older!.assertLive()).toThrow('a newer message took its place');
  });

  it('cancels it also when the model then says not to answer: no decision to ignore is recorded for it', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    // Said to nobody in particular, so the model is asked whether to answer
    message.content = { text: 'nice weather' };
    let finishFirst!: (answer: string) => void;
    const ignore = '<response><action>IGNORE</action></response>';
    runtime.useModel.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve))).mockResolvedValue(ignore);
    const [olderSaid, newerSaid] = [vi.fn(), vi.fn()];
    let older: ReturnType<typeof currentTurn>;
    const first = inTurn({ origin: 'chat', world: {}, requesterId: 'p1' }, async () => {
      older = currentTurn();
      await messageReceivedHandler({ runtime, message, callback: olderSaid } as any);
    });
    await vi.waitFor(() => expect(runtime.useModel).toHaveBeenCalledTimes(1));
    await inTurn({ origin: 'chat', world: {}, requesterId: 'p2' }, () => messageReceivedHandler({ runtime, message: { ...message, id: '00000000-0000-0000-0000-000000000002' }, callback: newerSaid } as any));
    expect(newerSaid.mock.calls).toEqual([[expect.objectContaining({ actions: ['IGNORE'], simple: true })]]);
    finishFirst(ignore);
    await first;
    expect(olderSaid).not.toHaveBeenCalled();
    expect(() => older!.assertLive()).toThrow('a newer message took its place');
  });
});

describe('messageReceivedHandler tells core of a run', () => {
  const RUN = expect.stringMatching(/^[0-9a-f-]{36}$/);
  const shared = (runtime: any, message: any) => ({ runtime, runId: RUN, messageId: message.id, roomId: message.roomId, entityId: message.entityId, startTime: expect.any(Number), source: 'messageHandler' });
  const ended = { endTime: expect.any(Number), duration: expect.any(Number) };

  it.each([
    ['a turn that answered', () => {}, { status: 'completed' }, 1],
    ['a message in a muted room', (runtime: any) => runtime.getParticipantUserState.mockResolvedValue('MUTED'), { status: 'completed' }, 0],
    ['a turn that failed', (runtime: any) => runtime.composeState.mockRejectedValue(new Error('no state')), { status: 'error', error: 'no state' }, 0],
  ] as const)('once when it starts and once when it ended: %s', async (_what, arrange, end, plansRun) => {
    const { runtime, message } = setup({ embeddingModel: false });
    // Not by name: a muted room answers to that
    message.content.text = 'hello';
    arrange(runtime);
    // Told last, after the run has ended
    const onComplete = vi.fn(() => expect(runtime.emitEvent).toHaveBeenLastCalledWith('RUN_ENDED', expect.anything()));
    await messageReceivedHandler({ runtime, message, callback: vi.fn(), onComplete } as any);
    expect(runtime.processActions).toHaveBeenCalledTimes(plansRun);
    expect(runtime.emitEvent.mock.calls).toEqual([
      ['RUN_STARTED', { ...shared(runtime, message), status: 'started' }],
      ['RUN_ENDED', { ...shared(runtime, message), ...ended, ...end }],
    ]);
    const [[, started], [, finished]] = runtime.emitEvent.mock.calls;
    expect(finished.runId).toBe(started.runId);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

describe('messageReceivedHandler and the agent\'s own messages', () => {
  it('takes in nothing and answers nothing for a message from the agent itself', async () => {
    const { runtime, message } = setup({ embeddingModel: true });
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message: { ...message, entityId: runtime.agentId }, callback } as any);
    expect(runtime.createMemory).not.toHaveBeenCalled();
    expect(runtime.addEmbeddingToMemory).not.toHaveBeenCalled();
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(runtime.processActions).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    // The same message from a player is answered (control)
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(runtime.createMemory).toHaveBeenCalledWith(message, 'messages');
    expect(runtime.processActions).toHaveBeenCalledTimes(1);
  });
});

describe('messageReceivedHandler says in the log why a turn ended without a reply', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  /** Every line the handler logged at this level, whatever it starts with */
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => call.map(String).join(' '));
  const aboutTheTurn = (spy: { mock: { calls: unknown[][] } }) => lines(spy).filter((line) => line.startsWith('[Bootstrap] Turn '));
  /** The logger from here on: silent, and holding only what is logged after this call */
  const quiet = () => {
    const spy = (level: 'warn' | 'info' | 'error') => {
      const made = vi.spyOn(logger, level).mockImplementation(() => {});
      made.mockClear();
      return made;
    };
    return { warn: spy('warn'), info: spy('info'), error: spy('error') };
  };

  it('logs one line when a provider throws while the state is composed: nothing is asked of the model and nothing is answered', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const log = quiet();
    runtime.composeState.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'name')\nsecond line"));
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(lines(log.warn)).toEqual(["[Bootstrap] Turn handling failed: TypeError: Cannot read properties of undefined (reading 'name') second line"]);
    expect(lines(log.error)).toEqual([]);
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  const PREFIX = '[Bootstrap] Turn handling failed: ';
  /** The handler's log for one turn whose model request ends in `failure` */
  async function turnThatFails(failure: unknown) {
    const { runtime, message } = setup({ embeddingModel: false });
    const log = quiet();
    runtime.useModel.mockRejectedValue(failure);
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(lines(log.error)).toEqual([]);
    expect(runtime.processActions).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    return lines(log.warn);
  }
  const apiError = (status: number, body: unknown, requestId?: string) =>
    Anthropic.APIError.generate(status, body as object, undefined, new Headers(requestId ? { 'request-id': requestId } : {}));

  it("says the model API's answer for an expired key in fixed words, with the request id (the SDK's real error)", async () => {
    const body = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' }, request_id: 'req_body' };
    expect(await turnThatFails(apiError(401, body, 'req_011abc'))).toEqual([
      `${PREFIX}the model API answered 401 (authentication_error): the API key was not accepted (expired, revoked or wrong): ANTHROPIC_API_KEY [request req_011abc]`,
    ]);
  });

  it('says "no credit left" for the reason the API gives for it, without repeating the message', async () => {
    const body = { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. the player said: hunter2' } };
    expect(await turnThatFails(apiError(400, body, 'req_9'))).toEqual([`${PREFIX}the model API answered 400 (invalid_request_error): no credit left on the account [request req_9]`]);
  });

  it('repeats nothing of an API answer as it came: not its message, not a type or a request id that is not shaped like the API\'s', async () => {
    // What a server ANTHROPIC_BASE_URL names could answer: a message that quotes the request and
    // tries to start a log line of its own, fields of its own, a type and a request id of its own
    const quoting = `the player said: my password is hunter2\n[Bootstrap] forged line\r\u2028\u202Eevil\u001b[2K ${'\u{1F600}'.repeat(500)}`;
    const known = { type: 'error', error: { type: 'invalid_request_error', message: quoting, echoed: 'sk-ant-api03-SECRET' }, prompt: 'what the prompt held' };
    expect(await turnThatFails(apiError(400, known, 'r'.repeat(300)))).toEqual([
      `${PREFIX}the model API answered 400 (invalid_request_error): the API refused the request as invalid; its reason is kept by the API under the request id`,
    ]);
    const unknown = { type: 'error', error: { type: 'hunter2 is the password', message: quoting } };
    expect(await turnThatFails(apiError(418, unknown, 'req_ok but not quite'))).toEqual([`${PREFIX}the model API answered 418 (no known error type)`]);
    // (A property every object has is not a type of the API's)
    expect(await turnThatFails(apiError(400, { error: { type: 'constructor', message: quoting } }))).toEqual([`${PREFIX}the model API answered 400 (no known error type)`]);
  });

  it('says an API answer that has no body by its status alone, and a response that was not JSON by its kind alone', async () => {
    expect(await turnThatFails(Anthropic.APIError.generate(502, undefined, 'Bad Gateway <html>upstream body</html>', new Headers()))).toEqual([`${PREFIX}the model API answered 502 (no known error type)`]);
    expect(await turnThatFails(new SyntaxError('Unexpected token \'<\', "<html>the player said hunter2" is not valid JSON'))).toEqual([
      `${PREFIX}SyntaxError (something that was to be read as JSON or code was not)`,
    ]);
  });

  it('says any other failure by its name and message on one line of at most 400 code points, never cut inside a character', async () => {
    expect(await turnThatFails('just a string\nof two lines')).toEqual([`${PREFIX}just a string of two lines`]);
    // Not an API answer just because it has a status (an upload's error has one)
    expect(await turnThatFails(Object.assign(new Error('upload refused'), { status: 413 }))).toEqual([`${PREFIX}upload refused`]);
    const [line, ...more] = await turnThatFails(new RangeError(`x${'\u{1F600}'.repeat(500)}`));
    expect(more).toEqual([]);
    expect(line).toBe(`${PREFIX}RangeError: x${'\u{1F600}'.repeat(400 - 'RangeError: x'.length)}`);
  });

  it('still says something, and goes on to the fallback reply, when the error cannot be read', async () => {
    const unreadable = apiError(400, { error: { type: 'invalid_request_error', message: 'm' } });
    Object.defineProperty(unreadable, 'error', {
      get() {
        throw new Error('trap');
      },
    });
    expect(await turnThatFails(unreadable)).toEqual([`${PREFIX}an error that could not be read`]);
    // The fallback after the line: the budget's own error is said, and answered without a model call
    const { runtime, message } = setup({ embeddingModel: false });
    const log = quiet();
    runtime.useModel.mockRejectedValue(new AiBudgetExceededError('AI_MAX_CALLS_PER_HOUR=1'));
    const callback = vi.fn().mockResolvedValue([]);
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(lines(log.warn).filter((line) => line.startsWith(PREFIX))).toHaveLength(1);
    expect(lines(log.error)).toEqual([]);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('says a cancelled turn at info, not as a failure, and says nothing for the agent\'s own message or a turn that went well', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const log = quiet();
    // Went well
    await messageReceivedHandler({ runtime, message, callback: vi.fn() } as any);
    // The agent's own message
    await messageReceivedHandler({ runtime, message: { ...message, entityId: runtime.agentId }, callback: vi.fn() } as any);
    expect(lines(log.warn)).toEqual([]);
    expect(aboutTheTurn(log.info)).toEqual([]);
    // The turn's slot runs out while Claude is asked
    const slot = new AbortController();
    runtime.useModel.mockImplementation(async () => {
      slot.abort();
      return '<response><thought>t</thought><actions>REPLY</actions><text>Hello!</text></response>';
    });
    await inTurn({ origin: 'chat', world: {}, requesterId: 'p1', cancel: slot.signal }, () => messageReceivedHandler({ runtime, message, callback: vi.fn() } as any));
    expect(lines(log.warn)).toEqual([]);
    expect(aboutTheTurn(log.info)).toHaveLength(1);
    expect(aboutTheTurn(log.info)[0]).toMatch(/^\[Bootstrap\] Turn cancelled: /);
    expect(lines(log.error)).toEqual([]);
  });
});

describe('messageReceivedHandler embeddings', () => {
  /** The message was saved, and the model's reply was handed to core's processActions (a stand-in here) with the platform callback */
  function expectReplyPlanned(runtime: any, message: any, callback: unknown) {
    expect(runtime.createMemory).toHaveBeenCalledWith(message, 'messages');
    expect(runtime.processActions).toHaveBeenCalledTimes(1);
    const [incoming, responses, , handedCallback] = runtime.processActions.mock.calls[0];
    expect(incoming).toBe(message);
    expect(responses).toHaveLength(1);
    expect(responses[0].content).toMatchObject({ thought: 'hi', text: 'Hello!', actions: ['REPLY'] });
    expect(handedCallback).toBe(callback);
  }

  it('saves the message and hands the reply to processActions without trying to embed when no embedding model is registered', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(runtime.addEmbeddingToMemory).not.toHaveBeenCalled();
    expectReplyPlanned(runtime, message, callback);
  });

  it('saves the message and hands the reply to processActions when the embedding provider fails (e.g. out of API credits)', async () => {
    const { runtime, message } = setup({ embeddingModel: true, embeddingError: new Error('401 Unauthorized') });
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(runtime.addEmbeddingToMemory).toHaveBeenCalledWith(message);
    expectReplyPlanned(runtime, message, callback);
  });

  it('embeds the message when an embedding model is registered and works', async () => {
    const { runtime, message } = setup({ embeddingModel: true });
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(runtime.addEmbeddingToMemory).toHaveBeenCalledWith(message);
    expectReplyPlanned(runtime, message, callback);
  });
});

describe('messageReceivedHandler cost controls', () => {
  const noLimits = {
    aiCallsPerHour: null,
    aiTokensPerDay: null,
    visionPerHour: null,
    ttsCharsPerDay: null,
    sttSecondsPerDay: null,
    autonomyAiPerHour: null,
    autonomyAiMinIntervalMs: 0,
  };
  afterEach(() => resetUsageBudget());

  function world() {
    const controls = { followEntity: vi.fn().mockResolvedValue('arrived'), teleportToEntity: vi.fn(), stopAllActions: vi.fn() };
    const at = (x: number) => ({ base: { position: { distanceTo: (o: any) => Math.abs(o.x - x), x } } });
    const items = new Map<string, any>([['player-bob', at(5)]]);
    return { controls, entities: { items, player: at(0) } };
  }

  it('carries out "come here" from the speaker without a model call', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const w = world();
    const session = sessionFor(w);
    runtime.getService = vi.fn(() => serviceFor(session));
    message.content = { text: 'Coo, come here!', metadata: { directlyAddressed: true, hyperfyFromId: 'player-bob' } };
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(runtime.useModel).not.toHaveBeenCalled();
    // The walk is tied to what it is for (here, outside a turn, the connection)
    expect(w.controls.followEntity).toHaveBeenCalledWith('player-bob', undefined, { signal: session.signal });
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ text: 'On my way!', actions: ['HYPERFY_GOTO_ENTITY'] }));
  });

  it('"come here" from far away teleports, and says it is on its way only when the teleport was made', async () => {
    for (const [made, answered] of [['arrived', true], ['unreachable', false]] as const) {
      const { runtime, message } = setup({ embeddingModel: false });
      const w = world();
      // Beyond walking distance
      w.entities.items.set('player-bob', { base: { position: { x: 500, distanceTo: (o: any) => Math.abs(o.x - 500) } } });
      w.controls.teleportToEntity.mockReturnValue(made);
      runtime.getService = vi.fn(() => serviceFor(sessionFor(w)));
      message.content = { text: 'Coo, come here!', metadata: { directlyAddressed: true, hyperfyFromId: 'player-bob' } };
      const callback = vi.fn();
      await messageReceivedHandler({ runtime, message, callback } as any);
      expect(w.controls.teleportToEntity).toHaveBeenCalledWith('player-bob');
      expect(w.controls.followEntity).not.toHaveBeenCalled();
      const said = callback.mock.calls.some(([content]) => content.text === 'On my way!');
      expect(said, made).toBe(answered);
      // Not handled as a simple command then: the turn goes on to the model like any other message
      expect(runtime.useModel.mock.calls.length > 0, made).toBe(!answered);
    }
  });

  it('stops on "stop" without a model call; one that already stopped the agent when it arrived is only acknowledged', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const w = world();
    runtime.getService = vi.fn(() => serviceFor(sessionFor(w)));
    const callback = vi.fn();
    message.content = { text: 'Coo, stop!', metadata: { directlyAddressed: true, hyperfyFromId: 'player-bob' } };
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(w.controls.stopAllActions).toHaveBeenCalledTimes(1);
    message.content = { text: 'Coo, stop!', metadata: { directlyAddressed: true, hyperfyFromId: 'player-bob', hyperfyStopTaken: true } };
    await messageReceivedHandler({ runtime, message: { ...message, id: '00000000-0000-0000-0000-000000000003' }, callback } as any);
    expect(w.controls.stopAllActions).toHaveBeenCalledTimes(1);
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(callback.mock.calls.map(([content]) => content.actions)).toEqual([['HYPERFY_STOP_MOVING'], ['HYPERFY_STOP_MOVING']]);
  });

  it('ignores a bare "stop" in a MUTED room, by the rule a stop on arrival also follows (lib/room-state.ts), and takes "Coo, stop"', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const w = world();
    runtime.getService = vi.fn(() => serviceFor(sessionFor(w)));
    runtime.getParticipantUserState = vi.fn().mockResolvedValue('MUTED');
    const callback = vi.fn();
    message.content = { text: 'stop', metadata: { soloPlayer: true, hyperfyFromId: 'player-bob' } };
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect([w.controls.stopAllActions.mock.calls.length, callback.mock.calls.length]).toEqual([0, 0]);
    message.content = { text: 'Coo, stop', metadata: { directlyAddressed: true, hyperfyFromId: 'player-bob' } };
    await messageReceivedHandler({ runtime, message: { ...message, id: '00000000-0000-0000-0000-000000000004' }, callback } as any);
    expect([w.controls.stopAllActions.mock.calls.length, callback.mock.calls.length]).toEqual([1, 1]);
  });

  it('says it cannot find the speaker, and walks nowhere, when they left while "come here" waited for the avatar', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const w = world();
    const session = sessionFor(w);
    runtime.getService = vi.fn(() => serviceFor(session));
    // Something else has the avatar for now
    let done!: () => void;
    const busy = session.withBody(() => new Promise<void>((resolve) => (done = resolve)));
    message.content = { text: 'Coo, come here!', metadata: { directlyAddressed: true, hyperfyFromId: 'player-bob' } };
    const callback = vi.fn();
    const handling = messageReceivedHandler({ runtime, message, callback } as any);
    await new Promise((resolve) => setTimeout(resolve, 10));
    w.entities.items.delete('player-bob');
    done();
    await busy;
    await handling;
    expect(w.controls.followEntity).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ text: "Hmm, I can't find you right now.", actions: ['REPLY'] }));
    expect(runtime.useModel).not.toHaveBeenCalled();
  });

  it('leaves "come here" to the model when it is not addressed to the agent: it neither walks nor answers by itself', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    const w = world();
    runtime.getService = vi.fn(() => serviceFor(sessionFor(w)));
    message.content = { text: 'come here', metadata: { hyperfyFromId: 'player-bob' } };
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    // The should-respond check is asked first
    expect(runtime.useModel.mock.calls[0][0]).toBe(ModelType.TEXT_SMALL);
    expect(runtime.useModel.mock.calls[0][1]).toMatchObject({ purpose: 'should-respond' });
    expect(w.controls.followEntity).not.toHaveBeenCalled();
    expect(w.controls.teleportToEntity).not.toHaveBeenCalled();
    expect(callback.mock.calls.map(([content]) => content.text)).not.toContain('On my way!');
  });

  it('answers without Claude once the budget is used up, and only once per player for a while', async () => {
    resetUsageBudget(new UsageBudget({ ...noLimits, aiCallsPerHour: 0 }));
    const { runtime, message } = setup({ embeddingModel: false });
    message.entityId = '00000000-0000-0000-0000-0000000000dd';
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    await messageReceivedHandler({ runtime, message: { ...message, id: '00000000-0000-0000-0000-000000000002' }, callback } as any);
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0].text).toContain('short break');
  });

  it('stays silent when the budget is used up and the message was not for the agent', async () => {
    resetUsageBudget(new UsageBudget({ ...noLimits, aiCallsPerHour: 0 }));
    const { runtime, message } = setup({ embeddingModel: false });
    message.content = { text: 'hi all', metadata: {} };
    const callback = vi.fn();
    await messageReceivedHandler({ runtime, message, callback } as any);
    expect(callback).not.toHaveBeenCalled();
    expect(runtime.useModel).not.toHaveBeenCalled();
    // The message itself was taken in
    expect(runtime.createMemory).toHaveBeenCalledWith(message, 'messages');
  });

  it('tags the reply call and does not regenerate a reply just because its thought is empty', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    runtime.useModel.mockResolvedValue('<response><actions>REPLY</actions><text>Hi!</text></response>');
    await messageReceivedHandler({ runtime, message, callback: vi.fn() } as any);
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    expect(runtime.useModel.mock.calls[0][1]).toMatchObject({ purpose: 'chat' });
  });

  it('retries an unparseable reply only once', async () => {
    const { runtime, message } = setup({ embeddingModel: false });
    runtime.useModel.mockResolvedValue('not xml at all');
    await messageReceivedHandler({ runtime, message, callback: vi.fn() } as any);
    expect(runtime.useModel).toHaveBeenCalledTimes(2);
  });
});

/*
 * The real handler driving real elizaOS core processActions and the plugin's real actions: what
 * the player gets when an action runs out of budget or the model declines.
 */
const noLimits = {
  aiCallsPerHour: null,
  aiTokensPerDay: null,
  visionPerHour: null,
  ttsCharsPerDay: null,
  sttSecondsPerDay: null,
  autonomyAiPerHour: null,
  autonomyAiMinIntervalMs: 0,
};

describe('messageReceivedHandler answers when an action stops the turn before anything reached the player', () => {
  afterEach(() => {
    resetUsageBudget();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function realTurn(plan: string, models: Record<string, unknown>, service: unknown) {
    const { runtime } = createRuntime({ service, models: { [ModelType.TEXT_LARGE]: plan, ...models } });
    const message: any = {
      id: crypto.randomUUID(),
      entityId: crypto.randomUUID(),
      roomId: crypto.randomUUID(),
      content: { text: 'Coo, use the crate', source: 'hyperfy', metadata: { directlyAddressed: true, hyperfyFromId: 'builder-1' } },
    };
    const callback = vi.fn().mockResolvedValue([]);
    return { runtime, message, callback };
  }
  const budgetError = () => {
    throw new AiBudgetExceededError('AI_MAX_CALLS_PER_HOUR=1');
  };

  it('gives the offline answer when an action-only plan runs out of budget', async () => {
    const world = { controls: { goto: vi.fn() }, actions: {}, entities: { items: new Map() } };
    const { runtime, message, callback } = realTurn('<response><thought>t</thought><actions>HYPERFY_USE_ITEM</actions></response>', { [ModelType.OBJECT_SMALL]: budgetError }, connectedService(world));
    await messageReceivedHandler({ runtime, message, callback });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0].text).toContain('short break');
  });

  it('answers the second request too after an earlier "on a break" notice (the fallback is not throttled)', async () => {
    const world = { controls: { goto: vi.fn() }, actions: {}, entities: { items: new Map() } };
    const { runtime, message, callback } = realTurn('<response><thought>t</thought><actions>HYPERFY_USE_ITEM</actions></response>', { [ModelType.OBJECT_SMALL]: budgetError }, connectedService(world));
    // The budget is used up when the first message arrives: that notice is throttled per player...
    resetUsageBudget(new UsageBudget({ ...noLimits, aiCallsPerHour: 0 }));
    await messageReceivedHandler({ runtime, message, callback });
    // ...and runs out again during the next request's action, which still gets an answer
    resetUsageBudget(new UsageBudget(noLimits));
    await messageReceivedHandler({ runtime, message: { ...message, id: crypto.randomUUID() }, callback });
    expect(callback.mock.calls.map(([content]) => content.text)).toEqual([expect.stringContaining('short break'), expect.stringContaining('short break')]);
  });

  it.each(['before', 'while'])('a turn cancelled %s its "on a break" notice goes out leaves the notice to the next message', async (when) => {
    const { runtime, message, callback } = realTurn('', {}, connectedService({ entities: { items: new Map() } }));
    resetUsageBudget(new UsageBudget({ ...noLimits, aiCallsPerHour: 0 }));
    const slot = new AbortController();
    const remember = runtime.createMemory.bind(runtime);
    vi.spyOn(runtime, 'createMemory').mockImplementationOnce(async (...args: Parameters<typeof remember>) => {
      if (when === 'before') slot.abort();
      return remember(...args);
    });
    const cancelled = vi.fn(async () => (slot.abort(), []));
    await inTurn({ origin: 'voice', world: {}, requesterId: 'p1', cancel: slot.signal }, () => messageReceivedHandler({ runtime, message, callback: cancelled }));
    expect(cancelled).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    // The next message gets it, and the one after that does not: this one was delivered
    for (let i = 0; i < 2; i++) await inTurn({ origin: 'chat', world: {}, requesterId: 'p1' }, () => messageReceivedHandler({ runtime, message: { ...message, id: crypto.randomUUID() }, callback }));
    expect(callback.mock.calls.map(([content]) => content.text)).toEqual([expect.stringContaining('short break')]);
  });

  it('gives the notice to a message handled while the cancelled turn is still held up', async () => {
    const { runtime, message, callback } = realTurn('', {}, connectedService({ entities: { items: new Map() } }));
    resetUsageBudget(new UsageBudget({ ...noLimits, aiCallsPerHour: 0 }));
    const slot = new AbortController();
    let settle!: () => void;
    const heldUp = vi.fn(() => new Promise<never[]>((resolve) => (settle = () => resolve([]))));
    const first = inTurn({ origin: 'voice', world: {}, requesterId: 'p1', cancel: slot.signal }, () => messageReceivedHandler({ runtime, message, callback: heldUp }));
    await vi.waitFor(() => expect(heldUp).toHaveBeenCalledTimes(1));
    slot.abort();
    const next = () => inTurn({ origin: 'chat', world: {}, requesterId: 'p1' }, () => messageReceivedHandler({ runtime, message: { ...message, id: crypto.randomUUID() }, callback }));
    await next();
    expect(callback).toHaveBeenCalledTimes(1);
    // Settling late takes nothing back from the notice that went out since
    settle();
    await first;
    await next();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['after its notice had gone out', () => noteDelivered(), () => {}],
    // As the voice does: noted when the cut playback has returned
    ['while its notice was spoken', () => {}, () => noteDelivered()],
  ])('a turn cancelled %s does not get the player another one', async (_when, before, after) => {
    const { runtime, message, callback } = realTurn('', {}, connectedService({ entities: { items: new Map() } }));
    resetUsageBudget(new UsageBudget({ ...noLimits, aiCallsPerHour: 0 }));
    const slot = new AbortController();
    const delivered = vi.fn(async () => (before(), slot.abort(), after(), []));
    await inTurn({ origin: 'chat', world: {}, requesterId: 'p1', cancel: slot.signal }, () => messageReceivedHandler({ runtime, message, callback: delivered }));
    expect(delivered).toHaveBeenCalledTimes(1);
    await inTurn({ origin: 'chat', world: {}, requesterId: 'p1' }, () => messageReceivedHandler({ runtime, message: { ...message, id: crypto.randomUUID() }, callback }));
    expect(callback).not.toHaveBeenCalled();
  });

  it('declines politely when the model refused to plan a scene edit', async () => {
    vi.stubEnv('HYPERFY_SCENE_EDITS', 'builders');
    const world = worldFromSnapshot(cooWorldSnapshot({ players: [{ id: 'builder-1', name: 'Bob', rank: 1 }] }), { controls: {} });
    const { runtime, message, callback } = realTurn(
      '<response><thought>t</thought><actions>HYPERFY_EDIT_ENTITY</actions></response>',
      {
        [ModelType.OBJECT_LARGE]: () => {
          throw new AnthropicRefusalError('claude', 'cyber');
        },
      },
      connectedService(world, { build: ({}) })
    );
    await inChatTurn(world, () => messageReceivedHandler({ runtime, message, callback }), 'builder-1');
    expect(callback.mock.calls.map(([content]) => content.text)).toEqual(["Sorry, I can't help with that."]);
  });

  it('adds no offline notice after a scene edit reported its edits and then ran out of budget', async () => {
    vi.stubEnv('HYPERFY_SCENE_EDITS', 'builders');
    const sent: [string, any][] = [];
    const box = { isApp: true, data: { id: 'box' }, root: { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) } };
    const world: any = worldFromSnapshot(cooWorldSnapshot({ selfId: 'coo', players: [{ id: 'builder-1', name: 'Bob', rank: 1 }] }), {
      network: { send: (name: string, data: unknown) => sent.push([name, data]) },
      chat: { msgs: [], listeners: new Set(), add: vi.fn() },
      events: { emit: vi.fn() },
      controls: { goto: vi.fn().mockResolvedValue('arrived') },
      entities: { items: new Map([['box', box]]), player: { data: { id: 'coo', name: 'Coo' } } },
    });
    installWorldChat(world);
    // The session's own managers: the real build manager, and the real message manager, which
    // posts to the world (and records that the turn delivered something)
    const service = connectedService(world);
    const plan = [{ success: true, operation: 'translate', target: 'box', parameters: { position: [0, 2, 0] }, description: 'Moved the box up' }];
    const { runtime, message, callback } = realTurn(
      '<response><thought>t</thought><actions>HYPERFY_EDIT_ENTITY</actions></response>',
      { [ModelType.OBJECT_LARGE]: { operations: plan }, [ModelType.TEXT_SMALL]: budgetError },
      service
    );
    await inChatTurn(world, () => messageReceivedHandler({ runtime, message, callback }), 'builder-1');
    expect(sent.filter(([name]) => name === 'chatAdded').map(([, msg]) => msg.body)).toEqual(['Moved the box up', 'I made the change.']);
    expect(sent).toContainEqual(['entityModified', expect.objectContaining({ id: 'box', position: [0, 2, 0] })]);
    expect(callback).not.toHaveBeenCalled();
  });
});

/*
 * A chat message all the way through: the real MessageManager (its turn and its reply callback),
 * the plugin's real chat event handler, real core and real actions, and the real world chat. What
 * counts is what the world was sent, not what callbacks were called with.
 */
describe('messageReceivedHandler counts what actually reached the world', () => {
  const budgetError = () => {
    throw new AiBudgetExceededError('AI_MAX_CALLS_PER_HOUR=1');
  };
  afterEach(() => {
    resetUsageBudget();
    vi.restoreAllMocks();
  });

  function chatTurn(plan: string, models: Record<string, unknown>, { failFirstPost = false } = {}) {
    resetUsageBudget(new UsageBudget(noLimits));
    const posted: string[] = [];
    let posts = 0;
    const world: any = {
      chat: { msgs: [], listeners: new Set(), add: vi.fn() },
      events: { emit: vi.fn() },
      network: {
        send: (name: string, msg: any) => {
          if (name !== 'chatAdded') return;
          if (failFirstPost && posts++ === 0) throw new Error('socket closed');
          posted.push(msg.body);
        },
      },
      controls: { goto: vi.fn() },
      actions: {},
      entities: { player: { data: { id: 'coo', name: 'Coo' } }, items: new Map() },
    };
    installWorldChat(world);
    // A real session around that world and the real runtime: its own message manager, and the one
    // delivery path (no speech here: nothing is configured to synthesize it)
    let session: ConnectionSession | null = null;
    const { runtime } = createRuntime({ service: serviceFor(() => session), models: { [ModelType.TEXT_LARGE]: plan, ...models } });
    vi.spyOn(runtime, 'ensureConnection').mockResolvedValue(undefined);
    vi.spyOn(runtime, 'getEntityById').mockResolvedValue({ id: crypto.randomUUID() } as never);
    for (const handler of hyperfyEvents[hyperfyEventType.MESSAGE_RECEIVED]) runtime.registerEvent(hyperfyEventType.MESSAGE_RECEIVED, handler as never);
    session = withParts(sessionFor(world, { runtime }), { emotes: { playEmote: vi.fn(), hasEmote: () => false } });
    const manager = session.messages;
    const say = (body: string) => manager.handleMessage({ id: crypto.randomUUID(), fromId: 'p1', from: 'Alice', body });
    return { posted, say };
  }

  it('adds nothing when the reply was posted before the action ran out of budget', async () => {
    const { posted, say } = chatTurn('<response><thought>t</thought><actions>REPLY,HYPERFY_USE_ITEM</actions><text>Sure, one moment!</text></response>', {
      [ModelType.OBJECT_SMALL]: budgetError,
    });
    await say('Coo, use the crate');
    expect(posted).toEqual(['Sure, one moment!']);
  });

  it('still answers when the reply could not be posted (a callback that was called is not a delivery)', async () => {
    const { posted, say } = chatTurn(
      '<response><thought>t</thought><actions>REPLY,HYPERFY_USE_ITEM</actions><text>Sure, one moment!</text></response>',
      { [ModelType.OBJECT_SMALL]: budgetError },
      { failFirstPost: true }
    );
    await say('Coo, use the crate');
    expect(posted).toEqual([expect.stringContaining('short break')]);
  });
});
