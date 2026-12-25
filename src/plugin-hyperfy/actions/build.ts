import { type Action, type IAgentRuntime, logger } from '@elizaos/core';
import { actingSession, connectedSession } from '../service';
import { actionFailed, tellFailure } from '../lib/action-result';
import { AGENT_NOT_BUILDER, AGENT_RANK_UNKNOWN, EDIT_ENTITY_ACTION, SceneEditStopped, readSceneEditsMode, sceneEditRefusal, sceneEditStillAllowed } from '../lib/authorization';
import type { EditGuard } from '../managers/build-manager';
import { planLabelProblem } from '../lib/edit-plan';
import { namesUrl } from '../lib/requested-url';
import { isJapanese } from '../lib/simple-commands';
import { currentTurn } from '../lib/turn-context';
import { runSceneEdit } from './scene-edit/execute';
import { planSceneEdit } from './scene-edit/plan';
import { closingMessages, reportSceneEdit } from './scene-edit/report';

/*
 * The scene edit, in its order: who may ask for it (here), the plan (scene-edit/plan.ts, by a
 * model), what of a plan is an operation (lib/edit-plan.ts), the edits (scene-edit/execute.ts), and
 * what is said and recorded of them (scene-edit/report.ts).
 */

const EDIT_ENTITY = EDIT_ENTITY_ACTION;
// Said without a model call to someone who may not have the world edited
const REFUSAL_EN = 'Sorry, I can only change things in this world when a builder asks me to.';
const REFUSAL_JA = 'ごめんなさい、ワールドの編集はビルダー権限のある方に頼まれたときだけできます。';
// ...when the agent's own account may not build there, or the world does not say whether it may
const AGENT_REFUSAL: Record<string, { en: string; ja: string }> = {
  [AGENT_NOT_BUILDER]: { en: "I'm not allowed to build in this world.", ja: 'このワールドでは、私には編集の権限がありません。' },
  [AGENT_RANK_UNKNOWN]: { en: "I can't build in this world: it doesn't tell me whether I'm allowed to.", ja: 'このワールドでは、私に編集の権限があるか分からないので、編集できません。' },
};
// ...and when scene edits are off (HYPERFY_SCENE_EDITS)
const OFF_EN = "Sorry, I can't change things in this world.";
const OFF_JA = 'ごめんなさい、このワールドでは編集のお手伝いはできません。';

export const hyperfyEditEntityAction: Action = {
  name: EDIT_ENTITY,
  similes: ['EDIT_ENTITY_IN_WORLD', 'MODIFY_SCENE', 'BUILD_STRUCTURE'],
  description: `Performs scene edits in Hyperfy, including duplicating, moving, rotating, scaling, deleting, or importing entities. Use when the user asks to modify or add something in the 3D world.`,
  // What the model is offered: providers/actions.ts lists the actions whose validate() holds.
  // While a request would only be refused (edits off, the requester or the agent not a builder,
  // no turn) the action is not listed, so the model does not say it can change the scene.
  // Core runs a handler without calling validate(): the handler below refuses on its own.
  validate: async (runtime: IAgentRuntime): Promise<boolean> => {
    if (!connectedSession(runtime)?.world?.controls) return false;
    return sceneEditRefusal(currentTurn()) === null;
  },
  handler: async (runtime, message, state, _options, callback, responses) => {
    // Checked first, so a refused request costs no model call: only a builder who asked in chat or voice
    const turn = currentTurn();
    const refusal = sceneEditRefusal(turn);
    // The request in its own words, as they are now: what it names may be imported, nothing else
    const requestText = typeof message.content?.text === 'string' ? message.content.text : '';
    const japanese = isJapanese(requestText);
    if (refusal || !turn) {
      logger.warn(`[EDIT_ENTITY Action] Refused: ${refusal}`);
      if (turn?.requesterId) {
        const off = readSceneEditsMode().mode === 'off';
        const agent = refusal ? AGENT_REFUSAL[refusal] : undefined;
        await callback?.({
          thought: `I may not edit the world for this request (${refusal}).`,
          text: off ? (japanese ? OFF_JA : OFF_EN) : agent ? (japanese ? agent.ja : agent.en) : japanese ? REFUSAL_JA : REFUSAL_EN,
          actions: [EDIT_ENTITY],
          source: 'hyperfy',
        });
      }
      return actionFailed(EDIT_ENTITY, refusal ?? 'no turn');
    }

    // The session the turn started on, never whatever connection is current now
    const session = actingSession(runtime);
    const buildManager = session?.build;

    if (!session || session.world !== turn.world || !buildManager) {
      logger.error('[EDIT_ENTITY Action] Hyperfy service, world, or buildManager not found.');
      await tellFailure(callback, EDIT_ENTITY, japanese ? '今はワールドを編集できません。' : "I can't edit the world right now.");
      return actionFailed(EDIT_ENTITY, 'Hyperfy service, world, or buildManager not found');
    }

    // The edit acts only on the world it was authorized for, and stops as soon as that no longer
    // holds: the turn was cancelled (its slot ran out) or its connection ended, or the requester
    // may no longer build there
    const stillAllowed = () => sceneEditStillAllowed(turn);
    const connectionLive = () => !session.ended;
    const guard: EditGuard = {
      world: turn.world,
      check() {
        const reason = stillAllowed();
        if (reason) throw new SceneEditStopped(reason);
      },
      mayImport: (url) => namesUrl(requestText, url),
      signal: turn.signal,
    };
    // Posted while the turn runs (core holds callback content until the handler returns), and only
    // while the edit is still allowed: never by a turn that was cancelled, to another connection,
    // or for a requester who may no longer build. (The post itself refuses a cancelled turn too.)
    const postNow = (text: string) => {
      if (!stillAllowed()) session.messages.sendMessage(text);
    };
    const closing = closingMessages({ callback, japanese, stillAllowed });

    const plan = await planSceneEdit(runtime, message, stillAllowed);
    // Also after the last planning call: its answer is not used for a requester who lost the right
    const noLonger = plan.noLonger ?? stillAllowed();
    if (noLonger) {
      logger.warn(`[EDIT_ENTITY Action] Stopped planning: ${noLonger}`);
      await closing.sayNoLonger(noLonger);
      return actionFailed(EDIT_ENTITY, `stopped: ${noLonger}`);
    }

    if (!plan.operations) {
      logger.error(`[EDIT_ENTITY Action] Scene editing failed — could not understand instructions properly.`);
      // Checked like every closing message (nothing is awaited between the check above and here)
      await tellFailure(callback, EDIT_ENTITY, japanese ? 'ごめんなさい、どう編集すればいいか分かりませんでした。' : "Sorry, I couldn't work out how to make that change.");
      return actionFailed(EDIT_ENTITY, 'no edit plan from the model');
    }

    // The plan's copy labels, before anything of it is run (lib/edit-plan.ts)
    const labelProblem = planLabelProblem(plan.operations);
    if (labelProblem) {
      logger.warn(`[EDIT_ENTITY Action] Not running an edit plan whose copy labels do not hold together: ${labelProblem}`);
      // Says nothing was done (nothing is awaited between the check above and here)
      await tellFailure(callback, EDIT_ENTITY, japanese ? 'ごめんなさい、編集の手順に食い違いがあったので、何も変えませんでした。' : `Sorry, that edit didn't hold together (${labelProblem}), so I changed nothing.`);
      return actionFailed(EDIT_ENTITY, `invalid edit plan: ${labelProblem}`);
    }

    const done = await runSceneEdit(plan.operations, { session, guard, announce: postNow });
    return reportSceneEdit(done, { runtime, message, japanese, stillAllowed, connectionLive, postNow, closing });
  },
  examples: [
    [
      { name: '{{name1}}', content: { text: 'Can you put another block on top of the water?' } },
      { name: '{{name2}}', content: { text: 'Duplicating block and placing it on top of water...', actions: ['HYPERFY_EDIT_ENTITY'], source: 'hyperfy' } }
    ],
    [
      { name: '{{name1}}', content: { text: 'Move the tree next to the house.' } },
      { name: '{{name2}}', content: { text: 'Moving tree entity beside the house...', actions: ['HYPERFY_EDIT_ENTITY'], source: 'hyperfy' } }
    ],
    [
      { name: '{{name1}}', content: { text: 'Delete that floating cube.' } },
      { name: '{{name2}}', content: { text: 'Deleting the floating cube entity...', actions: ['HYPERFY_EDIT_ENTITY'], source: 'hyperfy' } }
    ]
  ]
};
