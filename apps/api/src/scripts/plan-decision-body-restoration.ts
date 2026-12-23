/** Finite read-only plan. This entry point has no apply mode. */
import path from "node:path";

import { currentBuildKind } from "@stll/runtime-mode";

import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { APP_COMMIT_SHA, APP_VERSION } from "@/api/lib/version";
import { runRestorationPlan } from "@/api/scripts/decision-body-restoration-output";
import {
  RESTORATION_PLAN_READ_BUDGETS,
  RestorationPlanError,
} from "@/api/scripts/decision-body-restoration-plan";
import { readRestorationCodeProvenance } from "@/api/scripts/decision-body-restoration-provenance";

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
const codeProvenance = await readRestorationCodeProvenance({
  buildKind: currentBuildKind(),
  version: APP_VERSION,
  commitSha: APP_COMMIT_SHA,
  sourceFiles: [
    "./plan-decision-body-restoration.ts",
    "./decision-body-restoration-plan.ts",
    "./decision-body-restoration-output.ts",
    "./decision-body-restoration-paths.ts",
    "./decision-body-restoration-provenance.ts",
    "../handlers/case-law/decision-body-restoration-read.ts",
    "../lib/case-law/maintenance-lane.ts",
    "../handlers/case-law/ingestion/supplement-holder-discovery.ts",
    // oxlint-disable-next-line no-source-relative-runtime-path/no-source-relative-runtime-path -- hashed only in a source build; a release build attributes the plan by its build stamps
  ].map((label) => ({ label, url: new URL(label, import.meta.url) })),
});
const summary = await runRestorationPlan({
  manifestPath,
  outputDirectory,
  codeProvenance,
  createReader: async () => {
    const { restorationPlanReader } =
      await import("@/api/handlers/case-law/decision-body-restoration-read");
    return restorationPlanReader(
      await openCaseLawReadOnlySession({
        reads: "interactive",
        boundedRead: {
          ...RESTORATION_PLAN_READ_BUDGETS,
          signal: AbortSignal.timeout(30 * 60_000),
        },
      }),
    );
  },
});
console.log(
  JSON.stringify({
    summary: path.join(outputDirectory, "summary.json"),
    entries: summary.entries,
    outcomes: summary.outcomes,
  }),
);
process.exit(0);
