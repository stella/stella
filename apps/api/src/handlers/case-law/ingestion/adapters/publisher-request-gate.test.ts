import { expect, test } from "bun:test";

import { LIMITER_STORE_UNAVAILABLE } from "@stll/api-contract/action-admission";
import { fetchPublisher } from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";
import { TimeoutError } from "@stll/concurrency/with-timeout";
import { rejectionOf } from "@stll/property-testing/rejection";

import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { LimiterStoreUnavailableError } from "@/api/lib/rate-limit/store-unavailable";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import { createPublisherRequestSlot } from "./publisher-request-gate";

const CONFIG = {
  intervalMs: 100,
  key: "publisher-test",
  publisherCode: "cellar-eu",
  publisher: "test",
  cooldown: "shared",
} as const;

const testFetch = createTestFetch();

for (const failure of ["connect", "command", "timeout", "reply"] as const) {
  test(`publisher ${failure} failures retain the shared unavailable outcome`, async () => {
    const cause =
      failure === "timeout"
        ? new TimeoutError({
            message: "Store command timed out",
            label: "publisher gate",
          })
        : new TypeError("Store unavailable");
    const slot = createPublisherRequestSlot(CONFIG, {
      redis: () => {
        if (failure === "connect") {
          throw cause;
        }
        return {
          send: () => {
            if (failure === "command" || failure === "timeout") {
              throw cause;
            }
            return "invalid";
          },
        };
      },
      sleep: async () => {},
    });
    const errors = [
      await rejectionOf(slot()),
      await rejectionOf(slot.tryReserve()),
      await rejectionOf(slot.readCooldown()),
      await rejectionOf(slot.defer(100)),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(LimiterStoreUnavailableError);
      expect(error).toHaveProperty("code", LIMITER_STORE_UNAVAILABLE.code);
      if (LimiterStoreUnavailableError.is(error)) {
        if (failure === "reply") {
          expect(error.cause).toHaveProperty("_tag", "PublisherGateReplyError");
        } else {
          expect(error.cause).toBe(cause);
        }
      }
    }
  });
}

test.each([{}, { retryPolicy: "publisher-backoff" }] as const)(
  "a request whose store does not answer is never sent, with %j",
  async (retries) => {
    const sent: string[] = [];
    testFetch.set(
      asFetchMock(async (input: string | URL | Request) => {
        sent.push(input instanceof Request ? input.url : String(input));
        return await Promise.resolve(new Response("served"));
      }),
    );
    registerPublisherRequestGate({
      createPublisherRequestSlot: (config) =>
        createPublisherRequestSlot(config, {
          redis: () => {
            throw new TypeError("Store unavailable");
          },
          sleep: async () => {},
        }),
      publisherGateReserves: () => true,
      openPublisherConnection: UNPACED_PUBLISHER_GATE.openPublisherConnection,
    });
    try {
      const error = await rejectionOf(
        fetchPublisher("https://publications.europa.eu/resource/x", {
          ...retries,
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          fetchStage: "document",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        }),
      );
      // The retrying sender reports every failure as the adapter's own.
      const cause = AdapterFetchError.is(error) ? error.cause : error;
      expect(cause).toBeInstanceOf(LimiterStoreUnavailableError);
      expect(sent).toEqual([]);
    } finally {
      registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
    }
  },
);

test("publisher configuration refusals preserve their identity", async () => {
  const cause = new ActionAdmissionError({
    message: "Configuration incomplete",
    reason: "configuration_incomplete",
  });
  const slot = createPublisherRequestSlot(CONFIG, {
    redis: () => {
      throw cause;
    },
    sleep: async () => {},
  });
  expect(await rejectionOf(slot())).toBe(cause);
});

test("publisher cancellation preserves the abort reason", async () => {
  const controller = new AbortController();
  const reason = new DOMException("Cancelled", "AbortError");
  controller.abort(reason);
  const slot = createPublisherRequestSlot(CONFIG, {
    redis: () => {
      throw new TypeError("Cancelled requests must not open storage");
    },
    sleep: async () => {},
  });
  expect(await rejectionOf(slot(controller.signal))).toBe(reason);
  expect(await rejectionOf(slot.tryReserve(controller.signal))).toBe(reason);
});
