import { logger } from '@elizaos/core';
import { SceneEditStopped } from '../../lib/authorization';
import { MAX_OPERATIONS_PER_REQUEST, readPlanEntry } from '../../lib/edit-plan';
import { describeUrl } from '../../lib/log-url';
import { oneLine } from '../../lib/text';
import { TurnCancelled } from '../../lib/turn-context';
import type { EditGuard, EditResult } from '../../managers/build-manager';
import type { ConnectionSession } from '../../session/connection-session';

/**
 * What happened to one entry of the model's edit plan, from what the build manager reported:
 * executed (the change was made), skipped (the plan itself said it cannot be done, or there was
 * nothing to do: the target was gone, pinned, the world's scene, not an app, or the walk to it did
 * not get there),
 * or failed (refused or failed import, an entry that is no operation (lib/edit-plan.ts), invalid
 * parameters, a copy it refers to that was not made, threw, or not run: the edit stopped, or the
 * request already ran MAX_OPERATIONS_PER_REQUEST operations). `newId`: the entity a duplicate made.
 */
export interface OperationOutcome {
  operation?: string;
  target?: string;
  outcome: 'executed' | 'skipped' | 'failed';
  reason?: string;
  newId?: string;
}

const stringOrUndefined = (value: unknown) => (typeof value === 'string' ? value : undefined);

// What an entity id or name looks like: letters, digits and a little punctuation, nothing a
// URL needs (no colon, slash, backslash, query, fragment, user part or whitespace at the ends)
const ENTITY_REFERENCE = /^[\p{L}\p{N}_.$-][\p{L}\p{N} _.$-]{0,99}$/u;
// The operations whose target names an entity that is already in the world
const ENTITY_OPERATIONS: readonly unknown[] = ['duplicate', 'translate', 'rotate', 'scale', 'delete'];

/**
 * A target as logs, the summary prompt and the action result show it, decided by what the
 * operation takes, not by what the text looks like. An import names a URL: it is always written
 * the way every logged URL is (lib/log-url.ts), trimmed first, so no spelling of one (leading
 * whitespace, backslashes, no scheme) keeps its query or credentials. So is the target of an
 * operation this action does not know. The other operations name an entity: its id is shown as
 * it is when it looks like one (ENTITY_REFERENCE), and like a URL otherwise.
 */
function shownTarget(operation: unknown, target: unknown): string {
  if (typeof target !== 'string') return oneLine(String(target), 100);
  const text = target.trim();
  if (ENTITY_OPERATIONS.includes(operation) && ENTITY_REFERENCE.test(text)) return text;
  return oneLine(describeUrl(text), 300);
}

/** The operation and target of a plan entry, for its outcome. */
function describe(entry: unknown): Pick<OperationOutcome, 'operation' | 'target'> {
  if (!entry || typeof entry !== 'object') return {};
  const op = entry as Record<string, unknown>;
  const operation = stringOrUndefined(op.operation);
  return {
    // One short line: it goes into logs and the stored result as the model wrote it
    operation: operation === undefined ? undefined : oneLine(operation, 40),
    target: typeof op.target === 'string' ? shownTarget(op.operation, op.target) : undefined,
  };
}

/** What came of a plan: one outcome per entry, and why the rest was not run when the edit had to stop. */
export interface SceneEditRun {
  outcomes: OperationOutcome[];
  /** For the summary prompt: what each operation (by its place in `outcomes`) was meant to do */
  descriptions: (string | undefined)[];
  stopped: string | null;
}

/**
 * Runs a plan's entries in their order, each read by lib/edit-plan.ts as its turn comes, on
 * `session` and only while `guard` allows it. `announce` posts what an operation did as soon as it
 * is done.
 */
export async function runSceneEdit(
  operations: readonly unknown[],
  { session, guard, announce }: { session: ConnectionSession; guard: EditGuard; announce: (text: string) => void }
): Promise<SceneEditRun> {
  const buildManager = session.build;
  const outcomes: OperationOutcome[] = [];
  const descriptions: (string | undefined)[] = [];
  // Why the remaining operations were not run, once the edit had to stop
  let stopped: string | null = null;
  // Operations this request has run or tried to run: at most MAX_OPERATIONS_PER_REQUEST
  let attempted = 0;
  // The copies this plan made, by the label the plan gave each (`as`), for its later entries
  // (`targetRef`); null for a label whose copy was not made
  const copies = new Map<string, string | null>();
  const record = (outcome: OperationOutcome, description?: string) => {
    outcomes.push(outcome);
    descriptions.push(description);
    return outcome;
  };
  for (const entry of operations) {
    // Set by the first operation that had to stop (every effect checks the guard first)
    if (stopped) {
      record({ ...describe(entry), outcome: 'failed', reason: `not run: ${stopped}` });
      continue;
    }
    // What the entry is, by its shape alone (lib/edit-plan.ts)
    const read = readPlanEntry(entry);
    if (read.kind === 'invalid') {
      logger.warn(`[EDIT_ENTITY Action] Ignoring an edit plan entry: ${read.problem}`);
      record({ ...describe(entry), outcome: 'failed', reason: read.problem });
      continue;
    }
    if (read.kind === 'declined') {
      logger.warn(`[EDIT_ENTITY Action] Skipping an entry the plan itself says cannot be done`);
      record({ ...describe(entry), outcome: 'skipped', reason: read.reason });
      continue;
    }
    const op = read.op;
    const { operation } = op;
    // Its label stands for no copy until this duplicate has made one (also when it is not run)
    if (op.operation === 'duplicate' && op.as !== undefined) copies.set(op.as, null);
    if (++attempted > MAX_OPERATIONS_PER_REQUEST) {
      record({ ...describe(entry), outcome: 'failed', reason: `not run: one request runs at most ${MAX_OPERATIONS_PER_REQUEST} operations` });
      continue;
    }
    // The entity it acts on: one in the world, or a copy an earlier entry of this plan made
    let target: string;
    if (op.operation !== 'import' && op.targetRef !== undefined) {
      const copy = copies.get(op.targetRef);
      if (copy === undefined || copy === null) {
        record({ operation, target: op.targetRef, outcome: 'failed', reason: copy === null ? 'the copy this refers to was not made' : `no copy named "${op.targetRef}" was made earlier in this request` });
        continue;
      }
      target = copy;
    } else {
      target = op.target as string;
    }
    const description = op.description;
    const outcome = record({ operation, target: shownTarget(operation, target), outcome: 'executed' }, description);

    let done: EditResult;
    try {
      // One operation at a time has the avatar and the scene (ConnectionSession.withBody): it
      // walks to its target, checks again, then edits
      done = await session.withBody(async (): Promise<EditResult> => {
        switch (op.operation) {
          case 'translate':
            return buildManager.translate(guard, target, op.parameters.position);

          case 'rotate':
            return buildManager.rotate(guard, target, op.parameters.rotation);

          case 'scale':
            return buildManager.scale(guard, target, op.parameters.scale);

          case 'duplicate':
            return buildManager.duplicate(guard, target);

          case 'delete':
            return buildManager.delete(guard, target);

          case 'import':
            return buildManager.importEntity(guard, target, op.parameters?.position ?? undefined, op.parameters?.rotation ?? undefined);
        }
      });
    } catch (error: any) {
      // TurnCancelled: the turn was cancelled while this operation waited for its section
      if (error instanceof SceneEditStopped || error instanceof TurnCancelled) {
        logger.warn(`[EDIT_ENTITY Action] Stopped before ${operation} on "${shownTarget(operation, target)}": ${error.message}`);
        stopped = error.message;
        outcome.outcome = 'failed';
        outcome.reason = `not run: ${error.message}`;
        continue;
      }
      logger.error(`[EDIT_ENTITY Action] Operation ${operation} on "${shownTarget(operation, target)}" failed:`, error);
      done = { outcome: 'failed', reason: String(error?.message ?? error) };
    }
    if (done.outcome === 'applied') {
      if (op.operation === 'duplicate' && done.newId) {
        outcome.newId = done.newId;
        if (op.as !== undefined) copies.set(op.as, done.newId);
      }
      if (description) announce(description);
    } else {
      logger.warn(`[EDIT_ENTITY Action] ${operation} on "${shownTarget(operation, target)}" ${done.outcome}: ${done.reason}`);
      outcome.outcome = done.outcome;
      outcome.reason = done.reason;
    }
  }
  return { outcomes, descriptions, stopped };
}
