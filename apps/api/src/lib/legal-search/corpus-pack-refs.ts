import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import {
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import {
  PACKED_LOCATION_PREFIX,
  packedLocationPackKeySql,
} from "@/api/lib/legal-search/corpus-location";
import type { PackMemberKind } from "@/api/lib/legal-search/corpus-pack";

/**
 * The decision row's live pointer for each pack member kind. A new member
 * kind does not typecheck until it names the column that keeps it alive.
 * `parsed_source_raw_s3_key` is parse provenance, not a live pointer.
 */
export const PACK_MEMBER_POINTER = {
  text: caseLawDecisions.textS3Key,
  sections: caseLawDecisions.normalizedS3Key,
  ast: caseLawDecisions.astS3Key,
  raw: caseLawDecisions.sourceRawS3Key,
} as const satisfies Record<PackMemberKind, PgColumn>;

const POINTERS = Object.entries(PACK_MEMBER_POINTER);

const idArray = (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  sql`ARRAY[${sql.join(
    decisionIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

/**
 * Record which pack each of these decisions' rows now addresses, every
 * member kind, from the pointers the rows hold in this transaction. Call it
 * in the transaction that writes those pointers, after the write; an update
 * of existing rows calls it through {@link recordMovedCorpusPackRefsTx}. One
 * statement for any number of decisions.
 *
 * A redacted row and a tombstoned location make no reference: a denied
 * address never gets one back (`writeCorpusTombstonesTx`), and the delete
 * drops one that is still there.
 *
 * The delete removes every reference that stopped being true: a repoint may
 * move a decision from a pack to standalone objects, and a reference left
 * behind would pin a pack nothing reaches any more. The delete and the upsert
 * touch disjoint (decision, kind) pairs, so one statement holds both.
 */
export const recordCorpusPackRefsTx = async (
  tx: Transaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<void> => {
  if (decisionIds.length === 0) {
    return;
  }
  const ids = idArray(decisionIds);
  // audit: skip — derived corpus storage bookkeeping; public case-law data, not user actions
  await replayRawWrite({
    table: caseLawCorpusPackRefs,
    values: {
      packKey: sql`excluded.pack_key`,
      location: sql`excluded.location`,
    },
    predicate: sql`true`,
    ctes: [
      {
        name: "pointer",
        query: sql`
          SELECT d.id AS decision_id, p.kind, p.location
            FROM ${caseLawDecisions} AS d
            CROSS JOIN LATERAL unnest(
              ARRAY[${sql.join(
                POINTERS.map(([kind]) => sql`${kind}`),
                sql`, `,
              )}]::varchar[],
              ARRAY[${sql.join(
                POINTERS.map(
                  ([, column]) => sql`d.${sql.identifier(column.name)}`,
                ),
                sql`, `,
              )}]::varchar[]
            ) AS p (kind, location)
           WHERE d.id = ANY(${ids})
             AND d.redacted_at IS NULL
             AND starts_with(p.location, ${PACKED_LOCATION_PREFIX}::text)
             AND NOT EXISTS (
               SELECT 1 FROM ${caseLawCorpusTombstones} AS t
                WHERE t.location = p.location
             )`,
      },
      {
        name: "stale",
        query: sql`
          DELETE FROM ${caseLawCorpusPackRefs} AS r
           WHERE r.decision_id = ANY(${ids})
             -- Hashed once, not rescanned per reference as an anti join on
             -- the CTE (estimated at one row) would be.
             AND (r.decision_id, r.kind) NOT IN (
               SELECT pointer.decision_id, pointer.kind FROM pointer
             )`,
      },
    ],
    operation: {
      kind: "upsert",
      columns: [
        caseLawCorpusPackRefs.decisionId,
        caseLawCorpusPackRefs.kind,
        caseLawCorpusPackRefs.packKey,
        caseLawCorpusPackRefs.location,
      ],
      // A `pack:` value outside the grammar has no pack key, and the NOT NULL
      // column refuses it, as `parseCorpusLocation` does.
      source: sql`SELECT decision_id, kind, ${packedLocationPackKeySql(
        sql`location`,
      )}, location FROM pointer`,
      target: [caseLawCorpusPackRefs.decisionId, caseLawCorpusPackRefs.kind],
    },
  }).execute({ kind: "drizzle", connection: tx });
};

/**
 * For an update's RETURNING: whether it moved any of the row's pack member
 * pointers (PostgreSQL 18 `old`/`new`).
 */
export const packPointersMovedSql: SQL<boolean> = sql<boolean>`(${sql.join(
  POINTERS.map(
    ([, column]) =>
      sql`old.${sql.identifier(column.name)} IS DISTINCT FROM new.${sql.identifier(column.name)}`,
  ),
  sql` OR `,
)})`;

/**
 * Record the references of the rows an update reports moved: a decision
 * update that may write a pack member pointer returns
 * `packPointersMoved: packPointersMovedSql` and passes its rows here in the
 * same transaction. No statement when no pointer moved, one otherwise.
 */
export const recordMovedCorpusPackRefsTx = async (
  tx: Transaction,
  rows: readonly {
    id: SafeId<"caseLawDecision">;
    packPointersMoved: boolean;
  }[],
): Promise<void> => {
  await recordCorpusPackRefsTx(
    tx,
    rows.flatMap(({ id, packPointersMoved }) =>
      packPointersMoved ? [id] : [],
    ),
  );
};
