import { environmentManager, QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { decisionsPageOptions } from "@/features/case-law/queries/decisions";
import { APIError } from "@/lib/errors/api";
import { ensureRouteQueryData } from "@/lib/react-query";

import { resultsOrOutage } from "./-case-law-route-helpers";

const ambientIsServer = environmentManager.isServer();

afterEach(() => {
  environmentManager.setIsServer(() => ambientIsServer);
});

test.each([
  { side: "server", status: 429, reads: 2 },
  { side: "server", status: 503, reads: 2 },
  { side: "server", status: 400, reads: 1 },
  { side: "browser", status: 429, reads: 4 },
  { side: "browser", status: 503, reads: 4 },
  { side: "browser", status: 400, reads: 1 },
] as const)(
  "a $side results page settles a $status response in $reads read(s)",
  async ({ side, status, reads }) => {
    environmentManager.setIsServer(() => side === "server");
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
  },
);
