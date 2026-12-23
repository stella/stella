import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

// Finnish Patent and Registration Office, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).
// Adapted from PRH (https://avoindata.prh.fi/opendata-registerednotices-api/v3/)
// with synthetic identifiers. Preserve repeated notices and pre-coverage rows.
import notices from "../fi/__fixtures__/registration-notices.json";
import {
  lookupByBusinessId,
  readRegistrationHistory,
  searchByName,
} from "./client.js";
import { PrhAPIError, PrhRequestError, PrhValidationError } from "./errors.js";
import { parseCompany } from "./parse.js";
import type { PrhCompaniesResponse } from "./types.js";

const FIXTURE_DIR = new URL("__fixtures__/", import.meta.url);
const readFixture = async (name: string): Promise<PrhCompaniesResponse> => {
  const value: unknown = await Bun.file(new URL(name, FIXTURE_DIR)).json();
  // SAFETY: fixtures are captured directly from the live PRH API and
  // committed alongside the tests; runtime validation here would only
  // catch drift between an upstream payload and the committed JSON,
  // which is precisely what the assertions below check anyway.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as PrhCompaniesResponse;
};

const installFetchStub = (
  handler: (input: URL | Request | string) => Promise<Response>,
) => {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: URL | Request | string) => handler(input),
    { preconnect: original.preconnect },
  );
  return () => {
    globalThis.fetch = original;
  };
};

const getFetchInputUrl = (input: URL | Request | string): string => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
};

// ---------------------------------------------------------------------------
// Mocked fetch tests using captured upstream fixtures.
// ---------------------------------------------------------------------------
describe("lookupByBusinessId (fixture)", () => {
  let restore: () => void = () => {
    // noop until installFetchStub assigns a real teardown
  };
  afterEach(() => {
    restore();
    restore = () => {
      // noop
    };
  });

  test("parses the live Nokia payload", async () => {
    const body = await readFixture("lookup-nokia.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const company = await lookupByBusinessId("0112038-9", {
      observer: "unobserved",
    });
    expect(company).not.toBeNull();
    expect(company?.businessId).toBe("0112038-9");
    expect(company?.name).toBe("Nokia Oyj");
    expect(company?.legalForm).toBe("Public limited company");
    expect(company?.legalFormCode).toBe("17");
    expect(company?.mainBusinessLine).toEqual({
      code: "70100",
      description: "Activities of head offices",
    });
    expect(company?.status).toEqual({ type: "registered" });
    expect(company?.tradeRegisterRegistered).toBe(true);
    // Parallel names + trade names round-trip without the primary
    // "Nokia Oyj" entry duplicating itself.
    expect(
      company?.alternateNames.some((entry) => entry.name === "Nokia Oyj"),
    ).toBe(false);
    expect(
      company?.alternateNames.some(
        (entry) => entry.name === "Nokia Corporation" && entry.isCurrent,
      ),
    ).toBe(true);
  });

  test("rejects a different company on an exact lookup", async () => {
    const body = await readFixture("search-supercell.json");
    restore = installFetchStub(async () => Response.json(body));
    expect(
      await rejectionOf(
        lookupByBusinessId("0112038-9", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(PrhAPIError);
  });

  test("returns null when PRH yields totalResults: 0", async () => {
    const body = await readFixture("lookup-not-found.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const company = await lookupByBusinessId("0112038-9", {
      observer: "unobserved",
    });
    expect(company).toBeNull();
  });

  test("surfaces 400 errors as PrhAPIError", async () => {
    restore = installFetchStub(
      async () =>
        new Response(
          JSON.stringify({
            timestamp: "2026-01-01T00:00:00",
            message: "Parameter businessId is missing",
            errorcode: 1005,
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );

    expect(
      await rejectionOf(
        lookupByBusinessId("0112038-9", { observer: "unobserved" }),
      ),
    ).toMatchObject({
      name: "PrhAPIError",
      httpStatus: 400,
      upstreamCode: 1005,
    });
  });

  test("wraps malformed successful JSON as PrhRequestError", async () => {
    restore = installFetchStub(
      async () =>
        new Response("{not-json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    expect(
      await rejectionOf(
        lookupByBusinessId("0112038-9", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(PrhRequestError);
  });
});

describe("searchByName (fixture)", () => {
  let restore: () => void = () => {
    // noop until installFetchStub assigns a real teardown
  };
  afterEach(() => {
    restore();
    restore = () => {
      // noop
    };
  });

  test("parses the live Supercell search page", async () => {
    const body = await readFixture("search-supercell.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const results = await searchByName("Supercell", { observer: "unobserved" });
    expect(results.length).toBeGreaterThan(0);
    const supercell = results.find((entry) => entry.name === "Supercell Oy");
    expect(supercell).toBeDefined();
    expect(supercell?.businessId).toBe("2336509-6");
    expect(supercell?.address).toContain("HELSINKI");
  });

  test("applies the limit option client-side", async () => {
    const body = await readFixture("search-supercell.json");
    const requestedUrls: string[] = [];
    restore = installFetchStub(async (input) => {
      requestedUrls.push(getFetchInputUrl(input));
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const results = await searchByName("Supercell", {
      observer: "unobserved",
      limit: 1,
    });
    expect(results).toHaveLength(1);
    expect(requestedUrls.at(0)).toContain("maxResults=1");
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
describe("lookupByBusinessId validation", () => {
  test("rejects format violations", async () => {
    expect(
      await rejectionOf(
        lookupByBusinessId("01120389", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(PrhValidationError);
    expect(
      await rejectionOf(
        lookupByBusinessId("abcdefg-1", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(PrhValidationError);
  });

  test("rejects bad checksum", async () => {
    // 0112038-9 is valid; bump the check digit and it should fail.
    expect(
      await rejectionOf(
        lookupByBusinessId("0112038-0", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(PrhValidationError);
  });
});

describe("searchByName validation", () => {
  test("rejects empty input", async () => {
    expect(
      await rejectionOf(searchByName("", { observer: "unobserved" })),
    ).toBeInstanceOf(PrhValidationError);
    expect(
      await rejectionOf(searchByName("  ", { observer: "unobserved" })),
    ).toBeInstanceOf(PrhValidationError);
  });
});

describe("Finnish Trade Register history", () => {
  const read = async (response: Response) => {
    const body = await readFixture("lookup-nokia.json");
    const company = body.companies.at(0);
    if (!company) {
      throw new TypeError("missing Nokia company fixture");
    }
    const restore = installFetchStub(async () => response);
    try {
      return await readRegistrationHistory(
        { ...parseCompany(company), businessId: notices.businessId.value },
        {
          observer: "unobserved",
        },
      );
    } finally {
      restore();
    }
  };

  test("deduplicates repeated published notices and excludes pre-coverage rows", async () => {
    expect(await read(Response.json(notices))).toMatchObject({
      status: "ok",
      sourceUrl:
        "https://avoindata.prh.fi/opendata-registerednotices-api/v3/1234567-1",
      retrievedAt: expect.any(String),
      coverageFrom: "2014-11-07",
      excludesPrivateTraders: true,
      asOf: "2026-11-10",
      notices: [notices.publicNotices[0]],
    });
  });

  test("includes the first covered day and orders newest first", async () => {
    const first = {
      registrationDate: "2014-11-07",
      recordNumber: "2014/000005",
    };
    const history = await read(
      Response.json({
        ...notices,
        publicNotices: [first, ...notices.publicNotices],
      }),
    );
    expect(history).toMatchObject({
      status: "ok",
      notices: [notices.publicNotices[0], first],
    });
  });

  test.each([
    {
      rows: notices.publicNotices.slice(2),
      status: "outside-publication-window",
    },
    { rows: [], status: "no-covered-notices" },
    {
      rows: [{ registrationDate: "2025-02-30", recordNumber: "2025/234" }],
      status: "unavailable",
    },
  ])("classifies $status", async ({ rows, status }) => {
    expect(
      (await read(Response.json({ ...notices, publicNotices: rows }))).status,
    ).toBe(status);
  });

  test("never attaches another company's notices", async () => {
    expect(
      (
        await read(
          Response.json({ ...notices, businessId: { value: "1234567-0" } }),
        )
      ).status,
    ).toBe("unavailable");
  });
});
