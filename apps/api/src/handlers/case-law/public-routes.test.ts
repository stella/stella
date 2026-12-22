import { afterAll, describe, expect, test } from "bun:test";

import {
  PUBLIC_COUNTRIES,
  PUBLIC_COUNTRY_CAPABILITIES,
  PUBLIC_COUNTRY_UNAVAILABLE_STATUS,
} from "@stll/api-contract/public-country-capability";
import {
  CASE_LAW_SEARCH_PAGINATION_OUTCOMES,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_TOTAL_NOT_COUNTED,
  searchPageEnd,
} from "@stll/api-contract/search";

import {
  publicCaseLawRoute,
  searchDecisionsCallOutcome,
} from "@/api/handlers/case-law/public-routes";
import { createHttpApp } from "@/api/http/app";
import {
  DECISION_PAGE_BEYOND_DEPTH_MESSAGE,
  DECISION_PAGE_CURSOR_AND_OFFSET_MESSAGE,
} from "@/api/lib/case-law/decision-page-offset";
import { LIMITS } from "@/api/lib/limits";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";

const server = serveForTest(
  createHttpApp({ routes: publicCaseLawRoute, middleware: [errorBoundary] }),
);
afterAll(async () => {
  await server.stop();
});

describe("public case-law routes", () => {
  test.each(
    PUBLIC_COUNTRIES.filter(
      (country) => PUBLIC_COUNTRY_CAPABILITIES[country].caseLaw !== "admitted",
    ),
  )(
    "advertised %s reports its capability before reading data",
    async (country) => {
      const response = await server.fetch(
        new Request(`http://localhost/case/decisions?country=${country}`),
      );
      expect(response.status).toBe(PUBLIC_COUNTRY_UNAVAILABLE_STATUS);
      expect(await response.json()).toMatchObject({
        status: "unavailable",
        country,
        reason: PUBLIC_COUNTRY_CAPABILITIES[country].caseLaw,
      });
    },
  );

  test("rejects invalid public search source IDs before handler execution", async () => {
    const response = await server.fetch(
      new Request("http://localhost/case/decisions/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "shareholder dispute",
          country: "CZE",
          sourceId: "not-a-uuid",
        }),
      }),
    );

    expect(response.status).toBe(422);
  });

  test("rejects a portrait request for an unreadable judge id before data access", async () => {
    // Same shape as the cursor case above: the answer arrives before any
    // database or object-store access, so a malformed id never reaches them.
    const response = await server.fetch(
      new Request("http://localhost/case/judges/not-a-uuid/portrait"),
    );

    expect(response.status).toBe(422);
  });

  test("rejects invalid list cursor IDs before handler execution", async () => {
    // Unpadded base64url, as every cursor is, of a value no encoder wrote.
    const cursor = Buffer.from("not-a-cursor").toBase64({
      alphabet: "base64url",
      omitPadding: true,
    });
    const response = await server.fetch(
      new Request(
        `http://localhost/case/decisions?country=CZE&cursor=${cursor}`,
      ),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Invalid cursor" });
  });

  describe("a page addressed by offset stays within the result depth", () => {
    const search = async (body: Record<string, unknown>) =>
      await server.fetch(
        new Request("http://localhost/case/decisions/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: "náhrada škody",
            country: "CZE",
            ...body,
          }),
        }),
      );
    const list = async (query: string) =>
      await server.fetch(
        new Request(`http://localhost/case/decisions?country=CZE&${query}`),
      );
    // The deepest page a 25-row page size reaches ends exactly on the bound,
    // so one more row is the first request past it.
    const lastPageOffset = LIMITS.caseLawResultDepthMax - 25;

    test("a search page past the deepest result is refused before any read", async () => {
      const response = await search({ limit: 25, offset: lastPageOffset + 1 });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        message: DECISION_PAGE_BEYOND_DEPTH_MESSAGE,
      });
    });

    test("a refused search is still one call record, and carries no query text", async () => {
      const recording = installRecordingLogger();
      try {
        await search({ limit: 25, offset: lastPageOffset + 1 });

        const calls = recording.records.filter(
          ({ message }) => message === "case_law.search_call.completed",
        );
        expect(calls).toHaveLength(1);
        const attributes = calls.at(0)?.attributes ?? {};
        expect(attributes).toMatchObject({
          surface: "http",
          shape: "term/none/1/deep",
          outcome: "refused",
          country: "CZE",
          phrasingRecords: 0,
        });
        for (const value of Object.values(attributes)) {
          expect(String(value)).not.toContain("náhrada");
        }
      } finally {
        recording.restore();
      }
    });

    test("a call record names an admitted country or none, never the caller's text", async () => {
      const recording = installRecordingLogger();
      try {
        await search({ country: "Freedonia" });

        const call = recording.records.find(
          ({ message }) => message === "case_law.search_call.completed",
        );
        expect(call?.attributes).toMatchObject({ outcome: "refused" });
        expect(call?.attributes).not.toHaveProperty("country");
        expect(JSON.stringify(call)).not.toContain("Freedonia");
      } finally {
        recording.restore();
      }
    });

    test("a browse page past the deepest result is refused before any read", async () => {
      const response = await list(`limit=25&offset=${lastPageOffset + 1}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        message: DECISION_PAGE_BEYOND_DEPTH_MESSAGE,
      });
    });

    test("an offset at or past the depth is not a valid request at all", async () => {
      const searched = await search({ offset: LIMITS.caseLawResultDepthMax });
      const listed = await list(`offset=${LIMITS.caseLawResultDepthMax}`);

      expect(searched.status).toBe(422);
      expect(listed.status).toBe(422);
    });

    test("a page cannot be placed by a cursor and an offset at once", async () => {
      const searched = await search({ cursor: "c2NvcmU6aWQ", offset: 25 });
      const listed = await list("cursor=c2NvcmU6aWQ&offset=25");

      expect([searched.status, listed.status]).toEqual([400, 400]);
      expect([await searched.json(), await listed.json()]).toEqual([
        { message: DECISION_PAGE_CURSOR_AND_OFFSET_MESSAGE },
        { message: DECISION_PAGE_CURSOR_AND_OFFSET_MESSAGE },
      ]);
    });
  });

  // A country not yet launched answers typed unavailable on every search
  // route, before any database read.
  test("an unlaunched country returns typed unavailable on every search route", async () => {
    const urls = [
      "/case/decisions?country=AUT",
      "/case/decisions/facets?country=AUT",
      "/case/decisions/status?country=AUT",
      "/case/decisions/latest?country=AUT",
      "/case/provisions/citation-counts?jurisdiction=AUT&eli=SK/2012/89",
    ];
    const requests = urls.map((url) => new Request(`http://localhost${url}`));
    requests.push(
      new Request("http://localhost/case/provisions/citing-decisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jurisdiction: "AUT", work: "synthetic" }),
      }),
    );
    requests.push(
      new Request("http://localhost/case/decisions/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ country: "AUT", query: "synthetic" }),
      }),
    );
    for (const request of requests) {
      const response = await server.fetch(request);
      expect(response.status, request.url).toBe(
        PUBLIC_COUNTRY_UNAVAILABLE_STATUS,
      );
      expect(await response.json()).toMatchObject({
        status: "unavailable",
        country: "AUT",
        reason: "pending_public",
        code: "public_country_unavailable",
        domain: "caseLaw",
      });
    }
  });

  test("unadvertised countries remain a miss", async () => {
    const response = await server.fetch(
      new Request("http://localhost/case/decisions?country=Germany"),
    );
    expect(response.status).toBe(404);
  });

  test("every spelling of one country reaches the same admitted country", async () => {
    // A cursor the route cannot decode, so the answer is reached after the
    // country has been read and admitted and before any data access: the
    // spelling passed if the cursor is what the route complains about.
    // Unpadded base64url, as every cursor is, of a value no encoder wrote.
    const cursor = Buffer.from("not-a-cursor").toBase64({
      alphabet: "base64url",
      omitPadding: true,
    });

    for (const country of ["CZE", "CZ", "cze", "Česko", "Czech Republic"]) {
      const response = await server.fetch(
        new Request(
          `http://localhost/case/decisions?country=${encodeURIComponent(country)}&cursor=${cursor}`,
        ),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Invalid cursor" });
    }
  });

  test("a country nothing spells names the forms that are accepted", async () => {
    const requests = [
      new Request("http://localhost/case/decisions?country=Freedonia"),
      new Request("http://localhost/case/decisions/facets?country=Freedonia"),
      new Request("http://localhost/case/decisions/status?country=Freedonia"),
      new Request("http://localhost/case/decisions/latest?country=Freedonia"),
      new Request(
        "http://localhost/case/decisions/by-slug/a-case?country=Freedonia",
      ),
      new Request("http://localhost/case/provisions/citing-decisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jurisdiction: "Freedonia", work: "synthetic" }),
      }),
      new Request("http://localhost/case/decisions/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ country: "Freedonia", query: "synthetic" }),
      }),
    ];

    for (const request of requests) {
      const response = await server.fetch(request);

      // The answer is the reader's own ask, so it names the notations
      // ("CZE", the country's name) and the countries there is law for.
      expect(response.status).toBe(400);
      const body = await response.text();
      expect(body).toContain("ISO 3166-1");
      expect(body).toContain("Czechia");
      expect(body).toContain("CZE");
    }
  });
});

describe("an HTTP search call record says how its page ended", () => {
  const pages = CASE_LAW_SEARCH_PAGINATION_OUTCOMES.flatMap(
    (paginationOutcome) =>
      Object.values(SEARCH_PAGE_REACH).flatMap((pageReach) =>
        [null, "next"].map((nextCursor) => ({
          nextCursor,
          paginationOutcome,
          pageReach,
        })),
      ),
  );
  test.each(pages)(
    "a page with no hits ending $paginationOutcome.type ($paginationOutcome.reason) at reach $pageReach, cursor $nextCursor",
    (end) => {
      const outcome = searchDecisionsCallOutcome({
        type: "answered",
        answer: {
          hits: [],
          facets: null,
          total: SEARCH_TOTAL_NOT_COUNTED,
          hitOrder: "all_words_first",
          relaxedHitCount: 0,
          termDecisionCounts: null,
          queryUsed: "nájemné",
          warnings: [],
          ...end,
        },
      });
      const stopped =
        end.paginationOutcome.type === "truncated" ||
        searchPageEnd({
          nextCursor: end.nextCursor,
          paginationOutcome: end.paginationOutcome,
          reach: end.pageReach,
        }) === SEARCH_PAGE_END.STOPPED;
      expect(outcome).toBe(stopped ? "partial" : "miss");
    },
  );
});
