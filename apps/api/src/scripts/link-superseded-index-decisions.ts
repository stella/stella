/**
 * Retire the court index's copy of each decision the Slovak portal has
 * published since, under the portal's row. The copy stays served until the
 * portal's text is stored and passes the comparison with its own PDF; the
 * alias and the copy's publisher identity then move in one transaction.
 * `--apply` links page by page under the shared load governor; a stopped run
 * is finished by running it again.
 *
 * Never run by a pull request or deployment, and only with explicit owner
 * approval. Dry-run is the default and writes nothing. `--reverse` undoes one
 * named pair.
 *
 *   bun run src/scripts/link-superseded-index-decisions.ts
 *   bun run src/scripts/link-superseded-index-decisions.ts --apply --limit 200
 *   bun run src/scripts/link-superseded-index-decisions.ts --reverse --retired <id> --canonical <id>
 */
import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import { CASE_LAW_DECISION_ALIAS_PAIR_KIND } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { governedRunExitCode } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { checkPortalDocument } from "@/api/handlers/case-law/ingestion/portal-document-check";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  enterCaseLawMaintenanceLane,
  failOverranMaintenancePass,
  openCaseLawReadOnlySession,
  openMaintenanceLaneSession,
} from "@/api/lib/case-law/maintenance-lane";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { synchronizeAliasedDecisionsTx } from "@/api/scripts/aliased-decision-projection";
import { reverseRepublishedDecisionBatch } from "@/api/scripts/link-republished-decisions-plan";
import {
  linkSupersededIndexDecisions,
  planSupersededIndexDecisions,
} from "@/api/scripts/link-superseded-index-decisions-plan";
import { hasFlag, readRepairArguments } from "@/api/scripts/repair-flags";
import { openScriptStop } from "@/api/scripts/script-stop";

const LINK_PAGE_SIZE = 200;
const PAGE_STATEMENT_TIMEOUT_MS = 60_000;
/** How long a page waits for the graph, or a row, before the run stops. */
const PAGE_LOCK_TIMEOUT_MS = 30_000;
const PAGE_WORK_TIMEOUT_MS = 5 * 60_000;
const LANE_WAIT_MS = 10 * 60_000;

await runScriptWithErrorOutput(async () => {
  const flags = readRepairArguments(Bun.argv.slice(2));
  const apply = hasFlag("apply");
  const reverse = hasFlag("reverse");
  if (apply && reverse) {
    panic("Pass --apply or --reverse, not both");
  }
  const limit = flags.integer("limit", 200);
  const { ingestionDb, rootDb } = reverse
    ? await enterCaseLawMaintenanceLane()
    : await openCaseLawReadOnlySession({ reads: "paged" });

  if (reverse) {
    const retired = flags.uuid("retired");
    const canonical = flags.uuid("canonical");
    if (retired === undefined || canonical === undefined) {
      panic("--reverse requires --retired and --canonical");
    }
    const outcomes = await runExclusiveCitationGraphTransaction(
      async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
        await withAggregateTransaction(rootDb, run),
      async (tx) =>
        await reverseRepublishedDecisionBatch(
          tx,
          CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
          {
            type: "pairs",
            pairs: [
              {
                canonical: { id: brandPersistedCaseLawDecisionId(canonical) },
                duplicate: { id: brandPersistedCaseLawDecisionId(retired) },
              },
            ],
          },
          async (pairs) => await synchronizeAliasedDecisionsTx(tx, pairs),
        ),
    );
    for (const { retiredId, type } of outcomes) {
      console.info(`${type} ${retiredId}`);
    }
    // The lane's session would keep the process, and the lane, alive.
    process.exit(0);
  }

  await refreshS3();
  await refreshCorpusS3();
  const { checkedContentHash, kept, pairs } =
    await planSupersededIndexDecisions(
      ingestionDb,
      limit,
      async (document) => await checkPortalDocument(document, ingestionDb),
    );
  for (const { indexId, portalIds, reason } of kept) {
    console.info(`kept ${indexId} portal=${portalIds.join(",")} ${reason}`);
  }
  console.info(`linkable=${String(pairs.length)} kept=${String(kept.length)}`);
  if (!apply) {
    // The read-only handle leaves pooled connections open.
    process.exit(0);
  }
  using stop = openScriptStop();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const config = schedulerBackfillConfig();
  // The plan's session waits for the load itself; the verdict must not.
  const verdicts = await openCaseLawReadOnlySession({
    reads: { listedFor: "src/scripts/link-superseded-index-decisions.ts" },
  });
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: async (work) => await verdicts.ingestionDb(work) },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  const lane = await openMaintenanceLaneSession({
    signal: stop.signal,
    statementTimeout: PAGE_STATEMENT_TIMEOUT_MS,
    lockTimeout: PAGE_LOCK_TIMEOUT_MS,
    clock,
  });
  const linking = linkSupersededIndexDecisions({
    checkedContentHash,
    pairs,
    pageSize: LINK_PAGE_SIZE,
    underLane: async (work) => {
      const ran = await lane.enter({
        laneWaitMs: LANE_WAIT_MS,
        workTimeoutMs: PAGE_WORK_TIMEOUT_MS,
        work: async ({ rootDb: laneDb }) =>
          await work(
            async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
              await withAggregateTransaction(laneDb, run),
          ),
      });
      if (ran.status === "overran") {
        return failOverranMaintenancePass(ran);
      }
      return ran.status === "ran"
        ? { type: "ran", value: ran.value }
        : { type: "busy" };
    },
    synchronize: async (tx, applied) =>
      await synchronizeAliasedDecisionsTx(tx, applied),
    governor: {
      readVerdict: async () => await readVerdict(),
      config,
      clock,
      sleep: stop.sleep,
    },
    signal: stop.signal,
    onHold: (hold) => {
      logger.info("case_law.superseded_index_link.governor_held", hold);
    },
    onLinked: (outcomes) => {
      for (const { retiredId, type } of outcomes) {
        console.info(`${type} ${retiredId}`);
      }
    },
  });
  // The lane's backend is released whatever the run ended with.
  let linked: Awaited<typeof linking>;
  try {
    linked = await linking;
  } finally {
    await lane.close();
  }
  if (linked.type === "stopped") {
    console.info(`stopped=${linked.stop} left=${String(linked.left)}`);
  }
  process.exit(governedRunExitCode(linked));
});
