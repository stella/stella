/**
 * The one writer of a projection state's work outside a reservation, and the
 * one quarantine of a state whose canonical row cannot become projection
 * input. It sits below the projection store and the desired-state writers so
 * that each reaches it: the bootstrap, the canonical writers and the
 * operator's requeue all move a state's work through here.
 */
import { panic } from "better-result";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import { corpusIndexProjectionStates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { corpusProjectionStateNamesStalledCopy } from "@/api/lib/db/aggregate-lock";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusProjectionCanonicalInvalid,
  corpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { logCorpusProjectionQuarantined } from "@/api/lib/legal-search/corpus-index-projection-quarantine-log";
import { corpusIndexProjectionIsBlocked } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/** PostgreSQL's clock, read once for every row a statement stamps. */
export const readPostgresClock = async (tx: Transaction): Promise<Date> => {
  const rows = await tx
    .select({ value: sql<Date | string>`clock_timestamp()` })
    .from(sql`(SELECT 1) AS projection_clock`);
  const raw = rows.at(0)?.value;
  const value = raw instanceof Date ? raw : new Date(raw ?? Number.NaN);
  if (!Number.isFinite(value.getTime())) {
    return panic("PostgreSQL did not return the projection clock");
  }
  return value;
};

/**
 * How states' work moves outside a reservation:
 * - `requeue` returns blocked states to the queue as fresh eligible ones, the
 *   shape a new desired state has; the next reservation takes each under a
 *   new revision. The caller has checked each is blocked.
 * - `quarantine` blocks the upsert state each refusal names, in its
 *   generation alone, as `canonical_invalid` under the refusal's message. An
 *   erasure needs no input from the row, so it stays runnable; a state
 *   already quarantined keeps its record. Its desired state is left as it
 *   is, which the database guard on a desired change requires of a write
 *   that does not reset the work.
 */
export type CorpusProjectionStateWorkMove =
  | { type: "requeue"; entityIds: readonly string[] }
  | {
      type: "quarantine";
      /** Each refused state, by generation and entity, with its message. */
      refusals: readonly {
        generation: string;
        entityId: string;
        message: string;
      }[];
    };

/** One state a work move changed. */
type CorpusProjectionStateWorkMoved = {
  entityId: string;
  generation: string;
  indexId: string | null;
};

/**
 * The one writer of a state's work outside a reservation
 * (`CorpusProjectionStateWorkMove`). The caller holds the states' row locks
 * and says how the move is audited (`recordStateWorkAuditEvent`, given the
 * states that moved, in the same transaction); returns the states it moved.
 * A state that names a copy whose cleanup stalled is passed by: the database
 * guard refuses its every write (`corpusProjectionStateNamesStalledCopy`),
 * and one such state must not fail the statement that moves the others.
 */
export const moveCorpusProjectionStatesWorkTx = async (
  tx: Transaction,
  {
    family,
    generations,
    move,
    testNow,
    recordStateWorkAuditEvent,
  }: {
    family: CorpusFamily;
    generations: readonly string[];
    move: CorpusProjectionStateWorkMove;
    /** Deterministic database-test clock; production reads PostgreSQL. */
    testNow?: Date | undefined;
    recordStateWorkAuditEvent: (
      tx: Transaction,
      moved: readonly CorpusProjectionStateWorkMoved[],
    ) => void | Promise<void>;
  },
): Promise<CorpusProjectionStateWorkMoved[]> => {
  const states = corpusIndexProjectionStates;
  const quarantine = move.type === "quarantine" ? move.refusals : null;
  const entityIds =
    move.type === "requeue"
      ? move.entityIds
      : [...new Set(move.refusals.map(({ entityId }) => entityId))];
  if (entityIds.length === 0 || generations.length === 0) {
    return [];
  }
  // Only the work columns: the desired state is never written here. Every
  // state the move takes differs in its work (a requeued one is blocked, a
  // quarantined one is not yet), so the distinctness predicate passes none.
  const work = replayWrite(
    states,
    {
      workStatus: quarantine === null ? "eligible" : "blocked",
      retryNotBefore: null,
      failureAttempts:
        quarantine === null ? 0 : sql<number>`${states.failureAttempts} + 1`,
      lastFailureKind: quarantine === null ? null : "canonical_invalid",
      lastFailureMessage:
        quarantine === null
          ? null
          : sqlCaseFragment({
              // Cut to the column as every failure write is; the record's
              // derivation prefix leads it, so the cut keeps it whole.
              branches: quarantine.map(
                ({ generation, entityId, message }) =>
                  sql`WHEN ${states.generation} = ${generation} AND ${states.entityId} = ${entityId} THEN ${message.slice(0, 2048)}::text`,
              ),
              fallback: sql`${states.lastFailureMessage}`,
            }),
    },
    {
      modifiedAt: {
        column: states.updatedAt,
        value: testNow ?? (await readPostgresClock(tx)),
      },
    },
  );
  const moved = await tx
    .update(states)
    .set(work.set)
    .where(
      and(
        eq(states.family, family),
        inArray(states.generation, [...generations]),
        inArray(states.entityId, [...entityIds]),
        sql`NOT ${corpusProjectionStateNamesStalledCopy}`,
        quarantine === null
          ? undefined
          : and(
              // Each refused state alone: a generation that derives the row
              // is never blocked over another generation's refusal.
              or(
                ...quarantine.map(({ generation, entityId }) =>
                  and(
                    eq(states.generation, generation),
                    eq(states.entityId, entityId),
                  ),
                ),
              ),
              eq(states.desiredAction, "upsert"),
              sql`NOT (${corpusIndexProjectionIsBlocked(states.workStatus)} AND ${states.lastFailureKind} IS NOT DISTINCT FROM 'canonical_invalid')`,
            ),
        work.setWhere,
      ),
    )
    .returning({
      entityId: states.entityId,
      generation: states.generation,
      indexId: states.desiredIndexId,
    });
  if (moved.length > 0) {
    await recordStateWorkAuditEvent(tx, moved);
  }
  return moved;
};

/** One generation's refusal of an entity's canonical row. */
export type CorpusProjectionStateRefusal = {
  generation: string;
  entityId: string;
  invalid: CorpusProjectionCanonicalInvalid;
};

const refusalKey = ({
  generation,
  entityId,
}: Pick<CorpusProjectionStateRefusal, "generation" | "entityId">) =>
  JSON.stringify([generation, entityId]);

/**
 * The one quarantine of the upsert states whose canonical rows cannot become
 * projection input, outside a reservation: every canonical writer and the
 * bootstrap. (Settlement blocks the one leased state it holds, as it
 * classifies the lease.) Each refused state, in its generation alone, is
 * blocked as `canonical_invalid` under the running derivation's message and
 * logged, its desired state left as the caller wrote it: the seed
 * (`corpusProjectionQuarantineSeed`), which no derivation produces, so the
 * requeue that ends the quarantine always leaves work that derives the row
 * again. Returns the entities it quarantined a state of.
 */
export const quarantineCanonicalInvalidCorpusProjectionStatesTx = async (
  tx: Transaction,
  {
    family,
    refusals,
  }: {
    family: CorpusFamily;
    refusals: readonly CorpusProjectionStateRefusal[];
  },
): Promise<ReadonlySet<string>> => {
  const reasons = new Map(
    refusals.map((refusal) => [refusalKey(refusal), refusal.invalid.code]),
  );
  const moved = await moveCorpusProjectionStatesWorkTx(tx, {
    family,
    generations: [...new Set(refusals.map(({ generation }) => generation))],
    move: {
      type: "quarantine",
      refusals: refusals.map(
        ({ generation, entityId, invalid: { code, reason } }) => ({
          generation,
          entityId,
          message: corpusProjectionQuarantineMessage({
            reason: code,
            detail: reason,
          }),
        }),
      ),
    },
    // Each quarantined state is logged below; the derived public corpus
    // projection holds no tenant data and the move has no actor.
    recordStateWorkAuditEvent: () => undefined,
  });
  for (const { entityId, generation, indexId } of moved) {
    logCorpusProjectionQuarantined({
      generation,
      indexId,
      entityId,
      reason:
        reasons.get(refusalKey({ generation, entityId })) ??
        panic(
          `Quarantined a state the derivation did not refuse: ${generation}/${entityId}`,
        ),
    });
  }
  return new Set(moved.map(({ entityId }) => entityId));
};
