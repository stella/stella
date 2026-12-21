import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { decisionFilterValidationOptions } from "@/features/case-law/queries/decisions";
import { APIError, shouldRetryAPIRequest } from "@/lib/errors/api";
import { ensureRouteQueryData } from "@/lib/react-query";

import { resultsOrOutage } from "./-case-law-route-helpers";

for (const status of [429, 503, 400]) {
  test(`server filter validation settles on the first ${status} response`, async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: shouldRetryAPIRequest, retryDelay: 0 },
      },
    });
    let calls = 0;
    const failure = new APIError({ status, message: "Validation failed" });
    const read = resultsOrOutage(
      ensureRouteQueryData(client, {
        ...decisionFilterValidationOptions({ country: "CZE", lang: "cs" }),
        queryFn: async () => {
          calls += 1;
          throw failure;
        },
      }),
    );
    if (status === 400) {
      expect(await rejectionOf(read)).toBe(failure);
    } else {
      expect(await read).toBeNull();
    }
    expect(calls).toBe(1);
    client.clear();
  });
}
