import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "ai-execution-records",
  capability: "Recording where an owned AI action's stored result was produced",
  owner: ["apps/api/src/lib/ai-execution/execution-records.ts"],
  summary:
    "recordAIExecution writes one metadata-only row, in the transaction that stores the result, naming the member's computer, harness and runner run or the reason the cloud answered; pruneAIExecutionRecords deletes only rows past their retention window whose subject is gone or that a newer record for the same subject and kind replaced. " +
    "No other module writes the table, so every record says the same thing the owner decided.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/ai-execution-records"],
    table: "aiExecutionRecords",
    columns: [
      "id",
      "organizationId",
      "workspaceId",
      "actionKind",
      "subjectType",
      "subjectId",
      "chatThreadId",
      "agentSkillProposalId",
      "target",
      "harness",
      "model",
      "desktopId",
      "runId",
      "fallbackReason",
      "createdAt",
    ],
    allowed: [
      {
        path: "apps/api/src/lib/ai-execution/desktop-wall.db.test.ts",
        reason:
          "Backdates a record past its retention window to prove a record whose chat exists is never swept.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
