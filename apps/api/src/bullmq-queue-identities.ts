import type {
  ValkeyAclGrant,
  ValkeyIdentity,
} from "@stll/redis-config/valkey-identity";

import {
  BULLMQ_QUEUE_HOSTS,
  type BullMqQueueName,
  type BullMqWorkerHost,
} from "./bullmq-queue-hosts";

/**
 * BullMQ's own key prefix. Queue keys keep BullMQ's default (see
 * `createBullMqConnection` in `lib/redis-client.ts`), so a queue's keys are
 * `bull:<queue>:<suffix>`.
 */
const BULLMQ_KEY_PREFIX = "bull";

/** The Valkey identity each worker host runs under. */
const WORKER_HOST_IDENTITY = {
  api: "api",
  "document-processing-worker": "document-processing",
  // Runs in the API's task.
  "file-derivative-worker": "api",
} as const satisfies Record<BullMqWorkerHost, ValkeyIdentity>;

/**
 * Identities that enqueue onto each queue besides the API and the queue's
 * worker host. The API needs every queue: its scheduler dispatches any
 * registered queue by name. Total over the queue table, so a new queue cannot
 * ship without deciding who else writes to it.
 */
const OTHER_PRODUCERS = {
  "account-deletion-cleanup": [],
  "account-exports": [],
  "bilingual-translation-runs": [],
  "document-deadline-scouts": ["document-processing"],
  "document-descriptions": ["document-processing"],
  "document-naming": ["document-processing"],
  "document-processing": [],
  "document-review-runs-v2": [],
  "document-translation-runs": [],
  "entity-deletion-cleanup": [],
  "file-derivatives": [],
  "flow-run": [],
  "legal-list-generation-runs": [],
  "legal-list-verification-runs": [],
  "notification-emails": [],
  "organization-data-exports": [],
  "push-notifications": [],
  "recording-transcriptions": [],
  "report-exports": [],
  "sharepoint-write-runs": [],
  "skill-blind-tests": [],
  "skill-law-suggestions": [],
  "style-set-package-cleanup": [],
  "timer-activity-updates": [],
  // Native extraction hands every stored mail file to correspondence filing.
  "uploaded-mail-correspondence": ["document-processing"],
  workflow: [],
  "workflow-flex": [],
} as const satisfies Record<BullMqQueueName, readonly ValkeyIdentity[]>;

const isQueueName = (name: string): name is BullMqQueueName =>
  Object.hasOwn(BULLMQ_QUEUE_HOSTS, name);

/** The ACL key glob of every queue and the identities that use it. */
export const bullMqQueueAclGrants = (): ValkeyAclGrant[] =>
  Object.keys(BULLMQ_QUEUE_HOSTS)
    .filter(isQueueName)
    .map((queue) => {
      const identities: readonly ValkeyIdentity[] = [
        "api",
        WORKER_HOST_IDENTITY[BULLMQ_QUEUE_HOSTS[queue]],
        ...OTHER_PRODUCERS[queue],
      ];
      return {
        entry: `queue:${queue}`,
        pattern: `${BULLMQ_KEY_PREFIX}:${queue}:*`,
        identities: [...new Set(identities)],
      };
    });
