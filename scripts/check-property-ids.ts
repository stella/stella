import path from "node:path";

import { checkPropertyIdFiles } from "@stll/property-testing/property-ids";

// Diff-scoped form of the workspace property-id test in
// packages/property-testing/src/property-seeds.test.ts, for `verify --fast`.
const root = path.resolve(import.meta.dir, "..");
const errors = checkPropertyIdFiles(root, process.argv.slice(2));
for (const { message } of errors) {
  console.error(message);
}
process.exitCode = errors.length > 0 ? 1 : 0;
