import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { lookupBySiren, lookupBySiret, searchByName } from "./client.js";
import { RechercheEntreprisesValidationError } from "./errors.js";
import type { RechercheEntreprisesSearchResponse } from "./types.js";

const FIXTURE_DIR = new URL("__fixtures__/", import.meta.url);
const readFixture = async (
  name: string,
): Promise<RechercheEntreprisesSearchResponse> => {
  const value: unknown = await Bun.file(new URL(name, FIXTURE_DIR)).json();
  // SAFETY: fixtures are recorded API responses, with each company
  // rewritten to invented particulars, committed alongside the tests;
  // runtime validation here would only catch drift between an upstream
  // payload and the committed JSON, which is precisely what the
  // assertions below check anyway.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as RechercheEntreprisesSearchResponse;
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
describe("lookupBySiren (fixture)", () => {
  let restore: () => void = () => {
    // noop until installFetchStub assigns a real teardown
  };
  afterEach(() => {
    restore();
    restore = () => {
      // noop
    };
  });

  test("parses a recorded SIREN payload", async () => {
    const body = await readFixture("lookup-siren.json");
    let signal: AbortSignal | null | undefined;
    restore = installFetchStub(async (_input, init) => {
      signal = init?.signal;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const controller = new AbortController();
    const lookup = lookupBySiren("407333996", {
      observer: "unobserved",
      signal: controller.signal,
    });
    expect(signal?.aborted).toBe(false);
    controller.abort();
    expect(signal?.aborted).toBe(true);
    const company = await lookup;
    expect(company).not.toBeNull();
    expect(company?.siren).toBe("407333996");
    expect(company?.name).toBe("SAUVETERRE AUTOMOBILES SAS");
    expect(company?.status).toEqual({ type: "active" });
    expect(company?.legalFormCode).toBe("5710");
    expect(company?.headOffice?.siret).toBe("40733399604030");
    expect(company?.headOffice?.isHeadOffice).toBe(true);
    expect(company?.headOffice?.status).toEqual({ type: "open" });
    expect(company?.registryUrl).toBe(
      "https://annuaire-entreprises.data.gouv.fr/entreprise/407333996",
    );
    // SIREN lookups must not populate matchedEstablishment.
    expect(company?.matchedEstablishment).toBeNull();
  });

  test("returns null when total_results is 0", async () => {
    const body = await readFixture("lookup-not-found.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(
      await lookupBySiren("859329757", { observer: "unobserved" }),
    ).toBeNull();
  });

  test("returns null when the first result's siren does not match", async () => {
    // Defence-in-depth: upstream `q=` is a multi-field substring
    // search. A SIREN that does not match any unité légale but is a
    // substring of e.g. a phone number could in principle return a
    // different entity. The parser must require an exact SIREN match
    // before surfacing the hit.
    const body = await readFixture("lookup-siren.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(
      await lookupBySiren("476872999", { observer: "unobserved" }),
    ).toBeNull();
  });

  test("surfaces 5xx errors as RechercheEntreprisesAPIError", async () => {
    restore = installFetchStub(
      async () =>
        new Response(
          JSON.stringify({
            message: "Service temporarily unavailable",
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        ),
    );
    expect(
      await rejectionOf(lookupBySiren("407333996", { observer: "unobserved" })),
    ).toMatchObject({
      name: "RechercheEntreprisesAPIError",
      httpStatus: 503,
      upstreamMessage: "Service temporarily unavailable",
    });
  });

  test("translates an unparseable 200 body into RechercheEntreprisesAPIError", async () => {
    // A 200 with truncated JSON would otherwise bubble out as a bare
    // SyntaxError, bypass dispatch.ts's mapRechercheEntreprisesError,
    // and surface as HTTP 500. Translate it the same way 5xx is.
    restore = installFetchStub(
      async () =>
        new Response("{ not json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(
      await rejectionOf(lookupBySiren("407333996", { observer: "unobserved" })),
    ).toMatchObject({
      name: "RechercheEntreprisesAPIError",
      httpStatus: 200,
    });
  });
});

describe("lookupBySiret (fixture)", () => {
  let restore: () => void = () => {
    // noop until installFetchStub assigns a real teardown
  };
  afterEach(() => {
    restore();
    restore = () => {
      // noop
    };
  });

  test("parses a recorded SIRET payload", async () => {
    const body = await readFixture("lookup-siret.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const company = await lookupBySiret("40733399604030", {
      observer: "unobserved",
    });
    expect(company).not.toBeNull();
    expect(company?.siren).toBe("407333996");
    expect(company?.matchedEstablishment?.siret).toBe("40733399604030");
    expect(company?.matchedEstablishment?.isHeadOffice).toBe(true);
  });

  test("returns null when the SIRET is not in matching_etablissements", async () => {
    // Upstream `q=` is a fuzzy multi-field search, so a request for a
    // non-existent NIC under a real SIREN still resolves the parent
    // unité légale. Without the establishment-exact check, the
    // adapter would falsely report the parent company as the
    // requested establishment. Pin the contract.
    const body = await readFixture("lookup-siret.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    // SIREN 407333996 + NIC 9999 + Luhn check digit 8 =
    // 40733399699998, a Luhn-valid SIRET that does not appear in the
    // fixture's matching_etablissements list.
    const company = await lookupBySiret("40733399699998", {
      observer: "unobserved",
    });
    expect(company).toBeNull();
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

  test("parses a recorded search page", async () => {
    const body = await readFixture("search-by-name.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const results = await searchByName("Sauveterre", {
      observer: "unobserved",
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((entry) => /^\d{9}$/u.test(entry.siren))).toBe(true);
  });

  test("applies the limit option client-side", async () => {
    const body = await readFixture("search-by-name.json");
    restore = installFetchStub(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const results = await searchByName("Sauveterre", {
      observer: "unobserved",
      limit: 1,
    });
    expect(results).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
describe("lookupBySiren validation", () => {
  test("rejects format violations", async () => {
    expect(
      await rejectionOf(lookupBySiren("12345", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
    expect(
      await rejectionOf(lookupBySiren("abcdefghi", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
  });

  test("rejects bad checksum", async () => {
    // 407333996 is a valid SIREN; bumping the last digit must fail.
    expect(
      await rejectionOf(lookupBySiren("407333997", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
  });
});

describe("lookupBySiret validation", () => {
  test("rejects format violations", async () => {
    expect(
      await rejectionOf(lookupBySiret("12345", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
    expect(
      await rejectionOf(lookupBySiret("407333996", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
  });

  test("rejects bad checksum", async () => {
    expect(
      await rejectionOf(
        lookupBySiret("40733399604031", { observer: "unobserved" }),
      ),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
  });
});

describe("searchByName validation", () => {
  test("rejects empty input", async () => {
    expect(
      await rejectionOf(searchByName("", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
    expect(
      await rejectionOf(searchByName("  ", { observer: "unobserved" })),
    ).toBeInstanceOf(RechercheEntreprisesValidationError);
  });
});
