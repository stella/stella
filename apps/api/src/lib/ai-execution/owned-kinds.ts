import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";

import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";

const OWNED = new Set<ActionKind>(OWNED_COMPLETION_KINDS);

/** Whether an action's model work goes through the completion owner. */
export const isOwnedCompletionKind = (actionKind: ActionKind): boolean =>
  OWNED.has(actionKind);
