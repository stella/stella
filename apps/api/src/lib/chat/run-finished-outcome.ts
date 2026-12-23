import { panic } from "better-result";

import type { PublicRunFinishedChunk } from "@/api/lib/chat/tanstack-chat-runtime";

/**
 * How a run ended, as its `RUN_FINISHED` outcome says; a finish without an
 * outcome is a success. TanStack reports an aborted routed-subagent run as a
 * `cancelled` finish, so a finish alone does not mean the run completed.
 */
export const runFinishedOutcomeOf = (
  chunk: PublicRunFinishedChunk,
): "cancelled" | "completed" | "waiting" => {
  const outcome = chunk.outcome?.type;
  switch (outcome) {
    case undefined:
    case "success":
      return "completed";
    case "interrupt":
      return "waiting";
    case "cancelled":
      return "cancelled";
    default:
      outcome satisfies never;
      return panic(`Unhandled run outcome: ${String(outcome)}`);
  }
};
