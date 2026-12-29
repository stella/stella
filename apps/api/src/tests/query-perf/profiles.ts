import { sha256Hex } from "@stll/sha256/bun";

/** Tenant profiles: document search under row security, at two sizes. */
export const QUERY_PERF_PROFILES = ["small", "growth"] as const;
export type QueryPerfTenantProfileId = (typeof QUERY_PERF_PROFILES)[number];
/** Independent clone names isolate the corpus and redaction measurement suites. */
export type QueryPerfProfileId =
  | QueryPerfTenantProfileId
  | "approval_queue"
  | "calendar"
  | "citation_window"
  | "corpus"
  | "coverage"
  | "global_search"
  | "account_deletion"
  | "owed_work"
  | "redaction"
  | "request"
  | "search_score"
  | "seed_statistics"
  | "search_timing"
  | "work_meter";

/**
 * A fixture database's name: the profile, then a digest of the migrated
 * template it clones from. Checkouts sharing one cluster migrate templates
 * of their own, so each owns its fixtures instead of dropping another's
 * mid-run; the digest keeps the name inside PostgreSQL's 63 bytes.
 */
export const queryPerfDatabaseName = (
  profileId: QueryPerfProfileId,
  migratedTemplate: string,
) =>
  `stella_query_perf_${profileId}_${sha256Hex(migratedTemplate).slice(0, 12)}`;

/** The migrated template a query-perf database URL names. */
export const migratedTemplateOf = (databaseUrl: string) =>
  decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
