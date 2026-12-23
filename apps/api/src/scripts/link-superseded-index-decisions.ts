/**
 * Retire the court index's copy of each decision the Slovak portal has
 * published since, under the portal's row. The copy stays served until the
 * portal's text is stored and passes the comparison with its own PDF; the
 * alias and the copy's publisher identity then move in one transaction.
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

import { CASE_LAW_DECISION_ALIAS_PAIR_KIND } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { checkPortalDocument } from "@/api/handlers/case-law/ingestion/portal-document-check";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { synchronizeAliasedDecisionsTx } from "@/api/scripts/aliased-decision-projection";
import {
  applyRepublishedDecisionBatch,
  reverseRepublishedDecisionBatch,
} from "@/api/scripts/link-republished-decisions-plan";
import { planSupersededIndexDecisions } from "@/api/scripts/link-superseded-index-decisions-plan";
import { hasFlag, readRepairArguments } from "@/api/scripts/repair-flags";

await runScriptWithErrorOutput(async () => {
  const flags = readRepairArguments(Bun.argv.slice(2));
  const apply = hasFlag("apply");
  const reverse = hasFlag("reverse");
  if (apply && reverse) {
    panic("Pass --apply or --reverse, not both");
  }
  const limit = flags.integer("limit", 200);
  const { ingestionDb, rootDb } =
    apply || reverse
      ? await enterCaseLawMaintenanceLane()
      : await openCaseLawReadOnlySession({ reads: "paged" });

  const aggregateTransaction = async <T>(
    run: (tx: Transaction) => Promise<T>,
  ): Promise<T> => await withAggregateTransaction(rootDb, run);

  if (reverse) {
    const retired = flags.uuid("retired");
    const canonical = flags.uuid("canonical");
    if (retired === undefined || canonical === undefined) {
      panic("--reverse requires --retired and --canonical");
    }
    const outcomes = await runExclusiveCitationGraphTransaction(
      aggregateTransaction,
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
    return;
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
    return;
  }
  const outcomes = await runExclusiveCitationGraphTransaction(
    aggregateTransaction,
    async (tx) =>
      await applyRepublishedDecisionBatch(
        tx,
        { type: "publisher-copy", checkedContentHash },
        pairs,
        async (linked) => await synchronizeAliasedDecisionsTx(tx, linked),
      ),
  );
  for (const { retiredId, type } of outcomes) {
    console.info(`${type} ${retiredId}`);
  }
});
