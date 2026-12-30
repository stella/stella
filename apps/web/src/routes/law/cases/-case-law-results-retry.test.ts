import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { decisionsPageOptions } from "@/features/case-law/queries/decisions";
import { APIError } from "@/lib/errors/api";
import { ensureRouteQueryData } from "@/lib/react-query";

import { resultsOrOutage } from "./-case-law-route-helpers";

for (const { status, reads } of [
  { status: 429, reads: 2 },
  { status: 503, reads: 2 },
  { status: 400, reads: 1 },
]) {
  test(`a server results page settles a ${status} response in ${reads} read(s)`, async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    let calls = 0;
    const failure = new APIError({ status, message: "Search failed" });
    const read = resultsOrOutage(
      ensureRouteQueryData(client, {
        ...decisionsPageOptions({
          filters: { country: "CZE", excerpt: "short", search: "contract" },
          page: 1,
        }),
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
    expect(calls).toBe(reads);
    client.clear();
  });
}
