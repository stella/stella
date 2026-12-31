// Which modules write only as a system run actor. A module listed here has
// every database write it holds attributed to its actor: the run that drives
// it records one aggregated `system_audit_runs` row through
// `recordSystemAudit`, so the require-audit-on-mutation rule accepts the
// module's writes without a per-function recorder or a skip directive.
//
// Only modules that no member request reaches belong here. Work a member
// started (member-dispatched queues) records through that member's
// own actor instead, and MEMBER_RUN_MODULES keeps it out at compile time and
// in the lint rule.
//
// Only a type import: the lint rule loads this file.

import type { SystemRunActor } from "./actors";

export const SYSTEM_AUDIT_MODULES = {
  "apps/api/src/handlers/case-law/ingestion/reread-proof.ts":
    "system:case-law-reread",
  "apps/api/src/lib/scheduler/tasks/case-law-coverage-refresh.ts":
    "system:case-law-coverage-refresh",
  "apps/api/src/lib/db/operator-activity/read.ts": "system:operator-activity",
  "apps/api/src/lib/lists/sanctions/monitoring-fanout.ts":
    "system:sanctions-monitoring-fanout",
  "apps/api/src/lib/db/operator-registrations/read.ts":
    "system:operator-registrations",
  "apps/api/src/lib/lists/sanctions/refresh.ts": "system:sanctions-refresh",
  "apps/api/src/lib/case-law/sitemap-shard-refresh.ts":
    "system:case-law-sitemap-refresh",
  "apps/api/src/lib/case-law/sitemap-shard-files.ts":
    "system:case-law-sitemap-files",
  "apps/api/src/lib/legal-search/statute-sitemap-shard-refresh.ts":
    "system:statute-sitemap-refresh",
  "apps/api/src/lib/case-law/population-fold.ts":
    "system:case-law-population-fold",
  "apps/api/src/lib/scheduler/tasks/corpus-projection-revision-sweep.ts":
    "system:corpus-projection-revision-sweep",
  "apps/api/src/lib/scheduler/tasks/corpus-change-log-prune.ts":
    "system:corpus-change-log-prune",
  "apps/api/src/lib/scheduler/tasks/corpus-projection-intent-retention.ts":
    "system:corpus-projection-intent-retention",
  "apps/api/src/lib/scheduler/tasks/case-law-population-seed.ts":
    "system:case-law-population-seed",
  "apps/api/src/lib/scheduler/tasks/case-law-source-redistribution-mirror.ts":
    "system:case-law-source-redistribution-mirror",
  "apps/api/src/lib/scheduler/tasks/case-law-source-redistribution-declarations.ts":
    "system:case-law-source-redistribution-mirror",
  "apps/api/src/lib/scheduler/tasks/case-law-calendar-seed.ts":
    "system:case-law-calendar-seed",
  "apps/api/src/lib/legal-search/legislation-facet-refresh.ts":
    "system:legislation-facet-refresh",
  "apps/api/src/lib/case-law/source-arrivals-refresh.ts":
    "system:case-law-source-arrivals-refresh",
  "apps/api/src/lib/scheduler/tasks/case-law-raw-storage.ts":
    "system:case-law-raw-storage",
  "apps/api/src/lib/legal-search/cz-isir-attachment-raw-store.ts":
    "system:case-law-isir-attachment-raw",
  "apps/api/src/lib/legal-search/cz-isir-attachment-raw-sweep.ts":
    "system:case-law-isir-attachment-raw",
  "apps/api/src/handlers/case-law/ingestion/cz-isir-attachment-raw-scan.ts":
    "system:case-law-isir-attachment-raw",
  "apps/api/src/lib/scheduler/tasks/registration-retention.ts":
    "system:registration-retention",
  "apps/api/src/lib/hosted-usage-provider/webhook-retention.ts":
    "system:usage-webhook-retention",
  "apps/api/src/lib/usage/policy-seeds.ts": "system:usage-policy-seeds",
  "apps/api/src/lib/templates/library-usage/recount.ts":
    "system:library-usage-recount",
  "apps/api/src/lib/scheduler/tasks/hosted-customer-erasure.ts":
    "system:hosted-customer-erasure",
  "apps/api/src/lib/scheduler/due-row-walk.ts": "system:due-row-walk",
  "apps/api/src/lib/scheduler/tasks/contact-extraction-upload-sweep.ts":
    "system:contact-extraction-upload-sweep",
  "apps/api/src/lib/uploads/file-comparison/sweep.ts":
    "system:file-comparison-sweep",
  "apps/api/src/lib/scheduler/tasks/corpus-index-job-detail-backfill.ts":
    "system:corpus-index-job-detail-backfill",
  "apps/api/src/lib/scheduler/tasks/case-law-parsed-input-state-backfill.ts":
    "system:case-law-parsed-input-state-backfill",
  "apps/api/src/lib/scheduler/tasks/case-law-listing-only-backfill.ts":
    "system:case-law-listing-only-backfill",
  "apps/api/src/lib/scheduler/tasks/case-law-refused-copy-reopen.ts":
    "system:case-law-refused-copy-reopen",
  "apps/api/src/lib/legal-search/refused-copy-reopen.ts":
    "system:case-law-refused-copy-reopen",
  "apps/api/src/lib/scheduler/tasks/legislation-expression-id-backfill.ts":
    "system:legislation-expression-id-backfill",
  "apps/api/src/db/search-history-country-repair.ts":
    "system:search-history-country-repair",
  "apps/api/src/lib/case-law/citation-resolution-transitions.ts":
    "system:case-law-citation-reopen",
  "apps/api/src/lib/scheduler/tasks/case-law-citation-host-reopen-drain.ts":
    "system:case-law-citation-host-reopen-drain",
  "apps/api/src/lib/case-law/citation-host-reopen-drain.ts":
    "system:case-law-citation-host-reopen-drain",
  "apps/api/src/lib/scheduler/tasks/case-law-citation-key-reopen-drain.ts":
    "system:case-law-citation-key-reopen-drain",
  "apps/api/src/lib/case-law/citation-key-reopen-drain.ts":
    "system:case-law-citation-key-reopen-drain",
  "apps/api/src/db/citation-rule-state-repair.ts":
    "system:case-law-citation-rule-clear",
  "apps/api/src/lib/scheduler/tasks/system-audit-retention.ts":
    "system:audit-retention",
  "apps/api/src/handlers/case-law/polarity/form-repair.ts":
    "system:case-law-citation-form-repair",
  "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts":
    "system:case-law-background-replay",
  "apps/api/src/lib/legal-search/case-law-replay-audit.ts":
    "system:case-law-background-replay",
  "apps/api/src/handlers/case-law/ingestion/eu-completion-store.ts":
    "system:eu-corpus-completion",
} as const satisfies Record<string, SystemRunActor>;

export type SystemAuditModule = keyof typeof SYSTEM_AUDIT_MODULES;

/**
 * Modules whose writes run on behalf of a member (a member-dispatched queue).
 * They can never be registered as system modules.
 */
export const MEMBER_RUN_MODULES = [
  "apps/api/src/lib/workflow-queue.ts",
] as const;

type MemberRunModule = (typeof MEMBER_RUN_MODULES)[number];

/** Fails to compile when a member-run module is registered as a system module. */
export const MEMBER_RUN_MODULES_ARE_NEVER_SYSTEM: [
  Extract<SystemAuditModule, MemberRunModule>,
] extends [never]
  ? true
  : never = true;
