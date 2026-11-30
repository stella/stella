import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "eval-harness",
  capability: "Running a model eval and recording its runs",
  owner: ["apps/api/evals/lib/harness.ts"],
  summary:
    "The harness owns the eval command line, the loop over models, scenarios and repeats, the run record, the report and the exit code. An eval supplies scenarios and scoring; apps/api/evals/README.md lists the evals that stay outside it.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
