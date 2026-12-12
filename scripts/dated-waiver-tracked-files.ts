import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";

export const trackedPolicyFiles = (): string[] =>
  trackedPaths(path.resolve(import.meta.dir, ".."));
