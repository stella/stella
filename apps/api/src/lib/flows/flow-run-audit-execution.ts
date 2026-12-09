import { panic } from "better-result";

import type { AuditExecutionContext } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { FlowTriggerSource } from "@/api/lib/flows/flow-types";

/**
 * The audit identity of work a flow does on its author's behalf: the flow is
 * the performer, and the trigger says whether a person dispatched it, a
 * schedule fired it, or an upload started it.
 */
export const flowRunAuditExecution = ({
  triggerSource,
  runId,
  definitionId,
  definitionName,
  actorUserId,
}: {
  triggerSource: FlowTriggerSource;
  runId: SafeId<"flowRun">;
  definitionId: string | null;
  definitionName: string;
  actorUserId: SafeId<"user">;
}): Pick<AuditExecutionContext, "performer" | "trigger"> => {
  const trigger = ((): AuditExecutionContext["trigger"] => {
    switch (triggerSource.type) {
      case "manual":
        return {
          source: "action",
          sourceId: runId,
          type: "user_dispatch",
          userId: actorUserId,
        };
      case "schedule":
        return {
          ownerUserId: actorUserId,
          source: "flow",
          sourceId: definitionId ?? runId,
          type: "schedule",
        };
      case "file-upload":
        return { source: "file-upload", type: "system" };
      default: {
        triggerSource satisfies never;
        return panic(`Unhandled trigger source: ${String(triggerSource)}`);
      }
    }
  })();
  return {
    performer: {
      type: "agent",
      id: definitionId ? `flow:${definitionId}` : `flow-run:${runId}`,
      name: definitionName,
    },
    trigger,
  };
};
