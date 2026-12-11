import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { caseLawCorpusTombstones, caseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { PACKED_LOCATION_PREFIX } from "@/api/lib/legal-search/corpus-location";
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

/** The ids as one `uuid[]` value, for `= ANY(...)`. */
export const decisionIdArraySql = (
  decisionIds: readonly SafeId<"caseLawDecision">[],
): SQL =>
  sql`ARRAY[${sql.join(
    decisionIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

/**
 * `(decision_id, kind, location)` of every pack member pointer these
 * decisions' rows hold that keeps a pack alive: none on a redacted row, and
 * no tombstoned location. `recordCorpusPackRefsTx` records exactly these.
 */
export const packRefPointersSql = (decisionIds: SQL): SQL => sql`
  SELECT d.id AS decision_id, p.kind, p.location
    FROM ${caseLawDecisions} AS d
    CROSS JOIN LATERAL unnest(
      ARRAY[${sql.join(
        POINTERS.map(([kind]) => sql`${kind}`),
        sql`, `,
      )}]::varchar[],
      ARRAY[${sql.join(
        POINTERS.map(([, column]) => sql`d.${sql.identifier(column.name)}`),
        sql`, `,
      )}]::varchar[]
    ) AS p (kind, location)
   WHERE d.id = ANY(${decisionIds})
     AND d.redacted_at IS NULL
     AND starts_with(p.location, ${PACKED_LOCATION_PREFIX}::text)
     AND NOT EXISTS (
       SELECT 1 FROM ${caseLawCorpusTombstones} AS t
        WHERE t.location = p.location
     )`;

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
