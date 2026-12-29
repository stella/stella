import type { ValkeyIdentity } from "@stll/redis-config/valkey-identity";

/**
 * The modules each identity's processes start from. The API, worker and
 * collaboration entrypoints are the bundles apps/api/Dockerfile builds and
 * the infrastructure runs, including the operator scripts that run as
 * one-off tasks on the API task definition. The plane worker lives in its
 * own repository and loads only the gate module it vendors; the SK ÚS raw
 * completion task paces through that gate under the same identity.
 */
export const IDENTITY_ENTRYPOINTS = {
  api: [
    "apps/api/src/server.ts",
    "apps/api/scripts/backfill-document-citations.ts",
    "apps/api/scripts/classify-citations.ts",
    "apps/api/scripts/reread.ts",
    "apps/api/src/scripts/eu-completion-tick.ts",
    "apps/api/src/scripts/file-derivative-worker.ts",
    "apps/api/src/scripts/import-cz-us-roster.ts",
    "apps/api/src/scripts/redact-case-law-decision.ts",
    "apps/api/src/scripts/replay-case-law-source.ts",
    "apps/api/src/scripts/replay-tick.ts",
    "apps/api/src/scripts/review-account.ts",
    "apps/api/src/scripts/sk-court-index-load.ts",
    "apps/api/src/scripts/sk-court-index-report.ts",
  ],
  collaboration: ["apps/collab/src/index.ts"],
  "document-processing": ["apps/api/src/scripts/document-processing-worker.ts"],
  "plane-worker": [
    "apps/api/src/lib/rate-limit/publisher-request-gate.ts",
    "apps/api/src/scripts/complete-sk-us-raw.ts",
  ],
} as const satisfies Record<ValkeyIdentity, readonly string[]>;

// Identity entrypoints another repository builds from its vendored copy.
export const VENDORED_ENTRYPOINTS: ReadonlySet<string> = new Set([
  "apps/api/src/lib/rate-limit/publisher-request-gate.ts",
]);
