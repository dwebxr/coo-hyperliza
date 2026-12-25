import { type ActionResult, type HandlerCallback, type IAgentRuntime, type Memory, ModelType, composePromptFromState, logger, parseKeyValueXml } from '@elizaos/core';
import { AnthropicRefusalError } from '../../../anthropic-models';
import { AiBudgetExceededError, forPurpose } from '../../../usage-budget';
import { actionFailed, actionSucceeded } from '../../lib/action-result';
import { EDIT_ENTITY_ACTION, reportsPrivilegedAction } from '../../lib/authorization';
import { errorText } from '../../lib/error-text';
import { readString } from '../../lib/model-output';
import { IMPORT_NOT_REQUESTED } from '../../lib/requested-url';
import { oneLine } from '../../lib/text';
import { TurnCancelled } from '../../lib/turn-context';
import type { SceneEditRun } from './execute';

const EDIT_ENTITY = EDIT_ENTITY_ACTION;
// What the summary prompt is told about the edit: this many results, the description or reason of
// each cut to this length
const MAX_SUMMARY_LINES = 30;
const MAX_SUMMARY_LINE_CODE_POINTS = 200;
const STOPPED_EN = 'I had to stop before finishing those edits.';
const STOPPED_JA = '編集の途中で止めました。';
// All a requester who may no longer have the world edited is told at the end: nothing about the scene
const NO_LONGER_EN = "I can't go any further with that request.";
const NO_LONGER_JA = 'そのご依頼はこれ以上お手伝いできません。';
// Added to whatever closes an edit that left an import out because the request does not name its URL.
// Without a "https://", which speech would leave out as a link (managers/voice-playback.ts)
const IMPORT_HINT_EN = 'I can only import a URL that is written out in full, from its https on, in the same message as the request.';
const IMPORT_HINT_JA = 'インポートできるのは、依頼のメッセージ自体に https から省略せずに書かれたURLだけです。';

interface OutcomeCounts {
  executed: number;
  skipped: number;
  failed: number;
}

/** What was done, from the counts alone (no model call): the summary when none can be written. */
function outcomeText({ executed, skipped, failed }: OutcomeCounts, japanese: boolean): string {
  const total = executed + skipped + failed;
  if (total === 0) return japanese ? '変更することはありませんでした。' : 'There was nothing to change.';
  if (executed === 0) return japanese ? 'その変更はできませんでした。' : "I couldn't make any of those changes.";
  if (executed === total) {
    if (japanese) return total === 1 ? '変更しました。' : `${total}件の変更をすべてしました。`;
    return total === 1 ? 'I made the change.' : `I made all ${total} changes.`;
  }
  const rest = japanese
    ? [skipped ? `スキップ${skipped}件` : '', failed ? `失敗${failed}件` : ''].filter(Boolean).join('、')
    : [skipped ? `${skipped} skipped` : '', failed ? `${failed} failed` : ''].filter(Boolean).join(', ');
  return japanese ? `${total}件中${executed}件の変更をしました（${rest}）。` : `I made ${executed} of the ${total} changes (${rest}).`;
}

// The results enter through a state value ({{sceneEditResults}}), never as template text: they
// hold the model's own descriptions and reasons, which may contain anything, braces included
const sceneEditSummaryResponseTemplate = `
<task>
You are {{agentName}}, a visible in-world AI character in Hyperfy — a real-time, multiplayer 3D simulation.

You just performed several scene edits in response to a user’s instruction — like duplicating, deleting, or moving entities in the world. Some of them may have succeeded, some may have failed.

Your task is to briefly explain what happened, using your in-world personality and voice.

Don't list every action like a log — instead, summarize the overall outcome naturally and conversationally. If edits failed, acknowledge it helpfully or lightheartedly. If all went well, give a confident confirmation.
</task>

<providers>

{{bio}}

---

{{system}}

---

{{messageDirections}}

---

{{hyperfyStatus}}

---

## Scene Edit Results Summary:
{{sceneEditResults}}

</providers>

<instructions>
- Speak in your character voice — you're a live AI inhabitant of this world.
- Keep it short, expressive, and to the point.
- Show emotion through your words or optionally with one emote.
</instructions>

<output>
<response>
  <thought>Your internal thought about how the scene editing went</thought>
  <text>What you say aloud to the user</text>
  <emote>Optional visible animation (like "shrug", "nod", "wave")</emote>
</response>
</output>
`;

/** What the report of one edit needs: who asked, in which language, and whether they may still be told. */
export interface SceneEditRequest {
  runtime: IAgentRuntime;
  message: Memory;
  japanese: boolean;
  /** Why the requester may no longer have the world edited, or null while they may */
  stillAllowed: () => string | null;
  /** Whether the connection the edit was asked on is still up */
  connectionLive: () => boolean;
  /** Posts to world chat at once, while the edit is still allowed */
  postNow: (text: string) => void;
  closing: ReturnType<typeof closingMessages>;
}

/** The two ways a scene edit closes: saying what was done, or one neutral line. */
export function closingMessages({ callback, japanese, stillAllowed }: { callback: HandlerCallback | undefined } & Pick<SceneEditRequest, 'japanese' | 'stillAllowed'>) {
  // All a requester who may no longer have the world edited is told: nothing about the scene
  const neutral = (): Parameters<HandlerCallback>[0] => ({ thought: 'The edit request ended.', text: japanese ? NO_LONGER_JA : NO_LONGER_EN, actions: [EDIT_ENTITY], source: 'hyperfy' });
  const sayNoLonger = async (reason: string) => {
    logger.warn(`[EDIT_ENTITY Action] Not reporting the outcome: ${reason}`);
    await callback?.(neutral());
  };
  // Every closing message that says what was done goes through here, checked as the edits were.
  // Core holds it until this handler has returned, so it is registered to be checked once more
  // when it is delivered (session/deliver-reply.ts): a requester who lost the right in between
  // gets the neutral line then.
  const finish = async (content: Parameters<HandlerCallback>[0]) => {
    const reason = stillAllowed();
    await (reason ? sayNoLonger(reason) : callback?.(reportsPrivilegedAction(content, { refusal: stillAllowed, instead: neutral() })));
  };
  return { finish, sayNoLonger };
}

/** Says what came of the edit, in the agent's words when a summary can be written, and returns the action's result. */
export async function reportSceneEdit({ outcomes, descriptions, stopped }: SceneEditRun, request: SceneEditRequest): Promise<ActionResult> {
  const { runtime, message, japanese, stillAllowed, connectionLive, postNow } = request;
  const { finish, sayNoLonger } = request.closing;
  // Succeeds only when something ran and nothing failed; plan-skipped entries alone are not a failure
  const executed = outcomes.filter((o) => o.outcome === 'executed').length;
  const skipped = outcomes.filter((o) => o.outcome === 'skipped').length;
  const failed = outcomes.filter((o) => o.outcome === 'failed').length;
  const counts: OutcomeCounts = { executed, skipped, failed };
  const resultData = { executed, skipped, failed, outcomes };
  const result = executed > 0 && failed === 0
    ? actionSucceeded(EDIT_ENTITY, resultData)
    : actionFailed(
        EDIT_ENTITY,
        stopped ? `stopped: ${stopped}` : failed > 0 ? `${failed} of ${outcomes.length} operations failed` : 'no operation was executed',
        resultData
      );

  const importHint = outcomes.some((o) => o.operation === 'import' && o.reason === IMPORT_NOT_REQUESTED) ? ` ${japanese ? IMPORT_HINT_JA : IMPORT_HINT_EN}` : '';
  const countsText = `${outcomeText(counts, japanese)}${importHint}`;

  if (stopped) {
    // No summary call: say what happened as it is (to a requester who may still build)
    await finish({
      thought: `Stopped editing: ${stopped}.`,
      text: `${japanese ? STOPPED_JA : STOPPED_EN} ${countsText}`,
      actions: [EDIT_ENTITY],
      source: 'hyperfy',
    });
    return result;
  }
  // No summary call for a requester who may no longer have the world edited
  const noLonger = stillAllowed();
  if (noLonger) {
    await sayNoLonger(noLonger);
    return result;
  }

  // From what was actually done, not from the model's plan. Each entry is one bounded line:
  // operations, descriptions and reasons are the planning model's words about world content
  const summaryText = outcomes.slice(0, MAX_SUMMARY_LINES).map((o, i) => {
    const what = `${oneLine(o.operation ?? 'an operation', 40)}${o.target ? ` on "${o.target}"` : ''}`;
    return o.outcome === 'executed'
      ? `DONE: ${oneLine(descriptions[i] ?? what, MAX_SUMMARY_LINE_CODE_POINTS)}${o.newId ? ` (the copy is entity ${oneLine(o.newId, 64)})` : ''}`
      : `NOT DONE (${o.outcome}): ${what} → ${oneLine(o.reason ?? 'no reason given', MAX_SUMMARY_LINE_CODE_POINTS)}`;
  }).concat(outcomes.length > MAX_SUMMARY_LINES ? [`(and ${outcomes.length - MAX_SUMMARY_LINES} more)`] : []).join('\n');

  const stateForResponse = await runtime.composeState(message);
  // Checked again after that await: no summary call for a requester who lost the right meanwhile
  const noLongerAfterState = stillAllowed();
  if (noLongerAfterState) {
    await sayNoLonger(noLongerAfterState);
    return result;
  }
  const agentResponsePrompt = composePromptFromState({
    state: { ...stateForResponse, values: { ...stateForResponse.values, sceneEditResults: summaryText } },
    template: sceneEditSummaryResponseTemplate,
  });

  let finalXml: string;
  try {
    finalXml = await runtime.useModel(ModelType.TEXT_SMALL, forPurpose('build', { prompt: agentResponsePrompt }));
  } catch (err) {
    // A cancelled turn says nothing more (its edits stand; what it would say is dropped anyway)
    if (err instanceof TurnCancelled) throw err;
    if (err instanceof AiBudgetExceededError || err instanceof AnthropicRefusalError) {
      // A requester who lost the right meanwhile (on this connection) gets the neutral closing
      // line, as everywhere else, and the turn ends here
      const reason = stillAllowed();
      if (reason && connectionLive()) {
        await sayNoLonger(reason);
        return result;
      }
      // The edits stand: say what was done now (callback content would be lost with the
      // error), then let the turn's caller handle the used-up budget or the refusal
      postNow(countsText);
      throw err;
    }
    logger.error(`[EDIT_ENTITY Action] Final summarization failed: ${errorText(err)}`);
    await finish({
      thought: 'Scene edits finished, but the summary could not be written.',
      text: countsText,
    });
    return result;
  }

  const response = parseKeyValueXml(finalXml);
  if (!response) {
    logger.error('[EDIT_ENTITY Action] Failed to parse summary XML.');
    await finish({
      thought: 'Could not interpret response XML.',
      text: countsText,
    });
    return result;
  }

  await finish({
    ...response,
    thought: readString(response, 'thought') || 'Finished with scene edits.',
    // A summary with no text says what the counts say, and no more of what was done
    text: `${readString(response, 'text') || outcomeText(counts, japanese)}${importHint}`,
    emote: readString(response, 'emote') || '',
  });
  return result;
}
