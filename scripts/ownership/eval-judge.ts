import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "eval-judge",
  capability: "Asking a model one yes-or-no question about a text in an eval",
  owner: ["apps/api/evals/lib/judge.ts"],
  summary:
    "The judge owns the fixed prompt, the structured yes-or-no answer and the rule that a failed call is an error, never a no. Its questions are the criteria in apps/api/evals/lib/judge-criteria.ts, each with cases in every UI locale in apps/api/evals/lib/judge-cases.ts; the harness binds the judge model and records every call.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
