import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { PACKED_LOCATION_PREFIX } from "@/api/lib/legal-search/corpus-location";
import { RAW_SOURCE_FAMILY } from "@/api/lib/legal-search/raw-source-family";

type LegacyReferenceColumns = {
  decisionId: SQLWrapper;
  redactedAt: SQLWrapper;
  sourceId: SQLWrapper;
  sourceRawS3Key: SQLWrapper;
};

/** A constant spelled inline, so a partial index predicate can match it. */
const literal = (value: string) =>
  /^[\w/:-]+$/u.test(value)
    ? `'${value}'`
    : panic(`A legacy reference literal must stay plain: ${value}`);

const CASE_LAW_RAW_PREFIX = literal(`${RAW_SOURCE_FAMILY.CASE_LAW}/raw/`);
const PACKED_PREFIX = literal(PACKED_LOCATION_PREFIX);

/** The index that holds exactly the rows the predicate below admits. */
export const CASE_LAW_LIVE_LEGACY_RAW_INDEX =
  "case_law_decisions_live_legacy_raw_unpacked_idx";

/**
 * Matches a live row whose pointer names neither its own document prefix nor
 * a pack: a packed envelope belongs to its pack owner, so bulk-loaded rows
 * never enter the index and never cost it a write.
 */
// sql-perf-allow: index case_law_decisions_live_legacy_raw_unpacked_idx contains matching live pointers
export const liveCaseLawLegacyReferenceSql = ({
  decisionId,
  redactedAt,
  sourceId,
  sourceRawS3Key,
}: LegacyReferenceColumns) => sql`
  ${redactedAt} IS NULL
  AND ${sourceRawS3Key} IS NOT NULL
  AND ${sourceRawS3Key} NOT LIKE (
    ${sql.raw(CASE_LAW_RAW_PREFIX)} || ${sourceId}::text || '/documents/' || ${decisionId}::text || '/%'
  )
  AND NOT starts_with(${sourceRawS3Key}, ${sql.raw(PACKED_PREFIX)})
`;

/** The same predicate as the online index builds it. */
export const LIVE_LEGACY_RAW_INDEX_PREDICATE_SQL = `"redacted_at" IS NULL AND "source_raw_s3_key" IS NOT NULL AND "source_raw_s3_key" NOT LIKE (${CASE_LAW_RAW_PREFIX} || "source_id"::text || '/documents/' || "id"::text || '/%') AND NOT starts_with("source_raw_s3_key", ${PACKED_PREFIX})`;
