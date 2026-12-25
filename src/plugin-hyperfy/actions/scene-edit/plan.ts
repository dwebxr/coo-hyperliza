import { type IAgentRuntime, type Memory, ModelType, composePromptFromState, logger } from '@elizaos/core';
import { AnthropicRefusalError } from '../../../anthropic-models';
import { AiBudgetExceededError, forPurpose } from '../../../usage-budget';
import { MAX_OPERATIONS_PER_REQUEST } from '../../lib/edit-plan';
import { errorText } from '../../lib/error-text';
import { IMPORT_NOT_REQUESTED } from '../../lib/requested-url';
import { TurnCancelled } from '../../lib/turn-context';

const MAX_RETRIES = 3;

const sceneEditOperationExtractionTemplate = `
  # Task:
  You are a scene editing reasoning module. Based on the user's request and the current Hyperfy world state, generate a scene edit plan as a JSON object with an "operations" array, in the intended execution order.
  
  # Supported Operations:
  - "duplicate": Duplicate an existing entity. The copy appears where the original is. To act on the copy later in the same plan, name it with "as": "<label>" (for example "copy1").
  - "delete": Remove an entity.
  - "translate": Move an entity to a new position → "position": [x, y, z]
  - "rotate": Rotate an entity using a quaternion → "rotation": [x, y, z, w]
  - "scale": Scale an entity → "scale": [x, y, z]
  - "import": Add a new entity into the scene → requires:
    - "position": [x, y, z]
    - "rotation": [x, y, z, w]
    - "target": the URL to the asset (e.g. https://assets.hyperfy.io/model.glb), exactly as it is written in the Received Message: add no scheme, shorten nothing, encode nothing. No other URL is imported.
  
  # Output Format:
  Return a single JSON object with an **"operations"** array inside. Each item must match one of these two formats:
  
  ## Successful Operation
  {
    "success": true,
    "operation": "translate",
    "target": "VLvCb3w5G2",
    "parameters": {
      "position": [4.17, 10.0, -14.33]
    },
    "description": "Moved Seat App 10 meters upward"
  }
  
  ## Failed Operation
  {
    "success": false,
    "operation": "delete",
    "requestedEntityName": "stone throne",
    "reason": "No entity with name 'stone throne' found in world state"
  }
  
  # Final Output Format:
  You must return a JSON object like the example below — no additional explanation or text.
  
  {
    "operations": [
      {
        "success": true,
        "operation": "import",
        "target": "https://assets.hyperfy.io/sculpture.glb",
        "parameters": {
          "position": [0, 1, 0],
          "rotation": [0, 0, 0, 1]
        },
        "description": "Imported a new sculpture facing the plaza"
      },
      {
        "success": true,
        "operation": "duplicate",
        "target": "qr66FaMVIj",
        "parameters": {},
        "as": "copy1",
        "description": "Duplicated block"
      },
      {
        "success": true,
        "operation": "translate",
        "targetRef": "copy1",
        "parameters": {
          "position": [0, 2, 0]
        },
        "description": "Moved the copy upward"
      },
      {
        "success": true,
        "operation": "translate",
        "target": "w9IsHHksuo",
        "parameters": {
          "position": [0, 2, 0]
        },
        "description": "Moved block upward"
      },
      {
        "success": false,
        "operation": "delete",
        "requestedEntityName": "floating dragon",
        "reason": "No entity with name 'floating dragon' found in world state"
      }
    ]
  }
  
  # World State:
  {{hyperfyStatus}}
  
  # Instructions:
  - Analyze the user’s request and determine the sequence of scene changes needed.
  - Use only valid entity IDs from the world state. Do **not invent** or modify IDs.
  - If a duplicate operation is required, use the original 'target'; the system will assign the new ID.
  - To move, rotate, scale or delete a copy made earlier in the same plan, use "targetRef": "<the label given in that duplicate's 'as'>" instead of "target". Never guess the copy's ID.
  - A plan runs at most ${MAX_OPERATIONS_PER_REQUEST} operations.
  - If the user asks for an import but the Received Message holds no URL for it, return a failed operation for it with "success": false and "reason": "${IMPORT_NOT_REQUESTED}", and leave out the steps that depend on it (for example deleting what it was to replace).
  - If an entity cannot be found, return a failed operation with "success": false and a clear reason.
  - Format all vector parameters as arrays (e.g., [x, y, z]).
  - Maintain the order of operations as implied by the user.
  - Return only the final JSON object as shown above — no additional text, comments, or wrappers.
`;

/**
 * Asks the planning model for the edit: its operations as it wrote them (lib/edit-plan.ts reads
 * them), or none when no attempt gave a plan. `noLonger`: why the requester may no longer have the
 * world edited, once that is so. It is checked before every planning step, so no further model call
 * is made for them, and is final, also when the right comes back. A result without it says nothing
 * of the time since the last call: the caller asks once more before it uses the result.
 */
export async function planSceneEdit(
  runtime: IAgentRuntime,
  message: Memory,
  stillAllowed: () => string | null
): Promise<{ operations?: unknown[]; noLonger?: string }> {
  let noLonger: string | null;
  let attempts = 0;
  while (attempts < MAX_RETRIES) {
    if ((noLonger = stillAllowed())) return { noLonger };
    try {
      const extractionState = await runtime.composeState(message);
      if ((noLonger = stillAllowed())) return { noLonger };
      const prompt = composePromptFromState({
        state: extractionState,
        template: sceneEditOperationExtractionTemplate,
      });

      const operationResults = await runtime.useModel(ModelType.OBJECT_LARGE, forPurpose('build', { prompt }));

      if (Array.isArray(operationResults?.operations)) return { operations: operationResults.operations };

      // Not the plan itself: it can hold the URLs an import names
      logger.warn(`[EDIT_ENTITY Action] Unexpected structure on attempt ${attempts + 1}: ${operationResults === null ? 'null' : typeof operationResults}`);
    } catch (error) {
      // Before anything else: a requester who lost the right while the call ran gets the
      // neutral line, whatever the error was
      if ((noLonger = stillAllowed())) return { noLonger };
      // Retrying cannot help: the budget is used up (the turn's caller falls back to scripted or
      // offline behavior), the model declined this request, or the turn was cancelled
      if (error instanceof AiBudgetExceededError || error instanceof AnthropicRefusalError || error instanceof TurnCancelled) throw error;
      logger.error(`[EDIT_ENTITY Action] Model error on attempt ${attempts + 1}: ${errorText(error)}`);
    }

    attempts++;
  }
  return {};
}
