import { panic } from "better-result";

import { TEAR_TEST_ENV, tearTestArgs } from "@stll/test-policy";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";

// CI splits the API tests over jobs, and each starts with this task. The plan
// names one host, and scripts/test-shards.ts checks its log for each model.
// The API's task in turbo.json keys its cache by this variable, and no other
// package's task sees it.
const API_TEAR_MODELS = process.env["API_TEAR_MODELS"];
if (API_TEAR_MODELS === "other-shard") {
  console.log("Another job runs the API Tear models.");
  process.exit(0);
}
if (API_TEAR_MODELS) {
  panic(`Unknown API_TEAR_MODELS "${API_TEAR_MODELS}"`);
}

const child = Bun.spawn(
  [process.execPath, ...tearTestArgs(Bun.argv.slice(2))],
  {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, ...TEAR_TEST_ENV },
  },
);
await child.exited;
process.exit(childExitStatus(child));
