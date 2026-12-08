import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

import { CASE_LAW_BROWSE_LISTING_DEPTH } from "@stll/api-contract/case-law-browse-hubs";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cze/courts" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { QueryClient } = await import("@tanstack/react-query");
const { isNotFound } = await import("@tanstack/react-router");
const { Route } = await import("./$");

const isRouteHook = (
  value: unknown,
): value is (args: Record<string, unknown>) => unknown =>
  typeof value === "function";

const loader: unknown = Route.options.loader;
if (!isRouteHook(loader)) {
  throw new TypeError("Court browse route must have a loader");
}

afterAll(async () => {
  await unregisterDomEnvironment();
});

const court = "Nejvyšší soud";
const catalog = { courts: [court], truncated: false };
const years = { periods: [{ value: 2023, count: 20 }] };
const months = {
  periods: [{ value: 5, count: CASE_LAW_BROWSE_LISTING_DEPTH + 1 }],
};
const days = { periods: [{ value: 17, count: 20 }] };
const catalogKey = ["case-law-browse", "courts", "CZE"];

for (const scenario of [
  {
    name: "bare court path refuses before reading the corpus",
    splat: "",
    responses: [],
    keys: [],
    missing: true,
  },
  {
    name: "malformed period refuses before reading the corpus",
    splat: "nejvyssi-soud/2023/13",
    responses: [],
    keys: [],
    missing: true,
  },
  {
    name: "unknown court refuses after the catalog without a calendar read",
    splat: "neznamy-soud",
    responses: [catalog],
    keys: [catalogKey],
    missing: true,
  },
  {
    name: "court reads exactly its catalog and year calendar",
    splat: "nejvyssi-soud",
    responses: [catalog, years],
    keys: [
      catalogKey,
      ["case-law-browse", "calendar", "CZE", court, null, null],
    ],
    missing: false,
    periods: years.periods,
  },
  {
    name: "split month reads days after confirming its month count",
    splat: "nejvyssi-soud/2023/05",
    responses: [catalog, months, days],
    keys: [
      catalogKey,
      ["case-law-browse", "calendar", "CZE", court, 2023, null],
      ["case-law-browse", "calendar", "CZE", court, 2023, 5],
    ],
    missing: false,
    periods: days.periods,
  },
  {
    name: "split month pagination refuses without reading days or decisions",
    splat: "nejvyssi-soud/2023/05/page/2",
    responses: [catalog, months],
    keys: [
      catalogKey,
      ["case-law-browse", "calendar", "CZE", court, 2023, null],
    ],
    missing: true,
  },
]) {
  test(scenario.name, async () => {
    const queryClient = new QueryClient();
    const reads = spyOn(queryClient, "query").mockRejectedValue(
      new TypeError("Unexpected browse read"),
    );
    for (const response of scenario.responses) {
      reads.mockResolvedValueOnce(response);
    }
    try {
      const outcome: unknown = await Promise.resolve()
        .then(() =>
          loader({
            context: { queryClient },
            params: { country: "cze", _splat: scenario.splat },
          }),
        )
        .then(
          (value: unknown) => value,
          (error: unknown) => error,
        );
      expect(reads.mock.calls.map(([options]) => options.queryKey)).toEqual(
        scenario.keys,
      );
      if (scenario.missing) {
        expect(isNotFound(outcome)).toBe(true);
      } else {
        expect(outcome).toMatchObject({
          scope: "CZE",
          court,
          page: { kind: "periods", periods: scenario.periods },
        });
      }
    } finally {
      reads.mockRestore();
      queryClient.clear();
    }
  });
}
