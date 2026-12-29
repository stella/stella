import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  group: "root-connection",
  id: "skill-blind-test-end",
  capability: "Ending a blind test its author can no longer open",
  owner: ["apps/api/src/db/root.ts"],
  summary:
    "A blind test follows its author's access to the skill in the row policy, so a run whose author lost that access can no longer end its own test. The door runs the caller's ending of that one test on the owner connection and returns its answer, never a database handle.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/db/root"],
    names: ["endSkillBlindTestAsSystem"],
    allowed: [
      {
        path: "apps/api/src/lib/skill-blind-tests/run-queue.ts",
        reason:
          "Stops the test it runs once the author's own connection no longer finds it.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
