import { expect, test } from "bun:test";

import { createAdmissionRedis } from "@/api/lib/admission-redis";
import {
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";

type AdmissionPolicyCase = {
  name: string;
  reply: () => Promise<string>;
  refused: 0 | 1;
  /** Event, detail and severity of the one diagnostic, or none. */
  diagnostic?: readonly [event: string, detail: string, severity: string];
};

const cases: readonly AdmissionPolicyCase[] = [
  {
    name: "noeviction",
    reply: async () => "maxmemory_policy:noeviction\r\n",
    refused: 0,
  },
  {
    name: "allkeys-lru",
    reply: async () => "maxmemory_policy:allkeys-lru\r\n",
    refused: 1,
    diagnostic: [
      "eviction_policy_refused",
      "maxmemory-policy noeviction",
      "ERROR",
    ],
  },
  {
    name: "unreadable",
    reply: async () => "# Memory\r\n",
    refused: 0,
    diagnostic: ["eviction_policy_unreadable", "policy-missing", "ERROR"],
  },
  {
    name: "unknown",
    reply: async () => await Promise.reject(new TypeError("INFO denied")),
    refused: 0,
    diagnostic: ["eviction_policy_unknown", "inspect-failed", "WARN"],
  },
];

for (const { name, reply, refused, diagnostic } of cases) {
  test(`admission policy ${name} emits its operator diagnostics and bounded metric`, async () => {
    const messages: string[] = [];
    const lines: string[] = [];
    setLogSinkForTesting((record) => {
      messages.push(JSON.stringify(record));
    });
    setMetricLineSinkForTesting((line) => {
      lines.push(line);
    });
    const store = createAdmissionRedis({
      ready: async () => ({ send: reply }),
      close: () => {},
    });
    try {
      await store.ready();
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines.at(0) ?? "")).toMatchObject({
        AdmissionStoreEvictionPolicyRefused: refused,
      });
      expect(JSON.parse(lines.at(0) ?? "")).not.toHaveProperty("_aws");
      if (diagnostic === undefined) {
        expect(messages).toEqual([]);
      } else {
        const [event, detail, severity] = diagnostic;
        expect(messages).toHaveLength(1);
        expect(messages.at(0)).toContain(event);
        expect(messages.at(0)).toContain(detail);
        expect(messages.at(0)).toContain(`"severityText":"${severity}"`);
      }
    } finally {
      store.close();
      resetLogSinkForTesting();
      resetMetricLineSinkForTesting();
    }
  });
}
