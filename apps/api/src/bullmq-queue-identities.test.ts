import { QueueKeys } from "bullmq";
import { expect, test } from "bun:test";

import { matchesValkeyGlob } from "@stll/redis-config/valkey-glob.test-support";

import {
  BULLMQ_QUEUE_HOSTS,
  type BullMqWorkerHost,
  RETIRED_BULLMQ_QUEUES,
} from "./bullmq-queue-hosts";
import { bullMqQueueAclGrants } from "./bullmq-queue-identities";

// Where each worker host runs, stated here independently of the grants.
const WORKER_HOST_IDENTITY = {
  api: "api",
  "document-processing-worker": "document-processing",
  "file-derivative-worker": "api",
} as const satisfies Record<BullMqWorkerHost, string>;

const patternsOf = (identity: string) =>
  bullMqQueueAclGrants()
    .filter(({ identities }) => identities.some((name) => name === identity))
    .map(({ pattern }) => pattern);

test("every queue's BullMQ keys are granted to the API and its worker host", () => {
  // BullMQ's own key layout under its default prefix, plus a job's keys.
  const queueKeys = new QueueKeys();
  for (const [queue, host] of Object.entries(BULLMQ_QUEUE_HOSTS)) {
    const keys = [
      ...Object.values(queueKeys.getKeys(queue)),
      queueKeys.toKey(queue, "01993f60-b9d0-7000-8000-000000000001"),
      queueKeys.toKey(queue, "repeat:job:1:logs"),
    ];
    for (const identity of new Set(["api", WORKER_HOST_IDENTITY[host]])) {
      const patterns = patternsOf(identity);
      for (const key of keys) {
        expect({
          identity,
          key,
          granted: patterns.some((pattern) => matchesValkeyGlob(pattern, key)),
        }).toEqual({ identity, key, granted: true });
      }
    }
  }
});

test("a queue's grant reaches only that queue's keys", () => {
  const queues = [...Object.keys(BULLMQ_QUEUE_HOSTS), ...RETIRED_BULLMQ_QUEUES];
  for (const { pattern } of bullMqQueueAclGrants()) {
    const reached = queues.filter((queue) =>
      matchesValkeyGlob(pattern, new QueueKeys().toKey(queue, "wait")),
    );
    expect({ pattern, reached: reached.length }).toEqual({
      pattern,
      reached: 1,
    });
  }
});
