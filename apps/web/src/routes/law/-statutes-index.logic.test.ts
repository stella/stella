import { QueryClient } from "@tanstack/react-query";
import { describe, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { runInRequest } from "@stll/start-runtime/test-request";

import { statutesInfiniteOptions } from "@/features/statutes/queries/statutes";
import { statutesIndexSearchSchema } from "@/features/statutes/statute-index-search.schema";
import { statuteDocumentIdentity } from "@/lib/legal/statute-act-number";
import { toSafeId } from "@/lib/safe-id";
import {
  createStatuteListFilters,
  createStatutesIndexHead,
  loadPublicStatutesIndex,
} from "@/routes/law/-statutes-index.logic";

test.each([
  { eli: "/eli/cz/sb/2012/89", country: "CZE" },
  { eli: "/eli/sk/zz/1964/40", country: "SVK" },
  { eli: "/eli/sk/zz/2015/300", country: "SVK" },
  { eli: "CZ/2012/89", country: "CZE" },
])(
  "the year list filter agrees with the displayed statute identity for $eli",
  ({ eli, country }) => {
    const identity = statuteDocumentIdentity(eli);
    const search = v.parse(statutesIndexSearchSchema, {
      year: identity.year === null ? undefined : Number(identity.year),
    });
    const filters = createStatuteListFilters(country, search);
    expect(filters.year ?? null).toBe(statuteDocumentIdentity(eli).year);
  },
);

test("publication year scopes statute list filters and cache identity", () => {
  const search = v.parse(statutesIndexSearchSchema, {
    type: "statute",
    year: 2012,
  });
  const filters = createStatuteListFilters("cze", search);
  expect(filters).toEqual({
    country: "CZE",
    documentType: "statute",
    year: "2012",
  });
  const options = statutesInfiniteOptions(filters);
  expect(options.queryKey.at(-1)).toMatchObject({ year: "2012" });
  expect(options.queryKey).not.toEqual(
    statutesInfiniteOptions({ ...filters, year: "2013" }).queryKey,
  );
});

test("publication year reaches the public statute list request", async () => {
  const requests: URL[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0]) => {
        requests.push(
          new URL(input instanceof Request ? input.url : String(input)),
        );
        return Response.json({ items: [], nextCursor: null });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const queryClient = new QueryClient();
  try {
    // Server-side API reads forward the incoming request's cookies, so the
    // read runs inside a request as it does during SSR.
    await runInRequest(async () => {
      await queryClient.infiniteQuery(
        statutesInfiniteOptions(
          createStatuteListFilters(
            "svk",
            v.parse(statutesIndexSearchSchema, { year: 1964 }),
          ),
        ),
      );
    }, new Request("http://localhost:3000/law"));
    expect(requests).toHaveLength(1);
    expect(requests.at(0)?.pathname).toBe("/v1/law/statutes");
    expect(requests.at(0)?.searchParams.get("country")).toBe("SVK");
    expect(requests.at(0)?.searchParams.get("year")).toBe("1964");
  } finally {
    fetch.mockRestore();
    queryClient.clear();
  }
});

describe("a column order in the list address", () => {
  const readRequests = async (search: Record<string, unknown>) => {
    const requests: URL[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          requests.push(
            new URL(input instanceof Request ? input.url : String(input)),
          );
          return Response.json({ items: [], nextCursor: null });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const queryClient = new QueryClient();
    try {
      await queryClient.infiniteQuery(
        statutesInfiniteOptions(
          createStatuteListFilters(
            "cze",
            v.parse(statutesIndexSearchSchema, search),
          ),
        ),
      );
      return requests;
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  };

  test("reaches the request with the year that bounds it", async () => {
    const requests = await readRequests({
      year: 2012,
      order: "amendments-desc",
    });
    expect(requests.at(0)?.searchParams.get("sort")).toBe("amendments-desc");
    expect(requests.at(0)?.searchParams.get("year")).toBe("2012");
  });

  test("is left out without a year, so the list reads its default order", async () => {
    const requests = await readRequests({ order: "amendments-desc" });
    expect(requests).toHaveLength(1);
    expect(requests.at(0)?.searchParams.has("sort")).toBe(false);
  });

  test("an order this build does not know reads as the default order", () => {
    const search = v.parse(statutesIndexSearchSchema, {
      year: 2012,
      order: "popularity-desc",
    });
    expect(search.order).toBeUndefined();
  });
});

describe("public statute full-text loader", () => {
  test.each(["enter", "preload", "stay"])(
    "%s returns the server shell without starting API queries",
    async (cause) => {
      const requests: string[] = [];
      const fetch = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async (input: Parameters<typeof globalThis.fetch>[0]) => {
            requests.push(input instanceof Request ? input.url : String(input));
            return Response.json({ items: [], nextCursor: null });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      const queryClient = new QueryClient();
      const searches = ["contractual obligations", "občanské právo"];
      try {
        for (const q of searches) {
          const result = await loadPublicStatutesIndex({
            cause,
            country: "cze",
            queryClient,
            search: v.parse(statutesIndexSearchSchema, { q, type: "statute" }),
          });
          expect(result).toEqual({ statutes: [] });
          // Query creation precedes a request: an empty cache rules out background prefetch too.
          expect(queryClient.getQueryCache().getAll()).toEqual([]);
          expect(requests).toEqual([]);
        }
      } finally {
        fetch.mockRestore();
        queryClient.clear();
      }
    },
  );
});

test("the document head names and links every act on the page", () => {
  const search = v.parse(statutesIndexSearchSchema, {});
  const head = JSON.stringify(
    createStatutesIndexHead({
      country: "cze",
      search,
      statutes: [
        {
          country: "CZE",
          documentType: "zákon",
          eli: "/eli/cz/sb/2012/89",
          id: toSafeId<"legislationDocument">(
            "0198c0de-0000-7000-8000-000000000001",
          ),
          slug: null,
          title: "89/2012 Sb., občanský zákoník",
        },
      ],
    }),
  );
  expect(head).toContain("Zákon č. 89/2012 Sb., občanský zákoník");
  expect(head).toContain("/law/cze/statutes/");
  for (const statutes of [[], undefined]) {
    expect(
      JSON.stringify(
        createStatutesIndexHead({ country: "cze", search, statutes }),
      ),
    ).not.toContain("itemListElement");
  }
});
