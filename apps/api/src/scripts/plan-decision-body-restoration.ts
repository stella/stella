/** Finite read-only plan. This entry point has no apply mode. */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { restorationPlanReader } from "@/api/handlers/case-law/decision-body-restoration-read";
import { openCaseLawNonCoordinatingReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { runRestorationPlan } from "@/api/scripts/decision-body-restoration-output";
import {
  restorationDigest,
  RestorationPlanError,
} from "@/api/scripts/decision-body-restoration-plan";

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== "--manifest" || args[2] !== "--out-dir") {
  throw new RestorationPlanError({
    message:
      "Usage: plan-decision-body-restoration --manifest FILE --out-dir NEW_PRIVATE_DIRECTORY",
  });
}
const manifestPath = args[1];
const outputDirectory = args[3];
if (manifestPath === undefined || outputDirectory === undefined) {
  throw new RestorationPlanError({
    message: "Missing private input/output path",
  });
}
const sourceDigestEntries = new Map<string, string>();
for (const file of [
  "./plan-decision-body-restoration.ts",
  "./decision-body-restoration-plan.ts",
  "./decision-body-restoration-output.ts",
  "./decision-body-restoration-paths.ts",
  "../handlers/case-law/decision-body-restoration-read.ts",
  "../lib/case-law/maintenance-lane.ts",
  "../handlers/case-law/ingestion/supplement-holder-discovery.ts",
]) {
  sourceDigestEntries.set(
    file,
    restorationDigest(await readFile(new URL(file, import.meta.url), "utf-8")),
  );
}
const sourceDigests = Object.fromEntries(sourceDigestEntries);
const summary = await runRestorationPlan({
  manifestPath,
  outputDirectory,
  sourceDigests,
  createReader: async () =>
    restorationPlanReader(await openCaseLawNonCoordinatingReadOnlySession()),
});
console.log(
  JSON.stringify({
    summary: path.join(outputDirectory, "summary.json"),
    entries: summary.entries,
    outcomes: summary.outcomes,
  }),
);
process.exit(0);
