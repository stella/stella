/** Finite read-only plan. This entry point has no apply mode. */
import path from "node:path";

import { currentBuildKind } from "@stll/runtime-mode";

import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { APP_COMMIT_SHA, APP_VERSION } from "@/api/lib/version";
import { runRestorationPlan } from "@/api/scripts/decision-body-restoration-output";
import { RestorationPlanError } from "@/api/scripts/decision-body-restoration-plan";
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
        boundedRead: {
          laneWaitMs: 1000,
          signal: AbortSignal.timeout(30 * 60_000),
          statementTimeoutMs: 2000,
          transactionTimeoutMs: 5000,
          idleInTransactionTimeoutMs: 1000,
          lockTimeoutMs: 1000,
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
