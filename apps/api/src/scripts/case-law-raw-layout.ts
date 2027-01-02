/**
 * Operator view of per-decision raw storage, and read-only listing of
 * objects in the older, source-wide layout.
 *
 *   # what moving decisions into their own prefixes would do, writing nothing
 *   bun run src/scripts/case-law-raw-layout.ts rows [--source <id>] [--after <decision id>]
 *
 *   # move them (the scheduler does the same, page by page)
 *   bun run src/scripts/case-law-raw-layout.ts rows --apply [--source <id>]
 *
 *   # list a source's objects of the older layout (dry run only; --apply is refused)
 *   bun run src/scripts/case-law-raw-layout.ts sweep-legacy --source <id>
 *
 * `rows` reports without writing unless `--apply`, and lists every decision
 * it could not move or check. Every write it makes is created only if absent
 * and every pointer moves by compare-and-set, so a run repeated from any
 * point converges.
 *
 * `sweep-legacy` is read-only and lists older-layout objects or blocking rows;
 * passing `--apply` to `sweep-legacy` always refuses before opening any
 * connection or loading runtime configuration.
 */
import { panic } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import type { RawLayoutPageResult } from "@/api/lib/legal-search/case-law-raw-layout";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedCaseLawSourceId,
} from "@/api/lib/safe-id-boundaries";
import {
  flagInteger,
  flagUuid,
  readApplyFlag,
  rejectUnknownFlags,
} from "@/api/scripts/repair-flags";

const LEGACY_SWEEP_APPLY_REFUSED_EXIT_CODE = 2;
const LEGACY_SWEEP_APPLY_REFUSED_MESSAGE =
  "sweep-legacy --apply is disabled; run sweep-legacy without --apply to list older-layout objects.";

const USAGE = `Usage: bun run src/scripts/case-law-raw-layout.ts <rows|sweep-legacy> [options]

  rows              Move decisions into their own raw prefix; report only
                    unless --apply.
  sweep-legacy      List a source's objects of the older layout (dry run only;
                    --apply always refuses). Requires --source.
  --source <id>     Restrict to one source.
  --after <id>      Resume the rows walk after this decision id.
  --page <n>        Decisions one page reads (default 500).
  --apply           Write (rows only; refused for sweep-legacy).
  --dry-run         Report only, the default.`;

const command = process.argv[2];
if (command !== "rows" && command !== "sweep-legacy") {
  console.error(USAGE);
  process.exit(1);
}
if (
  command === "sweep-legacy" &&
  process.argv
    .slice(3)
    .some(
      (argument) => argument === "--apply" || argument.startsWith("--apply="),
    )
) {
  console.error(LEGACY_SWEEP_APPLY_REFUSED_MESSAGE);
  process.exit(LEGACY_SWEEP_APPLY_REFUSED_EXIT_CODE);
}

rejectUnknownFlags({ known: ["source", "after", "page"], usage: USAGE });
const apply = readApplyFlag(USAGE);
const sourceArg = flagUuid({ name: "source", usage: USAGE });
const afterArg = flagUuid({ name: "after", usage: USAGE });
const pageLimit = flagInteger({ fallback: 500, name: "page", usage: USAGE });

const sourceId =
  sourceArg === undefined
    ? undefined
    : brandPersistedCaseLawSourceId(sourceArg);

if (command === "sweep-legacy" && sourceId === undefined) {
  console.error("sweep-legacy needs --source.");
  console.error(USAGE);
  process.exit(1);
}

const { enterCaseLawMaintenanceLane, openCaseLawReadOnlySession } =
  await import("@/api/lib/case-law/maintenance-lane");
const { RAW_LAYOUT_MODE, reconcileCaseLawRawLayoutPage } =
  await import("@/api/lib/legal-search/case-law-raw-layout");
const { legacyRawSweepRefusalLines, sweepCaseLawLegacyRawSource } =
  await import("@/api/lib/legal-search/case-law-raw-legacy");
const { refreshS3 } = await import("@/api/lib/s3");

const { ingestionDb } =
  command === "rows" && apply
    ? await enterCaseLawMaintenanceLane()
    : await openCaseLawReadOnlySession({ reads: "paged" });
await refreshS3();

const reportedRow = ({
  decisionId,
  detail,
  outcome,
}: RawLayoutPageResult["reported"][number]): string =>
  [outcome, decisionId, ...(detail === undefined ? [] : [detail])].join("\t");

if (command === "rows") {
  const totals = new Map<string, number>();
  const walk = async (
    cursor: SafeId<"caseLawDecision"> | null,
  ): Promise<SafeId<"caseLawDecision"> | null> => {
    const page = await reconcileCaseLawRawLayoutPage({
      scopedDb: ingestionDb,
      cursor,
      limit: pageLimit,
      mode: apply ? RAW_LAYOUT_MODE.APPLY : RAW_LAYOUT_MODE.PLAN,
      ...(sourceId === undefined ? {} : { sourceId }),
      signal: new AbortController().signal,
    });
    for (const [outcome, count] of Object.entries(page.counts)) {
      totals.set(outcome, (totals.get(outcome) ?? 0) + count);
    }
    for (const row of page.reported) {
      console.log(reportedRow(row));
    }
    return page.resumeAfter === null ? null : await walk(page.resumeAfter);
  };
  await walk(
    afterArg === undefined ? null : brandPersistedCaseLawDecisionId(afterArg),
  );
  console.log(
    `${apply ? "Applied" : "Would apply"}: ${[...totals.entries()]
      .map(([outcome, count]) => `${outcome}=${String(count)}`)
      .join(" ")}`,
  );
  // A decision that failed is listed above and is tried again by a rerun.
  process.exit((totals.get("retry") ?? 0) === 0 ? 0 : 1);
}

if (sourceId === undefined) {
  panic("sweep-legacy requires --source");
}
const result = await sweepCaseLawLegacyRawSource({
  scopedDb: ingestionDb,
  sourceId,
  signal: new AbortController().signal,
  pageLimit,
  onLegacyKey: (key) => {
    console.log(key);
  },
});
const exitCode = ((): number => {
  switch (result.type) {
    case "refused":
      for (const line of legacyRawSweepRefusalLines(result)) {
        console.error(line);
      }
      return 1;
    case "listed":
      console.log(
        `Listed ${String(result.legacyObjects)} objects of the older layout; census ${JSON.stringify(result.census)}.`,
      );
      if (result.referencedAfter) {
        console.error(
          "A stored row named the older layout while this ran, so a writer of that layout is still running.",
        );
        return 1;
      }
      return 0;
    default:
      result satisfies never;
      return panic(`Unhandled legacy sweep result: ${String(result)}`);
  }
})();
process.exit(exitCode);
