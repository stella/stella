import { Result } from "better-result";
import { parseArgs } from "node:util";

import { endSession } from "./session-end";

/**
 * The session ender on its own, for a sidecar that runs from source: a
 * compiled one is started as itself with the same options
 * (`../sidecar/main.ts`).
 */
const { values } = parseArgs({
  options: {
    "end-session": { type: "string" },
    "grace-seconds": { type: "string" },
  },
  strict: true,
});
const ended = await endSession({
  leader: values["end-session"],
  graceSeconds: values["grace-seconds"],
});
process.exit(Result.isOk(ended) ? 0 : 1);
