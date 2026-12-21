import { panic, Result, TaggedError } from "better-result";
import { and, count, eq, or, sql } from "drizzle-orm";

import {
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  type CorpusFamily,
  parseCorpusIndexClusterForGeneration,
  type QuickwitCluster,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  beginCorpusIndexDateWalksTx,
  corpusIndexDateWalkedRoutes,
} from "@/api/lib/legal-search/corpus-index-date-walk-gate";
import { clearJurisdictionServingTx } from "@/api/lib/legal-search/corpus-index-jurisdiction-serving-store";
import {
  type CorpusIndexManifest,
  corpusIndexManifestDigest,
  corpusIndexManifestIsPartial,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexProjectionErasureIsPending } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

type GenerationTargetFor<TManifest extends CorpusIndexManifest> =
  TManifest extends CorpusIndexManifest
    ? Pick<TManifest, "family" | "generation">
    : never;

export type CorpusIndexGenerationTarget =
  GenerationTargetFor<CorpusIndexManifest>;

export type ServingCorpusIndexGeneration = {
  family: CorpusFamily;
  generation: string;
  cluster: QuickwitCluster;
};

const CORPUS_INDEX_SOURCE_TABLES = {
  case_law: caseLawSources,
  legislation: legislationSources,
} as const satisfies Record<
  CorpusFamily,
  typeof caseLawSources | typeof legislationSources
>;

/**
 * Fence activation against canonical writers. Writers share-lock their source
 * before checking the registry; the short table fence also covers a source
 * inserted concurrently with first activation.
 */
export const lockCorpusIndexGenerationActivationTx = async (
  tx: Transaction,
  family: CorpusFamily,
): Promise<void> => {
  await tx.execute(
    sql`LOCK TABLE ${CORPUS_INDEX_SOURCE_TABLES[family]} IN EXCLUSIVE MODE`,
  );
};

type CorpusIndexGenerationReadTransaction = Pick<Transaction, "select">;
type CorpusIndexGenerationRow = typeof corpusIndexGenerations.$inferSelect;
type CorpusIndexGenerationContractRow = Pick<
  CorpusIndexGenerationRow,
  "cluster" | "family" | "generation" | "manifestDigest" | "status"
>;

export const requireRegisteredCorpusIndexManifest = ({
  family,
  generation,
  manifestDigest,
}: CorpusIndexGenerationContractRow): CorpusIndexManifest => {
  const manifest = requireCorpusIndexManifest(family, generation);
  const expectedDigest = corpusIndexManifestDigest(manifest);
  if (manifestDigest !== expectedDigest) {
    return panic(
      `Corpus generation contract mismatch: ${family}/${generation}`,
    );
  }
  return manifest;
};

const requireServingCorpusIndexGeneration = (
  row: CorpusIndexGenerationContractRow,
  family: CorpusFamily,
): ServingCorpusIndexGeneration => {
  if (row.family !== family || row.status !== "serving") {
    return panic(`Serving corpus generation row is malformed: ${family}`);
  }
  // A row naming a generation the contract does not declare routes nowhere,
  // so it cannot be served.
  if (parseCorpusIndexClusterForGeneration(family, row.generation) === null) {
    return panic(
      `Serving corpus generation is not declared: ${family}/${row.generation}`,
    );
  }
  requireRegisteredCorpusIndexManifest(row);
  return {
    family,
    generation: row.generation,
    cluster: row.cluster,
  };
};

/**
 * The family has no serving generation: nothing has been promoted yet, so
 * there is no index to search. A state of the deployment, not a defect; every
 * search answers it as the search index being unavailable.
 */
export class CorpusServingGenerationAbsentError extends TaggedError(
  "CorpusServingGenerationAbsentError",
)<{ message: string; family: CorpusFamily }> {}

/**
 * Read the one database-authoritative generation and closed cluster route.
 * No serving row is an expected state (`CorpusServingGenerationAbsentError`);
 * more than one, or one naming an undeclared generation, breaks the
 * activation invariant and panics.
 */
export const readServingCorpusIndexGenerationTx = async (
  tx: CorpusIndexGenerationReadTransaction,
  family: CorpusFamily,
): Promise<
  Result<ServingCorpusIndexGeneration, CorpusServingGenerationAbsentError>
> => {
  const rows = await tx
    .select({
      cluster: corpusIndexGenerations.cluster,
      family: corpusIndexGenerations.family,
      generation: corpusIndexGenerations.generation,
      manifestDigest: corpusIndexGenerations.manifestDigest,
      status: corpusIndexGenerations.status,
    })
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, family),
        eq(corpusIndexGenerations.status, "serving"),
      ),
    )
    .limit(2);
  const [row, ...others] = rows;
  if (row === undefined) {
    return Result.err(
      new CorpusServingGenerationAbsentError({
        message: `No serving corpus generation: ${family}`,
        family,
      }),
    );
  }
  if (others.length > 0) {
    return panic(`Expected one serving corpus generation: ${family}`);
  }
  return Result.ok(requireServingCorpusIndexGeneration(row, family));
};

const requireActiveGenerationTarget = (
  row: CorpusIndexGenerationContractRow,
  target: { family: CorpusFamily; generation: string },
): void => {
  // As above: an undeclared generation is not a target anything can route to.
  if (
    parseCorpusIndexClusterForGeneration(target.family, target.generation) ===
    null
  ) {
    panic(
      `Corpus serving target is not declared: ${target.family}/${target.generation}`,
    );
  }
  requireRegisteredCorpusIndexManifest(row);
};

/**
 * Register one immutable final-generation contract before any writer targets
 * it, and begin each walk by decision date it declares
 * (`corpus-index-route-date-walk.ts`). Replays converge; an existing retired
 * or mismatched binding fails closed.
 */
export const registerCorpusIndexGenerationTx = async (
  tx: Transaction,
  target: CorpusIndexGenerationTarget,
): Promise<CorpusIndexManifest> => {
  const manifest = requireCorpusIndexManifest(target.family, target.generation);
  const registered = (
    await tx
      .select()
      .from(corpusIndexGenerations)
      .where(
        and(
          eq(corpusIndexGenerations.family, manifest.family),
          eq(corpusIndexGenerations.generation, manifest.generation),
        ),
      )
      .limit(1)
  ).at(0);
  if (
    registered !== undefined &&
    (registered.status === "building" || registered.status === "serving")
  ) {
    return requireRegisteredCorpusIndexManifest(registered);
  }
  if (registered?.status === "retired") {
    // Terminal: a retired generation's indexes are gone and its writers are
    // refused, so it is never built again under the same name.
    return panic(
      `Corpus generation is retired and cannot be registered again; declare a new generation: ${target.family}/${target.generation}`,
    );
  }
  if (registered !== undefined) {
    return panic(
      `Active corpus generation registration failed: ${target.family}/${target.generation}`,
    );
  }
  await lockCorpusIndexGenerationActivationTx(tx, manifest.family);
  await tx
    .insert(corpusIndexGenerations)
    .values({
      family: manifest.family,
      generation: manifest.generation,
      cluster: manifest.cluster,
      manifestDigest: corpusIndexManifestDigest(manifest),
      status: "building",
    })
    .onConflictDoNothing();
  const rows = await tx
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, manifest.family),
        eq(corpusIndexGenerations.generation, manifest.generation),
      ),
    )
    .limit(1)
    .for("share");
  const row = rows.at(0);
  if (
    row === undefined ||
    (row.status !== "building" && row.status !== "serving")
  ) {
    return panic(
      `Active corpus generation registration failed: ${target.family}/${target.generation}`,
    );
  }
  // Before any writer can give one of their decisions a state.
  await beginCorpusIndexDateWalksTx(
    tx,
    manifest,
    corpusIndexDateWalkedRoutes(manifest),
  );
  return requireRegisteredCorpusIndexManifest(row);
};

const ORPHAN_ERASE_POLICY = {
  // Decisions can be removed on desired erase alone. Continuous removals
  // can keep erases pending indefinitely, and the reader joins canonical rows.
  case_law: "reader_join",
  legislation: "require_applied",
} as const satisfies Record<CorpusFamily, "reader_join" | "require_applied">;

export class CorpusOrphanErasesPendingError extends TaggedError(
  "CorpusOrphanErasesPendingError",
)<{ message: string; pending: number }> {}

// A generation can have many historical erases. Walk the pending index
// in key order and keep the existence test correlated (OFFSET 0), so a
// cardinality overestimate cannot turn it into a hash of the whole corpus.
export const pendingLegislationOrphanErases = (
  tx: Transaction,
  generation: string,
) => {
  const states = corpusIndexProjectionStates;
  return tx.select({ pending: count() }).from(sql`(
    SELECT ${states.entityId} AS entity_id FROM ${states}
    WHERE ${states.family} = 'legislation' AND ${states.generation} = ${generation}
      AND ${corpusIndexProjectionErasureIsPending(states)}
    ORDER BY ${states.updatedAt}, ${states.entityId}
  ) AS pending`).where(sql`NOT EXISTS (SELECT 1 FROM ${legislationDocuments}
    WHERE ${legislationDocuments.id} = pending.entity_id OFFSET 0)`);
};

/** Dry runs hold the projection fence but cannot take row locks (those assign an XID). */
export const requireRemovedDocumentsErasedTx = async (
  tx: Transaction,
  target: { family: CorpusFamily; generation: string },
) => {
  if (ORPHAN_ERASE_POLICY[target.family] === "require_applied") {
    const [row] = await pendingLegislationOrphanErases(tx, target.generation);
    if (!row || !Number.isSafeInteger(row.pending) || row.pending < 0) {
      return panic("Invalid pending legislation erase count");
    }
    if (row.pending > 0) {
      // Both callers must abort their transaction before writing a receipt.
      return abortTransaction(
        new CorpusOrphanErasesPendingError({
          pending: row.pending,
          message: `${row.pending} erases for removed legislation documents are pending. Wait for projection cleanup to settle, then retry the switch.`,
        }),
      );
    }
  }
};

/**
 * Atomically flip one family to a registered generation. The generation that
 * served before stays `building`: it keeps taking every change, so the same
 * guarded flip (`corpus-index-generation-flip.ts`) can move readers back to it.
 * Families route and roll back independently; retired generations cannot be
 * resurrected.
 */
export const setServingCorpusIndexGenerationTx = async (
  tx: Transaction,
  target: { family: CorpusFamily; generation: string },
): Promise<ServingCorpusIndexGeneration> => {
  const rows = await tx
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        or(
          eq(corpusIndexGenerations.generation, target.generation),
          eq(corpusIndexGenerations.status, "serving"),
        ),
      ),
    )
    .orderBy(corpusIndexGenerations.generation)
    .limit(2)
    .for("update");
  const targetRow = rows.find((row) => row.generation === target.generation);
  if (
    targetRow === undefined ||
    (targetRow.status !== "building" && targetRow.status !== "serving")
  ) {
    return panic(
      `Corpus serving target is not reconciled: ${target.family}/${target.generation}`,
    );
  }
  requireActiveGenerationTarget(targetRow, target);
  // A partial generation holds some jurisdictions only. Promoting it would
  // retire the generation that holds all the others; it is attached to a
  // jurisdiction by the gated flip (`case-law-serving-flip.ts`) instead.
  if (
    corpusIndexManifestIsPartial(
      requireCorpusIndexManifest(target.family, target.generation),
    )
  ) {
    return panic(
      `A partial corpus generation cannot serve a family: ${target.family}/${target.generation}`,
    );
  }
  if (targetRow.status === "serving") {
    return requireServingCorpusIndexGeneration(targetRow, target.family);
  }
  await requireRemovedDocumentsErasedTx(tx, target);
  // A whole generation holds every jurisdiction itself, so no jurisdiction is
  // served by another generation once it serves.
  await clearJurisdictionServingTx(tx, target.family);
  await tx
    .update(corpusIndexGenerations)
    .set({ status: "building", updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        eq(corpusIndexGenerations.status, "serving"),
      ),
    );
  const promoted = await tx
    .update(corpusIndexGenerations)
    .set({ status: "serving", updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        eq(corpusIndexGenerations.generation, target.generation),
      ),
    )
    .returning();
  const promotedRow = promoted.at(0);
  if (promoted.length !== 1 || promotedRow === undefined) {
    return panic(
      `Corpus serving target was lost: ${target.family}/${target.generation}`,
    );
  }
  return requireServingCorpusIndexGeneration(promotedRow, target.family);
};

const CORPUS_INDEX_GENERATION_REBUILD_MAX_BATCH_SIZE = 10_000;

const validateRebuildBatchSize = (limit: number): number => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CORPUS_INDEX_GENERATION_REBUILD_MAX_BATCH_SIZE
  ) {
    return panic(
      `Corpus generation rebuild limit must be 1..${CORPUS_INDEX_GENERATION_REBUILD_MAX_BATCH_SIZE}`,
    );
  }
  return limit;
};

const requireRebuildTarget = async (
  tx: Transaction,
  target: CorpusIndexGenerationTarget,
  status: "building" | "retiring",
) => {
  const row = (
    await tx
      .select()
      .from(corpusIndexGenerations)
      .where(
        and(
          eq(corpusIndexGenerations.family, target.family),
          eq(corpusIndexGenerations.generation, target.generation),
        ),
      )
      .limit(1)
      .for("update")
  ).at(0);
  if (row?.status !== status) {
    return panic(
      `Corpus generation rebuild requires ${status}: ${target.family}/${target.generation}`,
    );
  }
  return row;
};

/** Remove one non-serving generation from the active projection set. */
export const beginCorpusIndexGenerationRebuildTx = async (
  tx: Transaction,
  target: CorpusIndexGenerationTarget,
): Promise<void> => {
  const row = await requireRebuildTarget(tx, target, "building");
  requireRegisteredCorpusIndexManifest(row);
  const retired = await tx
    .update(corpusIndexGenerations)
    .set({ status: "retiring", updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        eq(corpusIndexGenerations.generation, target.generation),
        eq(corpusIndexGenerations.status, "building"),
      ),
    )
    .returning({ generation: corpusIndexGenerations.generation });
  if (retired.length !== 1) {
    panic(
      `Corpus generation rebuild lost its target: ${target.family}/${target.generation}`,
    );
  }
};

type CorpusIndexGenerationRebuildStep =
  | { status: "deleted_history"; stateCount: number; intentCount: number }
  | { status: "empty"; count: 0 };

/** Delete one bounded projection-history page from a retiring generation. */
export const deleteCorpusIndexGenerationProjectionBatchTx = async (
  tx: Transaction,
  target: CorpusIndexGenerationTarget,
  requestedLimit: number,
): Promise<CorpusIndexGenerationRebuildStep> => {
  const limit = validateRebuildBatchSize(requestedLimit);
  await requireRebuildTarget(tx, target, "retiring");
  const purged = await tx.execute(sql`
    SELECT deleted_state_count, deleted_intent_count
      FROM public.purge_rebuilding_corpus_index_projection_history(
        ${target.family}, ${target.generation}, ${limit}
      )
  `);
  const row = executedRows(purged).at(0);
  if (
    !isRecord(row) ||
    typeof row["deleted_state_count"] !== "number" ||
    typeof row["deleted_intent_count"] !== "number"
  ) {
    return panic("Corpus generation rebuild purge result is malformed");
  }
  const stateCount = row["deleted_state_count"];
  const intentCount = row["deleted_intent_count"];
  return stateCount > 0 || intentCount > 0
    ? { status: "deleted_history", stateCount, intentCount }
    : { status: "empty", count: 0 };
};

/** Replace one empty, non-serving registration with its current manifest. */
export const completeCorpusIndexGenerationRebuildTx = async (
  tx: Transaction,
  target: CorpusIndexGenerationTarget,
): Promise<void> => {
  await lockCorpusIndexGenerationActivationTx(tx, target.family);
  await requireRebuildTarget(tx, target, "retiring");
  // sql-perf-allow: bounded by one family and generation pair in each indexed probe
  const remaining = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1
        FROM ${corpusIndexProjectionStates}
       WHERE family = ${target.family}
         AND generation = ${target.generation}
    ) OR EXISTS (
      SELECT 1
        FROM ${corpusIndexProjectionIntents}
       WHERE family = ${target.family}
         AND generation = ${target.generation}
    ) AS present
  `);
  const remainingRow = executedRows(remaining).at(0);
  if (!isRecord(remainingRow) || remainingRow["present"] !== false) {
    panic(
      `Corpus generation rebuild state is not empty: ${target.family}/${target.generation}`,
    );
  }
  const removed = await tx
    .delete(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        eq(corpusIndexGenerations.generation, target.generation),
        eq(corpusIndexGenerations.status, "retiring"),
      ),
    )
    .returning({ generation: corpusIndexGenerations.generation });
  if (removed.length !== 1) {
    panic(
      `Corpus generation rebuild lost its registration: ${target.family}/${target.generation}`,
    );
  }
  await registerCorpusIndexGenerationTx(tx, target);
};

/**
 * Move one building generation to retired, with its receipt, in the caller's
 * transaction. The caller holds the activation and exclusive projection
 * fences and has decided the retire (`corpus-index-generation-retire.ts`);
 * the transition records its system audit run in the same transaction.
 * Retired is terminal: no writer projects the generation from this commit
 * on, the database refuses any state or revision written to it, and neither
 * registration nor a rebuild accepts it again.
 */
export const markCorpusIndexGenerationRetiredTx = async (
  tx: Transaction,
  target: { family: CorpusFamily; generation: string },
  receipt: { actor: string; reason: string },
): Promise<{ retiredAt: Date }> => {
  const retired = await tx
    .update(corpusIndexGenerations)
    .set({
      status: "retired",
      retiredAt: sql`statement_timestamp()`,
      retireActor: receipt.actor,
      retireReason: receipt.reason,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        eq(corpusIndexGenerations.generation, target.generation),
        eq(corpusIndexGenerations.status, "building"),
      ),
    )
    .returning({ retiredAt: corpusIndexGenerations.retiredAt });
  const retiredAt = retired.length === 1 ? retired.at(0)?.retiredAt : null;
  if (!(retiredAt instanceof Date)) {
    return panic(
      `Corpus generation retire lost its building target: ${target.family}/${target.generation}`,
    );
  }
  await recordSystemAudit(tx, "system:corpus-generation-retire", {
    subject: createSafeId<"systemScriptRun">(),
    counts: {
      retired: 1,
      deletedIndexes: 0,
      deletedStates: 0,
      deletedIntents: 0,
      deletedDeleteTasks: 0,
      deletedRevisions: 0,
    },
  });
  return { retiredAt };
};
