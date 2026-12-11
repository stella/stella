import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { lookupByKrsNumber, lookupFullByKrsNumber } from "./client.js";
import { KrsAPIError, KrsValidationError } from "./errors.js";
import type { KrsLookupResponse } from "./types.js";

const FIXTURE_DIR = new URL("__fixtures__/", import.meta.url);
const readFixture = async (name: string): Promise<KrsLookupResponse> => {
  const value: unknown = await Bun.file(new URL(name, FIXTURE_DIR)).json();
  // SAFETY: fixtures are recorded KRS API responses, with each entity
  // rewritten to invented particulars, committed alongside the tests;
  // runtime validation here would only catch drift between an upstream
  // payload and the committed JSON, which is precisely what the
  // assertions below check anyway.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as KrsLookupResponse;
};

const urlString = (input: URL | Request | string): string => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
};

const installFetchStub = (
  handler: (
    input: URL | Request | string,
    init?: RequestInit,
  ) => Promise<Response>,
) => {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: URL | Request | string, init?: RequestInit) =>
      handler(input, init),
    { preconnect: original.preconnect },
  );
  return () => {
    globalThis.fetch = original;
  };
};

// ---------------------------------------------------------------------------
// Mocked fetch tests using captured upstream fixtures.
// ---------------------------------------------------------------------------
describe("lookupByKrsNumber (fixture)", () => {
  let restore: () => void = () => {
    // noop until installFetchStub assigns a real teardown
  };
  afterEach(() => {
    restore();
    restore = () => {
      // noop
    };
  });

  test("parses a recorded joint-stock company payload via the RejP probe", async () => {
    const body = await readFixture("lookup-joint-stock-company.json");
    const seen: string[] = [];
    let signal: AbortSignal | null | undefined;
    restore = installFetchStub(async (input, init) => {
      const url = urlString(input);
      seen.push(url);
      signal = init?.signal;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const controller = new AbortController();
    const lookup = lookupByKrsNumber("0001947279", {
      observer: "unobserved",
      signal: controller.signal,
    });
    expect(signal?.aborted).toBe(false);
    controller.abort();
    expect(signal?.aborted).toBe(true);
    const entity = await lookup;
    expect(entity).not.toBeNull();
    expect(entity?.name).toBe("WIŚLAŃSKIE STUDIO GIER SPÓŁKA AKCYJNA");
    // Pin the URL shape so a refactor cannot silently drift the
    // path or query format.
    expect(seen).toHaveLength(1);
    expect(seen.at(0)).toBe(
      "https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0001947279?rejestr=P&format=json",
    );
  });

  test("refuses a current extract with another company's KRS number", async () => {
    const body = await readFixture("lookup-joint-stock-company.json");
    restore = installFetchStub(async () => Response.json(body));
    const error = await rejectionOf(
      lookupByKrsNumber("0001946305", { observer: "unobserved" }),
    );
    expect(error).toBeInstanceOf(KrsAPIError);
  });

  test("falls back to the RejS probe on a RejP 404", async () => {
    const associationBody = await readFixture("lookup-church-charity.json");
    const seen: string[] = [];
    let observedRequests = 0;
    const observationErrors: unknown[] = [];
    restore = installFetchStub(async (input) => {
      const url = urlString(input);
      seen.push(url);
      if (url.includes("rejestr=P")) {
        return new Response(
          JSON.stringify({ title: "Not Found", status: 404 }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(associationBody), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const entity = await lookupByKrsNumber("0001946313", {
      observer: {
        onRequest: () => {
          observedRequests += 1;
        },
        onError: (cause) => {
          observationErrors.push(cause);
        },
      },
    });
    expect(entity).not.toBeNull();
    expect(entity?.register).toBe("RejS");
    expect(seen).toHaveLength(2);
    expect(observedRequests).toBe(seen.length);
    expect(observationErrors).toEqual([]);
    expect(seen.at(0)).toContain("rejestr=P");
    expect(seen.at(1)).toContain("rejestr=S");
  });

  test("returns null when both sub-registers 404", async () => {
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify({ title: "Not Found", status: 404 }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const entity = await lookupByKrsNumber("0000000001", {
      observer: "unobserved",
    });
    expect(entity).toBeNull();
  });

  test("skips the fallback probe when register is pinned", async () => {
    const body = await readFixture("lookup-church-charity.json");
    const seen: string[] = [];
    restore = installFetchStub(async (input) => {
      const url = urlString(input);
      seen.push(url);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await lookupByKrsNumber("0001946313", {
      observer: "unobserved",
      register: "RejS",
    });
    expect(seen).toHaveLength(1);
    expect(seen.at(0)).toContain("rejestr=S");
  });

  test("surfaces 500 errors as KrsAPIError", async () => {
    restore = installFetchStub(
      async () =>
        new Response(
          JSON.stringify({
            type: "https://tools.ietf.org/html/rfc7231#section-6.6.1",
            title: "Internal Server Error",
            status: 500,
            detail: "Upstream timeout",
          }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );

    expect(
      await rejectionOf(
        lookupByKrsNumber("0001946283", { observer: "unobserved" }),
      ),
    ).toMatchObject({
      name: "KrsAPIError",
      httpStatus: 500,
      upstreamTitle: "Internal Server Error",
      upstreamDetail: "Upstream timeout",
    });
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
describe("lookupByKrsNumber validation", () => {
  test("rejects shorter inputs (no implicit padding)", async () => {
    expect(
      await rejectionOf(
        lookupByKrsNumber("1946283", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(KrsValidationError);
    expect(
      await rejectionOf(
        lookupByKrsNumber("001946283", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(KrsValidationError);
  });

  test("rejects non-digit inputs", async () => {
    expect(
      await rejectionOf(
        lookupByKrsNumber("000000abcd", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(KrsValidationError);
    expect(
      await rejectionOf(
        lookupByKrsNumber("0001-946283", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(KrsValidationError);
  });
});

describe("KRS full detail (recorded excerpts with invented particulars)", () => {
  let restore = () => {
    // Assigned by each fetch stub.
  };
  afterEach(() => restore());

  test("projects the board, proxy powers, filing mentions and full-extract history", async () => {
    const current = await Bun.file(
      new URL("full-current-excerpt.json", FIXTURE_DIR),
    ).text();
    const history = await Bun.file(
      new URL("full-history-excerpt.json", FIXTURE_DIR),
    ).text();
    const requests: string[] = [];
    restore = installFetchStub(async (input) => {
      const url = urlString(input);
      requests.push(url);
      return new Response(url.includes("/OdpisAktualny/") ? current : history);
    });
    const result = await lookupFullByKrsNumber("0001946305", {
      observer: "unobserved",
      reserveHistoryRequest: async () => true,
    });
    expect(result?.entity.name).toBe("BIELAWSKA PETROCHEMIA SPÓŁKA AKCYJNA");
    expect(result?.full.representation).toMatchObject({
      status: "ok",
      value: {
        members: [{ name: "TOMASZ WIERZBICKI", role: "PREZES ZARZĄDU" }],
        proxies: [
          {
            name: "EWA MAJCHRZAK",
            role: expect.stringContaining("[identifier omitted]"),
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain("00000000000");
    expect(result?.full.filingMentions).toMatchObject({
      status: "ok",
      value: [
        {
          scope: "company",
          filedOn: "2026-06-27",
          period: "OD 01.01.2025 DO 31.12.2025",
        },
        { scope: "group", filedOn: "2026-06-27" },
      ],
    });
    expect(result?.full.history).toMatchObject({
      status: "ok",
      value: {
        totalEntries: 2,
        recentEntries: [{ entryNumber: 151 }, { entryNumber: 1 }],
        registeredNames: [
          {
            name: "DOLNOŚLĄSKIE ZAKŁADY PETROCHEMICZNE SPÓŁKA AKCYJNA",
            introducedByEntry: 1,
            removedByEntry: 151,
          },
          {
            name: "BIELAWSKA PETROCHEMIA SPÓŁKA AKCYJNA",
            introducedByEntry: 151,
            removedByEntry: null,
          },
        ],
      },
    });
    expect(requests).toEqual([
      "https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0001946305?rejestr=P&format=json",
      "https://api-krs.ms.gov.pl/api/krs/OdpisPelny/0001946305?rejestr=P&format=json",
    ]);
  });

  test.each([
    { budget: false, status: 200, history: "", reason: "request-budget" },
    { budget: true, status: 503, history: "", reason: "request-failed" },
    {
      budget: true,
      status: 200,
      history: '{"odpis":{"naglowekP":{"numerKRS":"0001946283"}}}',
      reason: "invalid-response",
    },
  ])(
    "keeps the current extract when history is unavailable: $reason",
    async ({ budget, status, history, reason }) => {
      const current = await Bun.file(
        new URL("full-current-excerpt.json", FIXTURE_DIR),
      ).text();
      let requests = 0;
      restore = installFetchStub(async () =>
        ++requests === 1
          ? new Response(current)
          : new Response(history, { status }),
      );
      const result = await lookupFullByKrsNumber("0001946305", {
        observer: "unobserved",
        reserveHistoryRequest: async () => budget,
      });
      expect(result?.entity.krsNumber).toBe("0001946305");
      expect(result?.full.representation.status).toBe("ok");
      expect(result?.full.filingMentions.status).toBe("ok");
      expect(result?.full.history).toMatchObject({
        status: "unavailable",
        reason,
      });
      expect(requests).toBe(budget ? 2 : 1);
    },
  );
});
