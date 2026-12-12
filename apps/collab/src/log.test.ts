import { expect, spyOn, test } from "bun:test";

import { logCollabEvent } from "./log";

for (const event of [
  {
    event: "redis_store_policy",
    level: "error",
    status: "refused",
    policy: "allkeys-lru",
    storeClass: "durable-coordination",
    operatorAction: "configure-store-policy",
  },
  {
    event: "redis_store_policy",
    level: "warn",
    status: "unknown",
    reason: "timeout",
    storeClass: "durable-coordination",
    operatorAction: "inspect-again",
  },
  {
    event: "redis_store_policy",
    level: "error",
    status: "unreadable",
    reason: "reply-not-text",
    storeClass: "durable-coordination",
    operatorAction: "fix-the-reader",
  },
] as const) {
  const { status } = event;
  test(`store policy ${status} logs its value and diagnostic event`, () => {
    const stdout = spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      logCollabEvent(event);
      expect(stdout.mock.calls).toEqual([
        [
          `${JSON.stringify({ AdmissionStoreEvictionPolicyRefused: status === "refused" ? 1 : 0 })}\n`,
        ],
      ]);
      expect(stderr.mock.calls).toEqual([
        [`${JSON.stringify({ service: "collab", ...event })}\n`],
      ]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
}
