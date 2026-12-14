import { afterAll, describe, expect, setSystemTime, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { HOSTED_USAGE_WEBHOOK_HEADERS } from "@/api/handlers/hosted-usage-webhook/receive";
import { hostedUsageWebhookRoute } from "@/api/handlers/hosted-usage-webhook/routes";
import { createHttpApp } from "@/api/http/app";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";

const testState = createTestState({ file: import.meta.path, config: env });
const WEBHOOK_SECRET = "mounted-webhook-route-secret-9f8e7d6c";
const FIXED_NOW = new Date("2026-06-01T12:00:00.000Z");
const FIXED_TIMESTAMP = `${Math.floor(FIXED_NOW.getTime() / 1000)}`;

const server = serveForTest(
  createHttpApp({
    routes: hostedUsageWebhookRoute,
    middleware: [errorBoundary],
  }),
);

afterAll(async () => {
  await server.stop();
});

const withWebhookConfig = async (fn: () => Promise<void>): Promise<void> => {
  const previousFeatureUsage = env.FEATURE_USAGE;
  const previousSecret = env.HOSTED_USAGE_WEBHOOK_SECRET;
  const previousSecretPrevious = env.HOSTED_USAGE_WEBHOOK_SECRET_PREVIOUS;
  setSystemTime(FIXED_NOW);
  testState.setConfig("FEATURE_USAGE", true);
  testState.setConfig("HOSTED_USAGE_WEBHOOK_SECRET", WEBHOOK_SECRET);
  testState.setConfig("HOSTED_USAGE_WEBHOOK_SECRET_PREVIOUS", undefined);
  try {
    await fn();
  } finally {
    setSystemTime();
    testState.setConfig("FEATURE_USAGE", previousFeatureUsage);
    testState.setConfig("HOSTED_USAGE_WEBHOOK_SECRET", previousSecret);
    testState.setConfig(
      "HOSTED_USAGE_WEBHOOK_SECRET_PREVIOUS",
      previousSecretPrevious,
    );
  }
};

const signBody = ({
  body,
  eventId,
  timestamp,
}: {
  body: string;
  eventId: string;
  timestamp: string;
}): string => {
  const signature = new Bun.CryptoHasher("sha256", WEBHOOK_SECRET)
    .update(`${eventId}.${timestamp}.${body}`)
    .digest("base64");
  return `v1,${signature}`;
};

describe("hostedUsageWebhookRoute HTTP boundary", () => {
  test("preserves raw request bytes for HMAC verification via bodyMode text", async () => {
    await withWebhookConfig(async () => {
      // Non-canonical whitespace guarantees JSON re-serialization would break
      // the HMAC signature over the literal byte stream.
      const rawBody =
        '{  "type" :  "entitlement.created" ,\n  "data" : { "id" : "missing_fields" }  }';
      const eventId = `evt_mounted_${Bun.randomUUIDv7()}`;
      const timestamp = FIXED_TIMESTAMP;

      const signedResponse = await server.fetch(
        new Request("http://localhost/usage/hosted/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOSTED_USAGE_WEBHOOK_HEADERS.id]: eventId,
            [HOSTED_USAGE_WEBHOOK_HEADERS.timestamp]: timestamp,
            [HOSTED_USAGE_WEBHOOK_HEADERS.signature]: signBody({
              body: rawBody,
              eventId,
              timestamp,
            }),
          },
          body: rawBody,
        }),
      );
      // Signature verified over raw bytes -> reaches payload schema validation (400), not 401.
      expect(signedResponse.status).toBe(400);

      // Mutating a single whitespace byte invalidates the HMAC -> 401.
      const tamperedResponse = await server.fetch(
        new Request("http://localhost/usage/hosted/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOSTED_USAGE_WEBHOOK_HEADERS.id]: eventId,
            [HOSTED_USAGE_WEBHOOK_HEADERS.timestamp]: timestamp,
            [HOSTED_USAGE_WEBHOOK_HEADERS.signature]: signBody({
              body: rawBody,
              eventId,
              timestamp,
            }),
          },
          body: rawBody.replace("  ", " "),
        }),
      );
      expect(tamperedResponse.status).toBe(401);
    });
  });

  test("rejects payloads exceeding the 64 KiB body limit before HMAC checks", async () => {
    await withWebhookConfig(async () => {
      const oversizedBody = "x".repeat(65_537);
      const response = await server.fetch(
        new Request("http://localhost/usage/hosted/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: oversizedBody,
        }),
      );
      // Rejected by the route's body validator (422), before missing-signature 401.
      expect(response.status).toBe(422);
    });
  });
});
