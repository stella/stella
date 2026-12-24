import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "test-state-fixtures",
  capability:
    "Test writes to process environment and validated configuration objects",
  owner: ["packages/test-state/"],
  summary:
    "`createTestState` records the first write of each environment or " +
    "configuration key and restores it after the test, suite or file that " +
    "made it, and refuses concurrent runs. `withTestConfig` does the same for " +
    "one callback, for helpers that test files share. App, package and " +
    "repository script tests share this one owner.",
  enforcement: {
    kind: "custom-rule",
    rule: "no-direct-test-state/no-direct-test-state",
    reason:
      "Direct `process.env` and validated `env` writes in test files are rejected unconditionally, as is a `createTestState` call that runs when a shared module loads.",
  },
} as const satisfies OwnershipEntry;
