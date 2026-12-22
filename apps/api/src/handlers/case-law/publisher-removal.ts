import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { pushEach } from "@stll/collections";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
} from "@/api/db/schema";
import { redactCaseLawDecisionWithSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import { removeCaseLawDerivedRowsTx } from "@/api/handlers/case-law/removal-stores";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { invalidateCaseLawRemovalSnapshotsTx } from "@/api/lib/case-law/removal-snapshots";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawRemovalSource,
} from "@/api/lib/db/aggregate-lock";
import { corpusProjectionRemovalIsPendingTx } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { eraseDecisionReconciliationPayloadsTx } from "@/api/lib/legal-search/reconciliation-store";
import type { RemovalEvidence } from "@/api/lib/legal-search/removal-evidence";
import { clearOwnedErasureRecoveryTx } from "@/api/lib/legal-search/removal-reconciliation-store";
import type { RemovalRetryItem } from "@/api/lib/legal-search/removal-reconciliation-store";

type PublisherRemovalOptions = {
  retryItem?: RemovalRetryItem | undefined;
  scopedDb: ScopedDb;
  decisionId: SafeId<"caseLawDecision">;
  evidence: RemovalEvidence;
  redact?: typeof redactCaseLawDecisionWithSupplementHolders;
};

/** Replay includes already fenced identities until their external erasure settles. */
export const removePublisherDecision = async ({
  scopedDb,
  decisionId,
  evidence,
  retryItem,
  redact = redactCaseLawDecisionWithSupplementHolders,
}: PublisherRemovalOptions) => {
  const redacted = await redact({
    scopedDb,
    decisionId,
    // A publisher took the record down: final, never removable.
    reason: "takedown",
    evidence,
    retryItem,
    leaseWaitMs: 0,
    deferRecoverySettlement: true,
  });
  if (redacted.isErr()) {
    return redacted;
  }
  if (redacted.value.redaction.type === "superseded") {
    return Result.ok(redacted.value.redaction);
  }
  if (redacted.value.redaction.type === "not-found") {
    return Result.ok({ type: "removed" as const });
  }
  const projectionPending = await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) => {
      const alias = (
        await tx
          .select({ id: caseLawDecisionAliases.canonicalDecisionId })
          .from(caseLawDecisionAliases)
          .where(eq(caseLawDecisionAliases.retiredDecisionId, decisionId))
          .limit(1)
      ).at(0);
      const canonicalId = alias?.id ?? decisionId;
      const aliases = await tx
        .select({ id: caseLawDecisionAliases.retiredDecisionId })
        .from(caseLawDecisionAliases)
        .where(eq(caseLawDecisionAliases.canonicalDecisionId, canonicalId));
      const ids = [canonicalId, ...aliases.map(({ id }) => id)];
      // The removal source before its decision rows, the order projection
      // writers lock a source and its decisions in; the recovery's clear
      // below finds it already held.
      const recovery = redacted.value.ownedRecovery;
      if (recovery !== undefined) {
        await lockCaseLawRemovalSource({ tx, sourceId: recovery.sourceId });
      }
      await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: ids });
      const rows = await tx
        .select({
          id: caseLawDecisions.id,
          sourceId: caseLawDecisions.sourceId,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          country: caseLawDecisions.country,
          redactedAt: caseLawDecisions.redactedAt,
        })
        .from(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, ids));
      const identities = await tx
        .select({
          sourceId: caseLawDecisionSourceIdentities.sourceId,
          sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(inArray(caseLawDecisionSourceIdentities.decisionId, ids));
      // A copy another source held as an attachment to this decision is
      // the same decision: its listed payloads go with it.
      pushEach(
        identities,
        await tx
          .select({
            sourceId: caseLawHeldDecisionAttachments.sourceId,
            sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
          })
          .from(caseLawHeldDecisionAttachments)
          .where(inArray(caseLawHeldDecisionAttachments.hostDecisionId, ids)),
      );
      for (const row of rows) {
        if (row.redactedAt === null) {
          panic("Publisher removal requires a fenced decision");
        }
        if (row.sourceDocumentId !== null) {
          identities.push({
            sourceId: row.sourceId,
            sourceDocumentId: row.sourceDocumentId,
          });
        }
      }
      await eraseDecisionReconciliationPayloadsTx(tx, identities);
      const scrubbed = replayWrite(caseLawDecisions, {
        analysis: null,
        metadata: {},
        // The ordered source fingerprint remains a tombstone, not a new source observation.
        parsedSourceHash: null,
        parsedSourceHashVersion: null,
        parsedSourceRawS3Key: null,
      });
      const upload = (
        await tx
          .select({ id: caseLawCorpusUploadIntents.id })
          .from(caseLawCorpusUploadIntents)
          .where(inArray(caseLawCorpusUploadIntents.decisionId, ids))
          .limit(1)
      ).at(0);
      // The scrub and the derived rows go under the rows' resolution write,
      // after the row locks above: it reopens what the removed identifiers
      // and metadata answered or made ambiguous.
      await writeDecisionResolution(tx, ids, async (removalTx) => {
        // audit: skip — the canonical redaction records this removal in case_law_index_jobs.
        await removalTx
          .update(caseLawDecisions)
          .set(scrubbed.set)
          .where(and(scrubbed.setWhere, inArray(caseLawDecisions.id, ids)));
        for (const row of rows) {
          // db-await-in-loop: each fenced identity is scrubbed in stable row order.
          await removeCaseLawDerivedRowsTx(removalTx, row.id);
          // db-await-in-loop: snapshots are invalidated atomically with the removed inputs.
          await invalidateCaseLawRemovalSnapshotsTx(removalTx, {
            id: row.sourceId,
            country: row.country,
          });
          // db-await-in-loop: every canonical row mutation reaches its write extension.
          await runDecisionWriteExtension(removalTx, row.id);
        }
        return { value: undefined, written: writtenDecisions(rows) };
      });
      const pending =
        upload !== undefined ||
        (await corpusProjectionRemovalIsPendingTx(tx, ids));
      if (!pending && redacted.value.ownedRecovery !== undefined) {
        await clearOwnedErasureRecoveryTx(tx, redacted.value.ownedRecovery);
      }
      return pending;
    },
  );
  const { redaction, holdsSettled } = redacted.value;
  switch (redaction.type) {
    case "corpus-objects-remain":
      return Result.ok({ type: "pending" as const });
    case "redacted":
      return Result.ok({
        type:
          projectionPending ||
          redaction.legacyRaw === "pending" ||
          !holdsSettled
            ? ("pending" as const)
            : ("removed" as const),
      });
    default:
      redaction satisfies never;
      return panic("Unhandled publisher removal outcome");
  }
};
