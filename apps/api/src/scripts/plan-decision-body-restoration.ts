/** Finite read-only plan. This entry point has no apply mode. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { restorationPlanReader } from "@/api/handlers/case-law/decision-body-restoration-read";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import {
  planDecisionBodyRestoration,
  restorationDigest,
  restorationManifestSchema,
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
const bytes = await readFile(manifestPath);
if (bytes.length > 4 * 1024 * 1024) {
  throw new RestorationPlanError({ message: "Manifest exceeds 4 MiB" });
}
const entries = v.parse(
  restorationManifestSchema,
  JSON.parse(bytes.toString("utf-8")),
);
const manifestSha256 = restorationDigest(bytes.toString("utf-8"));
const sourceDigestEntries = new Map<string, string>();
for (const file of [
  "./decision-body-restoration-plan.ts",
  "../handlers/case-law/decision-body-restoration-read.ts",
  "../handlers/case-law/ingestion/supplement-holder-discovery.ts",
]) {
  sourceDigestEntries.set(
    file,
    restorationDigest(await readFile(new URL(file, import.meta.url), "utf-8")),
  );
}
const sourceDigests = Object.fromEntries(sourceDigestEntries);
// Exclusive directory and exclusive mode0600 files: receipts never replace evidence.
await mkdir(outputDirectory, { mode: 0o700 });
const reader = restorationPlanReader(await openCaseLawReadOnlySession());
const outcomeCounts = new Map<string, number>();
const plannedPages = new Map<
  string,
  {
    pointers: (string | null)[];
    uploads: string[];
    counts: Record<string, number>;
    hasReadableStoredText: boolean;
  }
>();
let publisherRequests = 0;
for (const entry of entries) {
  const plan = await planDecisionBodyRestoration(entry, reader);
  const receipt = { manifestSha256, sourceDigests, ...plan };
  await writeFile(
    path.join(outputDirectory, `${entry.decisionId}.json`),
    JSON.stringify(receipt, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  outcomeCounts.set(plan.outcome, (outcomeCounts.get(plan.outcome) ?? 0) + 1);
  if ("pages" in plan) {
    publisherRequests += plan.cost.publisherRequestsFirstAttempt;
    for (const { observation: row } of plan.pages) {
      plannedPages.set(row.id, {
        pointers: row.pointers,
        uploads: row.uploadPointers,
        counts: row.counts,
        hasReadableStoredText: row.published && row.bodyPresent,
      });
    }
  }
}
const pointers = new Set(
  [...plannedPages.values()].flatMap((page) => [
    ...page.pointers.filter((key) => key !== null),
    ...page.uploads,
  ]),
);
const derivedCounts = new Map<string, number>();
for (const page of plannedPages.values()) {
  for (const [kind, count] of Object.entries(page.counts)) {
    derivedCounts.set(kind, (derivedCounts.get(kind) ?? 0) + count);
  }
}
const derivedRowsByKind = Object.fromEntries(derivedCounts);
const outcomes = Object.fromEntries(outcomeCounts);
const summary = {
  schemaVersion: 1,
  mode: "plan",
  manifestSha256,
  sourceDigests,
  entries: entries.length,
  outcomes,
  productionWrites: 0,
  publisherRequestsDuringPlan: 0,
  distinctAffectedPagesStatus:
    "potential-upper-bound-reader-projection-unverified",
  distinctAffectedPages: [...plannedPages.values()].filter(
    (page) => page.hasReadableStoredText,
  ).length,
  distinctRowsNeedingCleanup: plannedPages.size,
  derivedRowsByKind,
  standaloneObjectDeleteUpperBound: [...pointers].filter(
    (key) => reader.pointerKind(key) === "object",
  ).length,
  packedMemberTombstoneUpperBound: [...pointers].filter(
    (key) => reader.pointerKind(key) === "packed",
  ).length,
  derivedRowDeleteUpperBound: [...plannedPages.values()].reduce(
    (sum, page) => sum + Object.values(page.counts).reduce((a, b) => a + b, 0),
    0,
  ),
  publisherRequestsFirstAttempt: publisherRequests,
  requestStartLowerBoundMs: publisherRequests * reader.requestIntervalMs,
  holderRefillRequests: "requires-holder-adapter-review",
  companionBodies: "require-independent-opening-review",
  searchResponseCacheWindowSeconds: 30,
  applySupported: false,
};
await writeFile(
  path.join(outputDirectory, "summary.json"),
  JSON.stringify(summary, null, 2),
  { flag: "wx", mode: 0o600 },
);
console.log(
  JSON.stringify({
    summary: path.join(outputDirectory, "summary.json"),
    entries: entries.length,
    outcomes,
  }),
);
process.exit(0);
