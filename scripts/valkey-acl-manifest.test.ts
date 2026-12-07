import { panic } from "better-result";
import { QueueKeys } from "bullmq";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import {
  FIXED_LAYOUT_KEY_FAMILIES,
  publisherGateKeys,
} from "@stll/redis-config/keys";

import {
  BULLMQ_QUEUE_HOSTS,
  type BullMqWorkerHost,
} from "../apps/api/src/bullmq-queue-hosts.ts";
import { matchesValkeyGlob } from "../packages/redis-config/src/valkey-glob.test-support.ts";
import {
  renderValkeyAclManifest,
  VALKEY_ACL_MANIFEST_PATH,
} from "./valkey-acl-manifest.ts";

type ManifestEntry = { keys: string[]; channels: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// The committed file, read as data: what a deployment would grant.
const committed = (): Record<string, ManifestEntry> => {
  const parsed: unknown = JSON.parse(
    readFileSync(
      path.join(import.meta.dirname, "..", VALKEY_ACL_MANIFEST_PATH),
      "utf-8",
    ),
  );
  if (!isRecord(parsed)) {
    return panic("manifest is not an object");
  }
  return Object.fromEntries(
    Object.entries(parsed).map(([identity, entry]) => {
      if (
        !isRecord(entry) ||
        !isStringArray(entry["keys"]) ||
        !isStringArray(entry["channels"])
      ) {
        return panic(`manifest entry ${identity} is malformed`);
      }
      return [identity, { keys: entry["keys"], channels: entry["channels"] }];
    }),
  );
};

// Where each worker host runs, stated here independently of the generator.
const WORKER_HOST_IDENTITY = {
  api: "api",
  "document-processing-worker": "document-processing",
  "file-derivative-worker": "api",
} as const satisfies Record<BullMqWorkerHost, string>;

test("the committed manifest is the rendered one", () => {
  expect(
    readFileSync(
      path.join(import.meta.dirname, "..", VALKEY_ACL_MANIFEST_PATH),
      "utf-8",
    ),
  ).toBe(renderValkeyAclManifest());
});

test("every queue's BullMQ keys are granted to the API and its worker host", () => {
  const manifest = committed();
  // BullMQ's own key layout under its default prefix, plus a job's keys.
  const queueKeys = new QueueKeys();
  for (const [queue, host] of Object.entries(BULLMQ_QUEUE_HOSTS)) {
    const keys = [
      ...Object.values(queueKeys.getKeys(queue)),
      queueKeys.toKey(queue, "01993f60-b9d0-7000-8000-000000000001"),
      queueKeys.toKey(queue, "repeat:job:1:logs"),
    ];
    for (const identity of new Set(["api", WORKER_HOST_IDENTITY[host]])) {
      const patterns = manifest[identity]?.keys ?? [];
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
  const manifest = committed();
  const queues = Object.keys(BULLMQ_QUEUE_HOSTS);
  for (const { keys } of Object.values(manifest)) {
    for (const pattern of keys.filter((key) => key.startsWith("bull:"))) {
      const reached = queues.filter((queue) =>
        matchesValkeyGlob(pattern, new QueueKeys().toKey(queue, "wait")),
      );
      expect({ pattern, reached: reached.length }).toEqual({
        pattern,
        reached: 1,
      });
    }
  }
});

test("each identity's patterns are sorted, unique and plain globs", () => {
  for (const [identity, { keys, channels }] of Object.entries(committed())) {
    expect(keys.length).toBeGreaterThan(0);
    for (const patterns of [keys, channels]) {
      expect({ identity, patterns }).toEqual({
        identity,
        patterns: [...new Set(patterns)].toSorted(compareCodeUnit),
      });
      for (const pattern of patterns) {
        expect(pattern).toMatch(/^[^\s?[\]\\]+$/u);
      }
    }
  }
});

test("the plane worker is granted the publisher gate's keys and nothing else", () => {
  const plane = committed()["plane-worker"] ?? panic("no plane-worker entry");
  expect(plane).toEqual({
    keys: FIXED_LAYOUT_KEY_FAMILIES[
      "case-law-publisher-pacing"
    ].patterns.toSorted(compareCodeUnit),
    channels: [],
  });
  for (const slot of ["ris-bka", "cz-ns", "a:b", "*"]) {
    for (const key of Object.values(publisherGateKeys(slot))) {
      expect({
        key,
        granted: plane.keys.some((pattern) => matchesValkeyGlob(pattern, key)),
      }).toEqual({ key, granted: true });
    }
  }
});
