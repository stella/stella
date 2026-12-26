import { trackedPaths } from "../../packages/scripts/src/git-tracked-paths.ts";

for (const file of trackedPaths(process.cwd())) {
  process.stdout.write(`${file}\0`);
}
