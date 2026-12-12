import { fail } from "node:assert";

import {
  stagedEntries,
  trackedPaths,
  untrackedPaths,
} from "../packages/scripts/src/git-tracked-paths.ts";

const [mode, root, ...pathspecs] = process.argv.slice(2);
if (!mode || !root) {
  fail("Expected inventory mode, root and optional pathspecs");
} else {
  switch (mode) {
    case "index":
      for (const { record } of stagedEntries(root, { pathspecs })) {
        process.stdout.write(`${record}\0`);
      }
      break;
    case "tracked":
    case "untracked": {
      const paths = mode === "tracked" ? trackedPaths : untrackedPaths;
      for (const file of paths(root, { pathspecs })) {
        process.stdout.write(`${file}${mode === "tracked" ? "\0" : "\n"}`);
      }
      break;
    }
    default:
      fail("Expected index, tracked or untracked mode");
  }
}
