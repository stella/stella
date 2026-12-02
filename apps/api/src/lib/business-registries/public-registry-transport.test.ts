import { Result } from "better-result";
import { expect, test } from "bun:test";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

import {
  createLocalRegistryBudget,
  publicRegistryRequestControls,
} from "./public-registry-budget";
import { authorizedRegistryTransport } from "./public-registry-transport";

const gleifUrl = new URL("https://api.gleif.org/api/v1/lei-records");

const localControls = () =>
  publicRegistryRequestControls(
    "gleif",
    createLocalRegistryBudget(() => 0),
  );

test("honors Retry-After even when the response body stalls", async () => {
  const permit = grantThirdPartyOutboundPermit();
  let requests = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      cancelled = true;
    },
  });
  const transport = authorizedRegistryTransport("gleif", permit, "unobserved", {
    budget: localControls(),
    fetchStream: (options) => {
      expect(options.permit).toBe(permit);
      requests += 1;
      return Promise.resolve(
        Result.ok({
          body,
          headers: new Headers({ "retry-after": "15" }),
          ok: false,
          status: 429,
        }),
      );
    },
  });

  const failure = { error: { type: "rate-limited", retryAfterMs: 15_000 } };
  expect(await transport(gleifUrl)).toMatchObject(failure);
  expect(cancelled).toBe(true);
  expect(await transport(gleifUrl)).toMatchObject(failure);
  expect(requests).toBe(1);
});

test("rejects malformed UTF-8 before parsing registry JSON", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(34, 255, 34));
      controller.close();
    },
  });
  const transport = authorizedRegistryTransport(
    "gleif",
    grantThirdPartyOutboundPermit(),
    "unobserved",
    {
      budget: localControls(),
      fetchStream: () =>
        Promise.resolve(
          Result.ok({
            body,
            headers: new Headers(),
            ok: true,
            status: 200,
          }),
        ),
    },
  );
  expect(await transport(gleifUrl)).toMatchObject({
    error: { type: "unavailable" },
  });
});
