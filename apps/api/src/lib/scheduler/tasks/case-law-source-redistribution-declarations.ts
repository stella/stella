/**
 * The redistribution mirror's second stage: when a source's policy comes to
 * withhold redistribution, withdraw the identifiers its held-decision
 * attachments declared on host decisions. A system module of the mirror's
 * audit actor: each mirror step records its counts in the same transaction.
 */
import { panic } from "better-result";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withdrawHostAttachmentIdentifiersTx } from "@/api/lib/case-law/attachment-identifier-claims";
import {
  type ExclusiveCitationGraphTransaction,
  tryCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockCaseLawDecisionRows,
  lockCaseLawHeldAttachmentDeclarations,
  shareCaseLawSourcePolicy,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import {
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
  lockActiveCorpusProjectionSourceByIdTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";

const declaringAttachment = (sourceId: SafeId<"caseLawSource">) =>
  and(
    eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
    sql`${caseLawHeldDecisionAttachments.declaredIdentifiers} <> '[]'::jsonb`,
  );

/**
 * Whether a source withholds redistribution, by the predicate public reads
 * apply, so the sweep, this stage and every reader agree on every descriptor.
 */
const withholdsSql = sql<boolean>`(${redistributableCaseLawSourceFor(caseLawSources.descriptor)}) IS NOT TRUE`;

/** The walked source's row, read by the raw id the mirror's checkpoint holds. */
const walkedSourceTx = async (tx: Transaction, walkedSourceId: string) =>
  (
    await tx
      .select({ id: caseLawSources.id, withholds: withholdsSql })
      .from(caseLawSources)
      .where(sql`${caseLawSources.id} = ${walkedSourceId}::uuid`)
      .limit(1)
  ).at(0);

/**
 * Whether a source withholds redistribution and still declares identifiers
 * on some host, read without the citation graph. A declaration this read
 * misses is found by the mirror's next sweep.
 */
const sourceOwesDeclarationWithdrawalTx = async (
  tx: Transaction,
  walkedSourceId: string,
): Promise<boolean> => {
  const source = await walkedSourceTx(tx, walkedSourceId);
  if (source === undefined || !source.withholds) {
    return false;
  }
  // Only an attachment whose host exists has anything to withdraw.
  const declaring = await tx
    .select({ sourceId: caseLawHeldDecisionAttachments.sourceId })
    .from(caseLawHeldDecisionAttachments)
    .innerJoin(
      caseLawDecisions,
      eq(caseLawDecisions.id, caseLawHeldDecisionAttachments.hostDecisionId),
    )
    .where(declaringAttachment(source.id))
    .limit(1);
  return declaring.length > 0;
};

/**
 * The first source, by id, whose policy withholds redistribution and that
 * still declares identifiers on an existing host. The mirror looks for one
 * on every idle pass, not only after a policy change, so a declaration that
 * lands after its walk (from a writer that read the earlier policy, or a
 * walk that ended without this stage) is withdrawn on the next pass.
 */
export const nextSourceOwingDeclarationWithdrawalTx = async (
  tx: Transaction,
): Promise<{ sourceId: string; epoch: number } | undefined> =>
  v.parse(
    v.optional(v.object({ sourceId: v.string(), epoch: v.number() })),
    executedRows(
      // The attachments force row security for the ingestion role.
      await asIngestionRole(
        tx,
        async () =>
          await tx.execute(sql`
        SELECT
          source.id::text AS "sourceId",
          source.redistribution_mirrored_epoch::double precision AS epoch
        FROM ${caseLawSources} AS source
        WHERE ${redistributableCaseLawSourceFor(sql.raw("source.descriptor"))} IS NOT TRUE
          -- A source with a policy change owed is left to its own walk; the
          -- sweep settles only the epoch already mirrored, so it changes
          -- nothing a decisions walk owns.
          AND source.redistribution_mirrored_epoch >= source.redistribution_epoch
          AND EXISTS (
            SELECT 1
            FROM ${caseLawHeldDecisionAttachments} AS attachment
            JOIN ${caseLawDecisions} AS host
              ON host.id = attachment.host_decision_id
            WHERE attachment.source_id = source.id
              AND attachment.declared_identifiers <> '[]'::jsonb
          )
        ORDER BY source.id
        LIMIT 1
      `),
      ),
    ).at(0),
  );

/** What one withdrawal cleared: attachments, and host identifiers removed. */
type DeclarationWithdrawal = {
  attachments: number;
  identifiers: number;
  reopenedCitations: number;
  queuedHosts: number;
};

/**
 * Withdraws what a source whose policy no longer allows redistribution
 * declared on its hosts, for the redistribution mirror: at most `size`
 * attachments, all under one host source, per call. Zero attachments means
 * none is left.
 */
const withdrawWithheldSourceDeclarationsTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  { walkedSourceId, size }: { walkedSourceId: string; size: number },
): Promise<DeclarationWithdrawal> => {
  const none = {
    attachments: 0,
    identifiers: 0,
    reopenedCitations: 0,
    queuedHosts: 0,
  };
  const walked = await walkedSourceTx(tx, walkedSourceId);
  if (walked === undefined) {
    return none;
  }
  const sourceId = walked.id;
  // The step took the share lock a policy change waits for before the graph,
  // so a flip back to redistribution cannot slip in before the clear below.
  if (!walked.withholds) {
    return none;
  }
  const hostSource = (
    await tx
      .select({ sourceId: caseLawDecisions.sourceId })
      .from(caseLawHeldDecisionAttachments)
      .innerJoin(
        caseLawDecisions,
        eq(caseLawDecisions.id, caseLawHeldDecisionAttachments.hostDecisionId),
      )
      .where(declaringAttachment(sourceId))
      // Any one host source per batch: the first declaring attachment in
      // the declaring index's order, read without visiting the others.
      .orderBy(asc(caseLawHeldDecisionAttachments.sourceDocumentId))
      .limit(1)
  ).at(0)?.sourceId;
  if (hostSource === undefined) {
    return none;
  }
  // Source lock before the row locks, the order every attachment writer
  // takes them in.
  const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
    family: "case_law",
    sourceId: hostSource,
  });
  const batch = await tx
    .select({
      sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
      hostDecisionId: caseLawDecisions.id,
    })
    .from(caseLawHeldDecisionAttachments)
    .innerJoin(
      caseLawDecisions,
      eq(caseLawDecisions.id, caseLawHeldDecisionAttachments.hostDecisionId),
    )
    .where(
      and(
        declaringAttachment(sourceId),
        eq(caseLawDecisions.sourceId, hostSource),
      ),
    )
    .orderBy(asc(caseLawHeldDecisionAttachments.sourceDocumentId))
    .limit(Math.min(size, CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE));
  const hosts = [...new Set(batch.map(({ hostDecisionId }) => hostDecisionId))];
  if (hosts.length === 0) {
    // The graph lock held since the host source was found excludes every
    // other writer of these lists and of their host decisions.
    return panic("Declaring attachments vanished under the citation graph");
  }
  await lockCaseLawDecisionRows({ tx, decisionIds: hosts });
  // Read again under the host locks every attachment writer takes.
  const declared = await lockCaseLawHeldAttachmentDeclarations({
    tx,
    attachments: caseLawHeldDecisionAttachments,
    limit: batch.length,
    declaring:
      and(
        declaringAttachment(sourceId),
        inArray(
          caseLawHeldDecisionAttachments.sourceDocumentId,
          batch.map(({ sourceDocumentId }) => sourceDocumentId),
        ),
        inArray(caseLawHeldDecisionAttachments.hostDecisionId, hosts),
      ) ?? sql`false`,
  });
  if (declared.length !== batch.length) {
    return panic("Declaring attachments changed under the citation graph");
  }
  const cleared = replayWrite(
    caseLawHeldDecisionAttachments,
    { declaredIdentifiers: [] },
    {
      modifiedAt: {
        column: caseLawHeldDecisionAttachments.updatedAt,
        value: sql`statement_timestamp()`,
      },
    },
  );
  // Audited by the mirror run that calls this step, in this transaction.
  await tx
    .update(caseLawHeldDecisionAttachments)
    .set(cleared.set)
    .where(
      and(
        eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
        inArray(
          caseLawHeldDecisionAttachments.sourceDocumentId,
          declared.map(({ sourceDocumentId }) => sourceDocumentId),
        ),
        cleared.setWhere,
      ),
    );
  // The mirror run records the reopened count in its own audit record. The
  // hosts' identifiers go under their resolution write, which decides the
  // citations reopened inline now; hosts past the write's budget wait,
  // hidden, for the drain.
  const withdrawal = await writeDecisionResolution(
    tx,
    hosts,
    async (hostTx) => {
      const removed = await withdrawHostAttachmentIdentifiersTx(
        hostTx,
        declared.flatMap(({ hostDecisionId, declaredIdentifiers }) =>
          hostDecisionId === null
            ? []
            : declaredIdentifiers.map((identifier) => ({
                decisionId: hostDecisionId,
                ...identifier,
              })),
        ),
      );
      return { value: removed.length, written: writtenDecisions(removed) };
    },
    { countedInputs: "kept", recordReopened: () => undefined },
  );
  // The search document is built from the host's identifiers.
  if (projectionLock !== null) {
    await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock: projectionLock,
      sourceId: hostSource,
      decisionIds: hosts,
    });
  }
  return {
    attachments: declared.length,
    identifiers: withdrawal.value,
    reopenedCitations: withdrawal.reopened.reopened,
    queuedHosts: withdrawal.reopened.queuedHosts,
  };
};

/** What one redistribution-mirror step over a source's host declarations did. */
type DeclarationWithdrawalStep =
  | { type: "settled" }
  | { type: "busy" }
  | ({ type: "withdrawn" } & DeclarationWithdrawal);

/**
 * One redistribution-mirror step over the identifiers a source declared on
 * its hosts: settled when its policy allows redistribution or nothing is
 * left to withdraw, busy when another transaction holds the citation graph.
 * The caller's transaction has touched no decision, identifier or citation
 * row, so it may still be admitted to the graph.
 */
export const withdrawWithheldSourceDeclarationsStep = async (
  tx: Transaction,
  { walkedSourceId, size }: { walkedSourceId: string; size: number },
): Promise<DeclarationWithdrawalStep> => {
  // Most walks have nothing to withdraw and settle without the graph.
  if (
    !(await asIngestionRole(
      tx,
      async () => await sourceOwesDeclarationWithdrawalTx(tx, walkedSourceId),
    ))
  ) {
    return { type: "settled" };
  }
  // Graph writers take the graph before their source. Holding the source's
  // share lock first is safe here because the attempt below never waits: a
  // held graph declines it.
  const walked = await walkedSourceTx(tx, walkedSourceId);
  if (
    walked === undefined ||
    (await shareCaseLawSourcePolicy({ tx, sourceId: walked.id })) === undefined
  ) {
    return { type: "settled" };
  }
  const withdrawn = await tryCitationGraphTransaction<
    Transaction,
    DeclarationWithdrawal
  >(
    async (run) => await run(tx),
    // The mirror connects as the owner; the attachments, the queue and the
    // citation stats force row security for the ingestion role.
    async (graphTx) =>
      await asIngestionRole(
        graphTx,
        async () =>
          await withdrawWithheldSourceDeclarationsTx(graphTx, {
            walkedSourceId,
            size,
          }),
      ),
  );
  if (withdrawn === null) {
    return { type: "busy" };
  }
  return withdrawn.attachments === 0
    ? { type: "settled" }
    : { type: "withdrawn", ...withdrawn };
};
