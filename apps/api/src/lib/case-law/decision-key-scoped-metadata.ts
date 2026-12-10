/**
 * The decision metadata writes that touch only keys citation resolution
 * never reads.
 *
 * Resolution reads one metadata field (see
 * `case-law-decision-trigger-inputs.ts`), never these keys, so a decision
 * update whose metadata comes from here leaves every citation's answer as it
 * was. The `case-law-graph-write-owner` lint admits these writes outside the
 * resolution write on that ground, which the assertions below keep true.
 */

import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { CASE_LAW_DECISION_INPUTS } from "@/api/db/case-law-decision-trigger-inputs";
import { caseLawDecisions } from "@/api/db/schema";
import type { PlainTextMetadataValue } from "@/api/lib/case-law/plain-text";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import {
  metadataMarkedListingOnly,
  type PARTIAL_OBSERVATION_KEY,
} from "@/api/lib/legal-search/partial-observation-sql";

type ResolutionMetadataField = Extract<
  (typeof CASE_LAW_DECISION_INPUTS)[number]["read"],
  { kind: "json-field" }
>["field"];

// The listing-only marker sets its key in a helper of its own; the others go
// through `keptOrSetMetadataKeySql`, whose key type refuses a read field.
true satisfies typeof PARTIAL_OBSERVATION_KEY extends ResolutionMetadataField
  ? never
  : true;

/**
 * A literal metadata key resolution does not read: a key typed as any string
 * could be one it reads, so it is refused too.
 */
type NonResolutionMetadataKey<Key extends string> = string extends Key
  ? never
  : Key extends ResolutionMetadataField
    ? never
    : Key;

/**
 * Set one metadata key that resolution does not read. A value already stored
 * keeps the stored value itself: a rebuilt copy of a TOASTed value counts as
 * a change of every index reading `metadata`, so the update could not be
 * heap-only.
 */
export const keptOrSetMetadataKeySql = <Key extends string>(
  key: NonResolutionMetadataKey<Key>,
  value: SQL,
): SQL =>
  sql`CASE WHEN ${caseLawDecisions.metadata} -> ${key}::text IS NOT DISTINCT FROM ${value} THEN ${caseLawDecisions.metadata} ELSE jsonb_set(coalesce(${caseLawDecisions.metadata}, '{}'::jsonb), ${`{${key}}`}::text[], ${value}) END`;

/** Write an unread item's typed outcome under its metadata key. */
export const readOutcomeMetadataSql = (outcome: PlainTextMetadataValue): SQL =>
  keptOrSetMetadataKeySql(
    READ_OUTCOME_METADATA_KEY,
    sql`${JSON.stringify(outcome)}::text::jsonb`,
  );

/**
 * The stored metadata without its read-outcome key. Only for a row known to
 * hold the key, so the rebuilt value is always a change.
 */
export const clearedReadOutcomeMetadataSql = (): SQL =>
  // sql-perf-allow: changes always: callers clear only a row whose stored metadata holds the key.
  sql`${caseLawDecisions.metadata} - ${READ_OUTCOME_METADATA_KEY}::text`;

/** The stored metadata marked as a listing-only observation. */
export const listingOnlyMarkedMetadataSql = (): SQL =>
  metadataMarkedListingOnly(caseLawDecisions.metadata);
