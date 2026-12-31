// Side-effect-free leaf: the release gate imports this without the queue runtime.

/**
 * Every BullMQ queue and the process that hosts its worker. The union this
 * table defines is what `createLazyBullMqQueue` accepts and what each host's
 * worker set must cover exactly (see `createBullMqWorkerHost`), so a queue
 * cannot be added without deciding where its worker runs, and a host cannot
 * start without it.
 */
export const BULLMQ_QUEUE_HOSTS = {
  "account-deletion-cleanup": "api",
  "account-exports": "api",
  "bilingual-translation-runs": "api",
  "document-deadline-scouts": "api",
  "document-descriptions": "api",
  "document-naming": "api",
  "document-processing": "document-processing-worker",
  "document-review-runs-v2": "api",
  "document-translation-runs": "api",
  "entity-deletion-cleanup": "api",
  "file-derivatives": "file-derivative-worker",
  "legal-list-generation-runs": "api",
  "legal-list-verification-runs": "api",
  "notification-emails": "api",
  "organization-data-exports": "api",
  "push-notifications": "api",
  "recording-transcriptions": "api",
  "report-exports": "api",
  "sharepoint-write-runs": "api",
  "skill-blind-tests": "api",
  "skill-law-suggestions": "api",
  "style-set-package-cleanup": "api",
  "timer-activity-updates": "api",
  "uploaded-mail-correspondence": "api",
  workflow: "api",
  "workflow-flex": "api",
} as const satisfies Record<string, BullMqWorkerHost>;

export type BullMqWorkerHost =
  "api" | "document-processing-worker" | "file-derivative-worker";

export type BullMqQueueName = keyof typeof BULLMQ_QUEUE_HOSTS;

/**
 * Queues an earlier build ran and no worker drains any more. Each API start
 * deletes what they still hold, so the API keeps its grant on their keys; a
 * replica of the earlier build beside it needs the grant as well. An entry
 * can go once no running or rollback build has the queue.
 */
export const RETIRED_BULLMQ_QUEUES = ["flow-run"] as const;
