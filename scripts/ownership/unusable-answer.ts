import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "unusable-answer",
  capability: "Marking a failed cycle's answer as unusable",
  owner: ["packages/legal-atlas/src/unusable-answer.ts"],
  summary:
    "A failed cycle carries the unusable-answer verdict only when the shared " +
    "page reader classified the publisher's answer as unusable: the API's " +
    "unusable-answer owner makes it from that classification, the cycle's " +
    "entry exports its type alone, and the adapter loop reads it to back off.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/legal-atlas/unusable-answer",
      "packages/legal-atlas/src/unusable-answer.ts",
    ],
    allowed: [
      {
        path: "apps/api/src/handlers/case-law/ingestion/unusable-answer.ts",
        reason:
          "Makes the verdict from the shared page reader's own classification.",
      },
      {
        path: "packages/legal-atlas/src/ingestion-cycle.ts",
        reason: "The failed cycle's type names the verdict, by type alone.",
      },
      {
        path: "packages/legal-atlas/src/unusable-answer.test.ts",
        reason:
          "Asserts that only the mint makes a verdict and the cycle's entry exports its type alone.",
      },
      {
        path: "apps/legal-atlas-runner/src/runners/cycle-execution.test.ts",
        reason:
          "Drives the adapter loop with the verdict a failed cycle carries.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
