/**
 * The redistribution mirror's third stage: a source of courts' own legal
 * sentences changed its policy, so the search documents of the decisions
 * those sentences are about are derived again, with or without them. The
 * public view follows the policy at once; a search document holds what it was
 * derived with. A system module of the mirror's audit actor: each mirror step
 * records its counts in the same transaction.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { tryCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { COURT_SENTENCE_SOURCE_KEYS } from "@/api/lib/case-law/court-sentences-sql";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import {
  lockCaseLawDecisionRows,
  lockCaseLawSourceRows,
} from "@/api/lib/db/aggregate-lock";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import {
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
  lockActiveCorpusProjectionSourceByIdTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";

type SentenceHostsPage =
  { type: "settled" } | { type: "derived"; after: string; hosts: number };

const deriveSentenceHostsTx = async (
  tx: Transaction,
  {
    sourceId,
    after,
    size,
  }: { sourceId: SafeId<"caseLawSource">; after: string; size: number },
): Promise<SentenceHostsPage> => {
  const attachedTo = caseLawHeldDecisionAttachments.hostDecisionId;
  const page = await tx
    .selectDistinct({ attachedTo })
    .from(caseLawHeldDecisionAttachments)
    .where(
      and(
        eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
        sql`${attachedTo} > ${after}::uuid`,
      ),
    )
    .orderBy(asc(attachedTo))
    .limit(Math.min(size, CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE));
  const attached = page.flatMap((row) =>
    row.attachedTo === null ? [] : [row.attachedTo],
  );
  const last = attached.at(-1);
  if (last === undefined) {
    return { type: "settled" };
  }
  // A host retired since is searched as the decision it was retired into.
  const hosts = await tx
    .select({ id: caseLawDecisions.id, sourceId: caseLawDecisions.sourceId })
    .from(caseLawDecisions)
    .where(
      sql`${caseLawDecisions.id} IN (${sql.join(
        attached.map((id) => canonicalDecisionIdSql(id)),
        sql`, `,
      )})`,
    )
    .limit(attached.length);
  const sourceIds = await lockCaseLawSourceRows({
    tx,
    sourceIds: [...new Set(hosts.map((host) => host.sourceId))],
    strength: "share",
  });
  await lockCaseLawDecisionRows({ tx, decisionIds: hosts.map(({ id }) => id) });
  const firstSourceId = sourceIds.at(0);
  // Every source is locked above; whether the family takes content is asked
  // once.
  const lock =
    firstSourceId === undefined
      ? null
      : await lockActiveCorpusProjectionSourceByIdTx(tx, {
          family: "case_law",
          sourceId: firstSourceId,
        });
  if (lock !== null) {
    for (const hostSourceId of sourceIds) {
      // db-await-in-loop: a batch is derived under one source's policy, and a transaction runs one at a time
      await synchronizeLockedCaseLawProjectionBatchTx(tx, {
        lock,
        sourceId: hostSourceId,
        decisionIds: hosts.flatMap((host) =>
          host.sourceId === hostSourceId ? [host.id] : [],
        ),
      });
    }
  }
  return { type: "derived", after: last, hosts: hosts.length };
};

/**
 * One redistribution-mirror step over the decisions a source's sentences are
 * about, in id order after `after`: settled when the source publishes none or
 * no decision is left, busy when another transaction holds the citation
 * graph. The caller's transaction has touched no decision, so it may still be
 * admitted to the graph.
 *
 * A decision's own writer derives under the row lock this step takes, so one
 * that read the earlier policy has committed before the step derives, and one
 * that starts later reads the current policy.
 */
export const deriveCourtSentenceHostsStep = async (
  tx: Transaction,
  {
    walkedSourceId,
    after,
    size,
  }: { walkedSourceId: string; after: string; size: number },
): Promise<SentenceHostsPage | { type: "busy" }> => {
  const source = (
    await tx
      .select({ id: caseLawSources.id })
      .from(caseLawSources)
      .where(
        and(
          sql`${caseLawSources.id} = ${walkedSourceId}::uuid`,
          inArray(caseLawSources.adapterKey, [...COURT_SENTENCE_SOURCE_KEYS]),
        ),
      )
      .limit(1)
  ).at(0);
  if (source === undefined) {
    return { type: "settled" };
  }
  const derived = await tryCitationGraphTransaction<
    Transaction,
    SentenceHostsPage
  >(
    async (run) => await run(tx),
    // The mirror connects as the owner; the attachments force row security
    // for the ingestion role.
    async (graphTx) =>
      await asIngestionRole(
        graphTx,
        async () =>
          await deriveSentenceHostsTx(graphTx, {
            sourceId: source.id,
            after,
            size,
          }),
      ),
  );
  return derived ?? { type: "busy" };
};
