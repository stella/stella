import { panic } from "better-result";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

/**
 * The one writer of a projection state's work outside a reservation, through
 * the status-transition owner, and the one quarantine of a state whose
 * canonical row cannot become projection input. It sits below the projection
 * store and the desired-state writers so that each reaches it: the
 * bootstrap, the canonical writers, settlement and the operator's requeue
 * all move a state's work through here.
 */
import { lifecycleIs } from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import { corpusIndexProjectionStates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  corpusProjectionStateNamesStalledCopy,
  lockCorpusProjectionNamedCopiesForShare,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import {
  defineScopedTransitions,
  transitionScopedBatch,
} from "@/api/lib/db/transitions";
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
 * The work moves the transition owner makes outside a reservation: a
 * requeue returns a blocked state to the queue, and a quarantine blocks a
 * state from any work, a state blocked for another failure included. The
 * other work writers (reservation, failure classification, the desired
 * writer's reset) still write the column directly.
 */
const CORPUS_PROJECTION_STATE_WORK_MOVES = defineScopedTransitions({
  table: corpusIndexProjectionStates,
  key: "entityId",
  scope: ["family", "generation"],
  stateColumn: "workStatus",
  edges: {
    eligible: ["blocked"],
    retry_scheduled: ["blocked"],
    repair_scheduled: ["blocked"],
    blocked: ["eligible", "blocked"],
  },
  initial: ["eligible"],
});

/**
 * The one writer of a state's work outside a reservation
 * (`CorpusProjectionStateWorkMove`), made by the transition owner
 * (`CORPUS_PROJECTION_STATE_WORK_MOVES`) over the states read first. The
 * caller holds the states' row locks, so each stays as read, and says how
 * the move is audited (`recordStateWorkAuditEvent`, given the states that
 * moved, in the same transaction); returns the states it moved. A state that
 * names a copy whose cleanup stalled is passed by: the database guard
 * refuses its every write (`corpusProjectionStateNamesStalledCopy`), and one
 * such state must not fail the statement that moves the others. The named
 * copies are share-locked before the read, so none stalls before the write.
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
  const updatedAt = testNow ?? (await readPostgresClock(tx));
  // The copies these states name, held after the states in the projection
  // lock order: no cleanup can stall one between the read below and the
  // transition, so a state the read passes by is the one the guard refuses.
  await lockCorpusProjectionNamedCopiesForShare(tx, {
    family,
    generations,
    entityIds,
  });
  // The states the move takes, under the row locks the caller holds, so
  // each stays as read until the transition below writes it.
  const candidates = await tx
    .select({
      entityId: states.entityId,
      generation: states.generation,
      indexId: states.desiredIndexId,
    })
    .from(states)
    .where(
      and(
        eq(states.family, family),
        inArray(states.generation, [...generations]),
        inArray(states.entityId, [...entityIds]),
        sql`NOT ${corpusProjectionStateNamesStalledCopy}`,
        quarantine === null
          ? corpusIndexProjectionIsBlocked(states.workStatus)
          : and(
              // Each refused state alone: a generation that derives the row
              // is never blocked over another generation's refusal.
              anyOf(
                quarantine.map(({ generation, entityId }) =>
                  and(
                    eq(states.generation, generation),
                    eq(states.entityId, entityId),
                  ),
                ),
              ),
              lifecycleIs(states.desiredAction, "upsert"),
              sql`NOT (${corpusIndexProjectionIsBlocked(states.workStatus)} AND ${states.lastFailureKind} IS NOT DISTINCT FROM 'canonical_invalid')`,
            ),
      ),
    )
    .orderBy(asc(states.entityId), asc(states.generation))
    // One state per generation and entity the move names, at most.
    .limit(generations.length * entityIds.length);
  if (candidates.length === 0) {
    return [];
  }
  const stateKey = (generation: unknown, entityId: unknown) =>
    JSON.stringify([String(generation), String(entityId)]);
  const indexIds = new Map(
    candidates.map(({ generation, entityId, indexId }) => [
      stateKey(generation, entityId),
      indexId,
    ]),
  );
  const identities = candidates.map(({ generation, entityId }) => ({
    family,
    generation,
    entityId,
  }));
  // Only the work columns: the desired state is never written here.
  const changed =
    quarantine === null
      ? await transitionScopedBatch({
          tx,
          spec: CORPUS_PROJECTION_STATE_WORK_MOVES,
          identities,
          options: {
            from: ["blocked"],
            to: "eligible",
            set: {
              retryNotBefore: null,
              failureAttempts: 0,
              noProgressAttempts: 0,
              lastFailureKind: null,
              lastFailureMessage: null,
              updatedAt,
            },
          },
          recordTransitionAuditEvent: () => undefined,
        })
      : await transitionScopedBatch({
          tx,
          spec: CORPUS_PROJECTION_STATE_WORK_MOVES,
          identities,
          options: {
            from: [
              "eligible",
              "retry_scheduled",
              "repair_scheduled",
              "blocked",
            ],
            to: "blocked",
            set: {
              retryNotBefore: null,
              failureAttempts: sql<number>`${sql.identifier(states.failureAttempts.name)} + 1`,
              lastFailureKind: "canonical_invalid",
              lastFailureMessage: sqlCaseFragment({
                // Cut to the column as every failure write is; the record's
                // derivation prefix leads it, so the cut keeps it whole.
                branches: quarantine.map(
                  ({ generation, entityId, message }) =>
                    sql`WHEN ${sql.identifier(states.generation.name)} = ${generation} AND ${sql.identifier(states.entityId.name)} = ${entityId}::uuid THEN ${message.slice(0, 2048)}::text`,
                ),
                fallback: sql`${sql.identifier(states.lastFailureMessage.name)}`,
              }),
              updatedAt,
            },
          },
          recordTransitionAuditEvent: () => undefined,
        });
  const moved = changed.map(({ identity }) => {
    const { generation, entityId } = identity;
    if (typeof generation !== "string" || typeof entityId !== "string") {
      return panic("A moved projection state returned no identity");
    }
    return {
      entityId,
      generation,
      indexId: indexIds.get(stateKey(generation, entityId)) ?? null,
    };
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
 * projection input: every canonical writer, the bootstrap, and settlement
 * once it has cancelled the leased revision of a row its re-derivation still
 * refuses. Each refused state, in its generation alone, is blocked as
 * `canonical_invalid` under the running derivation's message and logged,
 * its desired state left as the caller wrote it. A canonical writer writes
 * the seed (`corpusProjectionQuarantineSeed`), which no derivation produces,
 * so the requeue that ends the quarantine always leaves work that derives
 * the row again; settlement leaves the leased tuple, whose message names the
 * derivation that refused it. Returns each state it quarantined, by
 * generation and entity.
 */
export const quarantineCanonicalInvalidCorpusProjectionStatesTx = async (
  tx: Transaction,
  {
    family,
    refusals,
    testNow,
  }: {
    family: CorpusFamily;
    refusals: readonly CorpusProjectionStateRefusal[];
    /** Deterministic database-test clock; production reads PostgreSQL. */
    testNow?: Date | undefined;
  },
): Promise<readonly { generation: string; entityId: string }[]> => {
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
    testNow,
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
  return moved.map(({ generation, entityId }) => ({ generation, entityId }));
};
