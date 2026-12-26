import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "redis-client",
  capability: "Valkey/Redis connections for ephemeral coordination",
  owner: ["apps/api/src/lib/redis-client.ts"],
  summary:
    "The API factory requires a storage class for every client and owns the " +
    "reconnect ladder, error classification, and connection options. " +
    "Shared policy inspection covers durable coordination; the construction " +
    "guard checks both the API and collaboration factories. " +
    "Valkey may carry only ephemeral coordination, and each allowed consumer " +
    "states the degraded path it takes during an outage.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/redis-client"],
    allowed: [
      {
        path: "apps/api/src/handlers/chat/link-icons/cache.ts",
        reason:
          "Bounded favicon cache and miss admission; outages return no icon without an origin lease.",
      },
      {
        path: "apps/api/src/lib/auth/sign-in-code-delivery-store.ts",
        reason:
          "Which sign-in attempt sent a code mail and whether it bounced, kept for the code's lifetime; an outage answers every follow-up with no report and the sign-in proceeds.",
      },
      {
        path: "apps/api/src/lib/file-delivery/valkey-grant-store.ts",
        reason:
          "Sealed file delivery grants, each expiring with its download link; an outage answers the issuing request and the link with a retryable unavailable error, and the file stays in storage.",
      },
      {
        path: "apps/api/src/lib/admission-redis.ts",
        reason:
          "Admission clients check and periodically refresh the non-eviction policy before issuing coordination commands.",
      },
      {
        path: "apps/api/src/lib/desktop-runner/doorbell.ts",
        reason:
          "Desktop runner doorbell over pub/sub; a lost ring waits for the periodic sweep or the desktop's reconnect, which read the queue from Postgres.",
      },
      {
        path: "apps/api/src/lib/queue/keyed-bell.ts",
        reason:
          "Keyed bell over pub/sub; a lost ring or an outage only delays a reader until its bounded wait ends, and the reader reads Postgres.",
      },
      {
        path: "apps/api/src/lib/desktop-runner/runner-bells.ts",
        reason:
          "Hands the API factory to the desktop runner doorbell; without Redis the doorbell stays in process.",
      },
      {
        path: "apps/api/src/lib/bullmq-queue.ts",
        reason:
          "Queue transport. The shared facade owns lazy producer connections; BullMQ owns the key layout under its own prefix.",
      },
      {
        path: "apps/api/src/lib/agent-skills/law-suggestion-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/document-understanding/description-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/document-deadline-scout-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/uploads/document-naming/worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/document-processing-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/workflow-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/file-derivative-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/entity-deletion-cleanup-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/account-deletion-cleanup-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/email/notification-email-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection; during an outage emails are skipped and the in-app notification stands.",
      },
      {
        path: "apps/api/src/lib/push/push-delivery-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection; during an outage alerts are skipped and the in-app notification stands.",
      },
      {
        path: "apps/api/src/lib/push/timer-activity-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection; during an outage the Lock Screen waits for the app to redraw it when it opens.",
      },
      {
        path: "apps/api/src/lib/account-export/queue.ts",
        reason:
          "Queue transport: the worker uses a dedicated connection; PostgreSQL requests and cursor recovery reconstruct work after an outage.",
      },
      {
        path: "apps/api/src/lib/style-set-package-cleanup-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/email/inbound/upload-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/queue/document-run-queue.ts",
        reason:
          "Queue transport: each document run queue's worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/lists/generation/run-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/bilingual/run-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/document-translation/run-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/recording-transcription/run-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/flows/flow-run-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/scheduler/bullmq.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/handlers/reports/report-export-queue.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/handlers/data-exports/data-export-worker.ts",
        reason:
          "Queue transport: worker owns its dedicated blocking connection.",
      },
      {
        path: "apps/api/src/lib/sse-broadcast.ts",
        reason:
          "Cross-instance SSE fan-out publisher. Lost messages degrade to inline local delivery.",
      },
      {
        path: "apps/api/src/lib/sse.ts",
        reason:
          "Cross-instance SSE fan-out subscriber. Lost messages degrade to inline local delivery.",
      },
      {
        path: "apps/api/src/lib/rate-limit/redis-context.ts",
        reason:
          "TTL'd rate-limit counters; degrades to a per-process fallback map when Valkey is unreachable.",
      },
      {
        path: "apps/api/src/lib/rate-limit/auth-storage.ts",
        reason:
          "TTL'd rate-limit counters; degrades to a per-process fallback map when Valkey is unreachable.",
      },
      {
        path: "apps/api/src/mcp/gateway/rate-limit.ts",
        reason:
          "TTL'd rate-limit counters; degrades to a per-process fallback map when Valkey is unreachable.",
      },
      {
        path: "apps/api/src/handlers/feedback/intake-guards.ts",
        reason:
          "TTL'd rate-limit counters; degrades to a per-process fallback map when Valkey is unreachable.",
      },
      {
        path: "apps/api/src/lib/auth/access-observation.ts",
        reason:
          "Short-lived distinct matter counts for operator review. Outages drop observations and leave access decisions unchanged.",
      },
      {
        path: "apps/api/src/lib/security-canary.ts",
        reason:
          "TTL'd alert deduplication; an outage emits the alert rather than suppressing it.",
      },
      {
        path: "apps/api/src/lib/document-processing-readiness.ts",
        reason: "TTL'd OCR worker readiness lease; absence reads as unready.",
      },
      {
        path: "apps/api/src/lib/workflow/root-run-state-store.ts",
        reason:
          "Workflow run locks and progress counters, rebuilt from the durable orphan reconciler when they are lost.",
      },
      {
        path: "apps/api/src/lib/redis-client.type-test.ts",
        reason:
          "Type-only checks that the client's pub/sub methods accept only registry channels; it opens no connection.",
      },
      {
        path: "apps/api/src/lib/health/readiness.ts",
        reason: "Liveness probe: PINGs the connection it is reporting on.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
