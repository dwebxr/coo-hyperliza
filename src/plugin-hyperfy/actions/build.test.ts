import { ModelType, logger } from '@elizaos/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hyperfyEditEntityAction } from './build';
import { AiBudgetExceededError } from '../../usage-budget';
import { SceneEditStopped } from '../lib/authorization';
import { IMPORT_NOT_REQUESTED } from '../lib/requested-url';
import { BuildManager } from '../managers/build-manager';
import { worldIdentity } from '../lib/world-identity';
import { connectedService, createRuntime, run } from '../test-support/core-runtime';
import { inChatTurn, worldFromSnapshot } from '../test-support/turns';
import { cooWorldSnapshot } from '../test-support/world-packets';

/*
 * What a scene edit says and records at each of its ends, in both languages, through the action and
 * real elizaOS core. Who may ask for one: authorization.test.ts. What a plan may do: action-status.test.ts.
 */

beforeEach(() => {
  vi.stubEnv('HYPERFY_SCENE_EDITS', 'builders');
  vi.stubEnv('HYPERFY_OPERATOR_IDS', '');
  for (const method of ['info', 'warn', 'error'] as const) vi.spyOn(logger, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const REQUEST = { en: 'Move the boxes', ja: '箱を動かして' };
type Language = keyof typeof REQUEST;
const LANGUAGES = ['en', 'ja'] as const;

const move = (target: string, description?: string) => ({ operation: 'translate', target, parameters: { position: [0, 2, 0] }, ...(description ? { description } : {}) });
/** What the build manager answers for each target */
const RESULTS: Record<string, unknown> = {
  ok: { outcome: 'applied' },
  gone: { outcome: 'skipped', reason: 'target not found' },
  bad: { outcome: 'failed', reason: 'refused' },
};

async function edit(
  language: Language,
  {
    operations = [move('ok')] as unknown,
    plan = (): unknown => ({ operations }),
    summary = (): unknown => {
      throw new Error('no summary');
    },
    composed = (_world: ReturnType<typeof worldFromSnapshot>): void => {},
    translate = async (_guard: unknown, target: string): Promise<unknown> => RESULTS[target],
    importEntity = async (_guard: unknown, _url: string): Promise<unknown> => RESULTS.ok,
    request = REQUEST[language] as string,
    /** What the planner is shown of the world and the chat around the request */
    around = '',
  } = {}
) {
  const world = worldFromSnapshot(cooWorldSnapshot({ players: [{ id: 'builder-1', name: 'Bob', rank: 1 }] }), { controls: {} });
  const sendMessage = vi.fn();
  const manager = { translate: vi.fn(translate), importEntity: vi.fn(importEntity) };
  const message = { content: { text: request, source: 'hyperfy' } };
  const prompts: string[] = [];
  const { runtime, recorded, useModel } = createRuntime({
    service: connectedService(world, { build: manager, messages: { sendMessage } }),
    models: {
      [ModelType.OBJECT_LARGE]: () => plan(),
      [ModelType.TEXT_SMALL]: (params: { prompt: string }) => (prompts.push(params.prompt), summary()),
    },
  });
  // The state compositions the action asks for (core's own come with a provider list)
  const compose = runtime.composeState.bind(runtime);
  runtime.composeState = async (...args: Parameters<typeof compose>) => {
    const state = await compose(...args);
    if (args.length === 1) composed(world);
    return { ...state, values: { ...state.values, hyperfyStatus: around } };
  };
  const started = inChatTurn(world, () => run(runtime, recorded, 'HYPERFY_EDIT_ENTITY', { message }), 'builder-1');
  const said = () => recorded.callbacks.map((content) => content.text);
  return { world, message, started, said, posted: () => sendMessage.mock.calls.map(([text]) => text), manager, prompts, useModel };
}

describe('what a scene edit says it did when no summary can be written', () => {
  it.each([
    [[], 'There was nothing to change.', '変更することはありませんでした。'],
    [['ok'], 'I made the change.', '変更しました。'],
    [['ok', 'ok'], 'I made all 2 changes.', '2件の変更をすべてしました。'],
    [['gone', 'bad'], "I couldn't make any of those changes.", 'その変更はできませんでした。'],
    [['ok', 'gone'], 'I made 1 of the 2 changes (1 skipped).', '2件中1件の変更をしました（スキップ1件）。'],
    [['bad', 'ok'], 'I made 1 of the 2 changes (1 failed).', '2件中1件の変更をしました（失敗1件）。'],
    [['ok', 'gone', 'bad', 'ok'], 'I made 2 of the 4 changes (1 skipped, 1 failed).', '4件中2件の変更をしました（スキップ1件、失敗1件）。'],
  ])('%j', async (targets, en, ja) => {
    const texts = { en, ja };
    for (const language of LANGUAGES) {
      const operations = targets.map((target) => move(target));
      const failed = await edit(language, { operations });
      const stored = await failed.started;
      expect(failed.said()).toEqual([texts[language]]);
      const count = (target: string) => targets.filter((item) => item === target).length;
      expect(stored.actionResult.data).toMatchObject({ executed: count('ok'), skipped: count('gone'), failed: count('bad') });
      // An answer that is no summary, and a summary that says nothing
      for (const summary of ['no xml at all', '<response><thought>t</thought></response>']) {
        const written = await edit(language, { operations, summary: () => summary });
        await written.started;
        expect(written.said(), summary).toEqual([texts[language]]);
      }
      // Posted, as the budget error drops what the action hands back
      const spent = await edit(language, { operations, summary: () => { throw new AiBudgetExceededError('AI_MAX_CALLS_PER_HOUR=1'); } });
      await expect(spent.started).rejects.toThrow(AiBudgetExceededError);
      expect([spent.said(), spent.posted()]).toEqual([[], [texts[language]]]);
    }
  });
});

describe('a scene edit that has to stop while its operations run', () => {
  it.each([
    ['en', "I had to stop before finishing those edits. I made 1 of the 3 changes (2 failed)."],
    ['ja', '編集の途中で止めました。 3件中1件の変更をしました（失敗2件）。'],
  ] as const)('runs nothing more, asks for no summary, and says how far it got (%s)', async (language, text) => {
    const { started, said, posted, manager, prompts } = await edit(language, {
      operations: [move('ok', 'Moved the first'), move('stop', 'Moved the second'), move('ok', 'Moved the third')],
      translate: async (_guard, target) => {
        if (target === 'stop') throw new SceneEditStopped('the reason');
        return RESULTS[target];
      },
    });
    const stored = await started;
    expect(stored.actionStatus).toBe('failed');
    expect(stored.actionResult).toMatchObject({
      error: 'stopped: the reason',
      data: {
        executed: 1,
        skipped: 0,
        failed: 2,
        outcomes: [
          { operation: 'translate', target: 'ok', outcome: 'executed' },
          { operation: 'translate', target: 'stop', outcome: 'failed', reason: 'not run: the reason' },
          { operation: 'translate', target: 'ok', outcome: 'failed', reason: 'not run: the reason' },
        ],
      },
    });
    expect(manager.translate).toHaveBeenCalledTimes(2);
    expect(prompts).toEqual([]);
    expect(posted()).toEqual(['Moved the first']);
    expect(said()).toEqual([text]);
  });
});

it.each([
  ['en', "I can't go any further with that request."],
  ['ja', 'そのご依頼はこれ以上お手伝いできません。'],
] as const)('tells a requester demoted after the edits one neutral line, and composes no state for a summary (%s)', async (language, text) => {
  let states = 0;
  const context = await edit(language, {
    composed: () => void states++,
    translate: async () => {
      context.world.network.onEntityModified({ id: 'builder-1', rank: 0 });
      return RESULTS.ok;
    },
  });
  expect((await context.started).actionResult.data).toMatchObject({ executed: 1, failed: 0 });
  // The one for the plan
  expect(states).toBe(1);
  expect(context.prompts).toEqual([]);
  expect(context.said()).toEqual([text]);
});

describe('a scene edit whose planning ends without a plan to run', () => {
  /** The next check finds a visitor; every later one the builder they are */
  const visitorOnce = (world: object) => void vi.spyOn(worldIdentity(world)!, 'effectiveRank').mockReturnValueOnce(0);

  it('ends for a requester found without the right once while the planning state was composed: no model is asked', async () => {
    const context = await edit('en', { composed: visitorOnce });
    expect((await context.started).actionResult.error).toBe('stopped: the requester is not a builder in this world');
    expect(context.useModel).not.toHaveBeenCalled();
    expect(context.said()).toEqual(["I can't go any further with that request."]);
  });

  it.each([
    ['en', 'an error', "I can't go any further with that request."],
    ['ja', 'an error', 'そのご依頼はこれ以上お手伝いできません。'],
    ['en', 'an answer that is no plan', "I can't go any further with that request."],
  ] as const)('ends for a requester found without the right once, also when they have it again a moment later (%s, after %s)', async (language, answer, text) => {
    const context = await edit(language, {
      plan: () => {
        visitorOnce(context.world);
        if (answer === 'an error') throw new Error('model down');
        return { nothing: true };
      },
    });
    const stored = await context.started;
    expect(stored.actionResult.error).toBe('stopped: the requester is not a builder in this world');
    expect(stored.actionResult.data).toEqual({ actionName: 'HYPERFY_EDIT_ENTITY' });
    expect(context.useModel).toHaveBeenCalledTimes(1);
    expect(context.said()).toEqual([text]);
  });

  it('ends for a requester demoted while a usable plan was made, before any operation of it is tried', async () => {
    const context = await edit('en', {
      plan: () => {
        context.world.network.onEntityModified({ id: 'builder-1', rank: 0 });
        return { operations: [move('ok')] };
      },
    });
    const stored = await context.started;
    expect(stored.actionResult).toEqual({ success: false, error: 'stopped: the requester is not a builder in this world', data: { actionName: 'HYPERFY_EDIT_ENTITY' } });
    expect(context.manager.translate).not.toHaveBeenCalled();
  });

  it.each([
    ['no plan', () => ({ nothing: true }), 'no edit plan from the model', 'ごめんなさい、どう編集すればいいか分かりませんでした。', 3],
    ['no answer at all', () => null, 'no edit plan from the model', 'ごめんなさい、どう編集すればいいか分かりませんでした。', 3],
    [
      'labels that do not hold together',
      () => ({ operations: [{ operation: 'delete', targetRef: 'copy9' }] }),
      'invalid edit plan: "copy9" names no copy an earlier step makes',
      'ごめんなさい、編集の手順に食い違いがあったので、何も変えませんでした。',
      1,
    ],
  ])('says so in Japanese: %s', async (_what, plan, error, text, calls) => {
    const context = await edit('ja', { plan });
    expect((await context.started).actionResult.error).toBe(error);
    expect(context.useModel).toHaveBeenCalledTimes(calls);
    expect(context.said()).toEqual([text]);
  });
});

it("tells the summary each executed operation's own description, wherever it stands among the others", async () => {
  const { started, prompts, said, posted } = await edit('en', {
    operations: [move('gone', 'Moved A'), null, move('ok', 'Moved B'), move('ok'), move('ok', 'Moved C')],
    summary: () => '<response><thought>t</thought><text>All set!</text><emote>nod</emote></response>',
  });
  await started;
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(
    [
      'NOT DONE (skipped): translate on "gone" → target not found',
      'NOT DONE (failed): an operation → not an operation object',
      'DONE: Moved B',
      'DONE: translate on "ok"',
      'DONE: Moved C',
    ].join('\n')
  );
  expect(posted()).toEqual(['Moved B', 'Moved C']);
  expect(said()).toEqual(['All set!']);
});

describe('what a scene edit may import', () => {
  const NAMED = 'https://cdn.example/named.glb';
  const OTHER = 'https://cdn.example/other.glb';
  const HINT = {
    en: 'I can only import a URL that is written out in full in the same message as the request.',
    ja: 'インポートできるのは、依頼のメッセージ自体に省略せずに書かれたURLだけです。',
  };
  const importing = (target: string) => ({ operation: 'import', target, description: `Imported ${target}` });
  /** The real importEntity up to its guard; what gets past that is recorded and done */
  function importer() {
    const taken: string[] = [];
    const real = new BuildManager();
    const importEntity = async (guard: any, url: string) => {
      const asked = guard.mayImport(url);
      if (!asked) return real.importEntity(guard, url);
      taken.push(url);
      return RESULTS.ok;
    };
    return { taken, importEntity };
  }

  it('imports a URL the request itself names, and says nothing of other URLs then', async () => {
    const { taken, importEntity } = importer();
    const context = await edit('en', { request: `Put ${NAMED} here`, operations: [importing(NAMED)], importEntity });
    expect((await context.started).actionStatus).toBe('completed');
    expect(taken).toEqual([NAMED]);
    expect(context.said()).toEqual(['I made the change.']);
  });

  it.each([
    ['one that stands elsewhere in what the planner is shown', OTHER],
    ["the planning prompt's own example", 'https://assets.hyperfy.io/sculpture.glb'],
  ])('does not import %s; the other operations are run', async (_what, url) => {
    const { taken, importEntity } = importer();
    const context = await edit('en', { request: `Move the box and add ${NAMED}`, around: `Alice: look at ${OTHER}\nReceived Message: Move the box and add ${NAMED}`, operations: [move('ok'), importing(url), importing(NAMED)], importEntity });
    const stored = await context.started;
    expect((context.useModel.mock.calls[0] as unknown as [string, { prompt: string }])[1].prompt).toContain(`Alice: look at ${OTHER}\nReceived Message: Move the box and add ${NAMED}`);
    expect(taken).toEqual([NAMED]);
    expect(context.manager.translate).toHaveBeenCalledTimes(1);
    expect(stored.actionResult.data).toMatchObject({ executed: 2, failed: 1 });
    expect(stored.actionResult.data.outcomes[1]).toEqual({ operation: 'import', target: url, outcome: 'failed', reason: IMPORT_NOT_REQUESTED });
    expect(context.posted()).toEqual([`Imported ${NAMED}`]);
  });

  it('goes by the message as it was when the edit began', async () => {
    const { taken, importEntity } = importer();
    const context = await edit('en', {
      request: `Add ${NAMED}`,
      importEntity,
      plan: () => {
        context.message.content.text = `Add ${OTHER}`;
        return { operations: [importing(NAMED), importing(OTHER)] };
      },
    });
    await context.started;
    expect(taken).toEqual([NAMED]);
  });

  it.each(LANGUAGES)('says what can be imported in every closing text once an import was not named (%s)', async (language) => {
    const { importEntity } = importer();
    const nothing = { en: "I couldn't make any of those changes.", ja: 'その変更はできませんでした。' }[language];
    const operations = [importing(OTHER)];
    for (const [summary, text] of [
      ['<response><thought>t</thought><text>No luck.</text></response>', 'No luck.'],
      ['<response><thought>t</thought></response>', nothing],
      ['no xml at all', nothing],
    ]) {
      const context = await edit(language, { operations, importEntity, summary: () => summary });
      await context.started;
      expect(context.said(), summary).toEqual([`${text} ${HINT[language]}`]);
      // The summary is told as well
      expect(context.prompts[0]).toContain(`NOT DONE (failed): import on "${OTHER}" → ${IMPORT_NOT_REQUESTED}`);
    }
    const failed = await edit(language, { operations, importEntity });
    await failed.started;
    expect(failed.said()).toEqual([`${nothing} ${HINT[language]}`]);
    const spent = await edit(language, { operations, importEntity, summary: () => { throw new AiBudgetExceededError('AI_MAX_CALLS_PER_HOUR=1'); } });
    await expect(spent.started).rejects.toThrow(AiBudgetExceededError);
    expect(spent.posted()).toEqual([`${nothing} ${HINT[language]}`]);
    const stopped = await edit(language, { operations: [...operations, move('ok')], importEntity, translate: async () => { throw new SceneEditStopped('the reason'); } });
    await stopped.started;
    expect(stopped.said()[0]).toMatch(new RegExp(`${HINT[language].replace(/\./g, '\\.')}$`));
  });

  it('says so too when the planner itself left the import out for want of a URL, with the reason its prompt gives it', async () => {
    const context = await edit('en', { operations: [{ success: false, operation: 'import', reason: IMPORT_NOT_REQUESTED }] });
    await context.started;
    const [, params] = context.useModel.mock.calls[0] as unknown as [string, { prompt: string }];
    expect(params.prompt).toContain(`"reason": "${IMPORT_NOT_REQUESTED}"`);
    expect(context.said()).toEqual([`I couldn't make any of those changes. ${HINT.en}`]);
  });

  it('says nothing of imports when it is another operation that carries that reason', async () => {
    const context = await edit('en', { operations: [{ success: false, operation: 'delete', target: 'box', reason: IMPORT_NOT_REQUESTED }] });
    await context.started;
    expect(context.said()).toEqual(["I couldn't make any of those changes."]);
  });

  it.each(LANGUAGES)('says it in words that can be spoken whole: no URL, which speech leaves out (%s)', (language) => {
    expect(HINT[language]).not.toMatch(/:\/\//);
  });

  it('tells a requester who lost the right meanwhile the neutral line alone', async () => {
    const context = await edit('en', {
      operations: [importing(OTHER)],
      importEntity: async () => {
        context.world.network.onEntityModified({ id: 'builder-1', rank: 0 });
        return { outcome: 'failed', reason: IMPORT_NOT_REQUESTED };
      },
    });
    await context.started;
    expect(context.said()).toEqual(["I can't go any further with that request."]);
  });
});

describe('a scene edit that cannot begin', () => {
  it('says in Japanese that it cannot edit now, when there is no connection', async () => {
    const { runtime, recorded, useModel } = createRuntime({ service: null });
    const world = worldFromSnapshot(cooWorldSnapshot({ players: [{ id: 'builder-1', name: 'Bob', rank: 1 }] }), { controls: {} });
    const stored = await inChatTurn(world, () => run(runtime, recorded, 'HYPERFY_EDIT_ENTITY', { message: { content: { text: REQUEST.ja, source: 'hyperfy' } } }), 'builder-1');
    expect(stored.actionResult.error).toBe('Hyperfy service, world, or buildManager not found');
    expect(useModel).not.toHaveBeenCalled();
    expect(recorded.callbacks.map((content) => content.text)).toEqual(['今はワールドを編集できません。']);
  });

  it.each([
    ['edits are off', { HYPERFY_SCENE_EDITS: 'off' }, {}, 'ごめんなさい、このワールドでは編集のお手伝いはできません。'],
    ["the agent's own account may not build", {}, { selfRank: 0 }, 'このワールドでは、私には編集の権限がありません。'],
  ])('refuses in Japanese when %s', async (_what, env, snapshot, text) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const world = worldFromSnapshot(cooWorldSnapshot({ ...snapshot, players: [{ id: 'builder-1', name: 'Bob', rank: 1 }] }), { controls: {} });
    const { runtime, recorded } = createRuntime({ service: connectedService(world, { build: {} }) });
    await inChatTurn(world, () => run(runtime, recorded, 'HYPERFY_EDIT_ENTITY', { message: { content: { text: REQUEST.ja, source: 'hyperfy' } } }), 'builder-1');
    expect(recorded.callbacks.map((content) => content.text)).toEqual([text]);
  });

  it('is not offered to the model without a connection, or in a world without controls', async () => {
    const offered = (controls: boolean, connected = true) => {
      // Asked by a builder in chat, so nothing else speaks against it
      const world = worldFromSnapshot(cooWorldSnapshot({ players: [{ id: 'builder-1', name: 'Bob', rank: 1 }] }), controls ? { controls: {} } : {});
      const { runtime } = createRuntime({ service: connected ? connectedService(world) : null });
      return inChatTurn(world, () => hyperfyEditEntityAction.validate(runtime, {} as never, {} as never), 'builder-1');
    };
    expect(await offered(true)).toBe(true);
    expect(await offered(false)).toBe(false);
    expect(await offered(true, false)).toBe(false);
  });
});
