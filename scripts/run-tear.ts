import { TEAR_TEST_ENV, tearTestArgs } from "@stll/test-policy";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";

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
