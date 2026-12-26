import { trackedPaths } from "../../packages/scripts/src/git-tracked-paths.ts";

const locks = trackedPaths(".", { pathspecs: ["packages/*/Cargo.lock"] });
process.stdout.write(locks.join("\n"));
