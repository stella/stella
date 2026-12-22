import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "failure-backoff",
  capability: "Case-law ingestion retry delays",
  owner: ["packages/legal-atlas/src/failure-backoff.ts"],
  summary:
    "The shared failure ladder owns the retry classes, ceilings, and delay calculation. " +
    "The runner uses the same fast and hourly delays for its polling cadences.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/legal-atlas/failure-backoff",
      "packages/legal-atlas/src/failure-backoff.ts",
    ],
    allowed: [
      {
        path: "apps/api/src/handlers/case-law/ingestion/pipeline-document-canary.db.test.ts",
        reason: "Checks the waits earned by real failed ingestion cycles.",
      },
      {
        path: "apps/legal-atlas-runner/src/runners/case-law-ingest.ts",
        reason: "Initializes the adapter loop's failure run.",
      },
      {
        path: "apps/legal-atlas-runner/src/runners/cycle-execution.test.ts",
        reason:
          "Checks how the adapter loop handles retry, progress, and holds.",
      },
      {
        path: "apps/legal-atlas-runner/src/runners/cycle-progress.ts",
        reason: "Applies the shared delays to the adapter loop.",
      },
      {
        path: "packages/legal-atlas/src/failure-backoff.test.ts",
        reason: "Pins the policy at its owner.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
