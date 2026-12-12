import { tearTestArgs } from "@stll/test-policy";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";

const child = Bun.spawn(
  [process.execPath, ...tearTestArgs(Bun.argv.slice(2))],
  {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  },
);
await child.exited;
process.exit(childExitStatus(child));
