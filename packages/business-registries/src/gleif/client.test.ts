import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { RegistryRateLimitedError } from "../shared/errors.js";
import appleFixtures from "./__fixtures__/apple.json" with { type: "json" };
import { lookupGleifCompany, searchGleifCompanies } from "./client.js";
import { GleifUnavailableError, GleifValidationError } from "./errors.js";
import { isGleifLei, validateGleifLei } from "./validation.js";

const {
  apple,
  appleSubsidiary,
  appleUltimateParent,
  appleDirectParentException,
} = appleFixtures;
const APPLE_LEI = apple.data.id;
const APPLE_SUBSIDIARY_LEI = appleSubsidiary.data.id;
const API_BASE = "https://api.gleif.org/api/v1/lei-records";
const OPTIONS = { observer: "unobserved" } as const;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const stubFetch = (response: (url: URL) => Response) => {
  const calls: { url: string; redirect: RequestRedirect | undefined }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      calls.push({ url: url.href, redirect: init?.redirect });
      return response(url);
    },
    { preconnect: originalFetch.preconnect },
  );
  return calls;
};

describe("GLEIF lookup", () => {
  test("normalizes a valid LEI and keeps standard detail to one request", async () => {
    const calls = stubFetch(() => Response.json(apple));
    let budgetChecks = 0;
    const result = await lookupGleifCompany("  hwupkr0mpou8fgxbt394  ", {
      ...OPTIONS,
      beforeRequest: () => {
        budgetChecks += 1;
        return Promise.resolve();
      },
    });

    expect(result).toEqual({
      lei: APPLE_LEI,
      name: "Apple Inc.",
      legalForm: null,
      legalFormCode: "H1UM",
      address: {
        line1: "C/O C T Corporation System",
        line2: "330 N. Brand Blvd, Suite 700",
        postalCode: "91203",
        city: "Glendale",
        region: "US-CA",
        country: "US",
        textAddress:
          "C/O C T Corporation System, 330 N. Brand Blvd, Suite 700, 91203, Glendale, US-CA, US",
      },
      registryUrl: `https://lei-search.gleif.org/record/${APPLE_LEI}`,
      jurisdiction: "US-CA",
      entityStatus: "ACTIVE",
      registrationStatus: "ISSUED",
      registrationAuthorityId: "RA000598",
      registrationAuthorityEntityId: "806592",
    });
    expect(calls).toEqual([
      { url: `${API_BASE}/${APPLE_LEI}`, redirect: "error" },
    ]);
    expect(budgetChecks).toBe(1);
  });

  test("rejects a bad checksum before requesting data", async () => {
    const calls = stubFetch(() => Response.json(apple));
    const invalid = "HWUPKR0MPOU8FGXBT395";
    expect(isGleifLei(invalid)).toBe(true);
    expect(validateGleifLei(invalid)).toBe(false);
    expect(validateGleifLei(APPLE_LEI)).toBe(true);
    expect(
      await rejectionOf(lookupGleifCompany(invalid, OPTIONS)),
    ).toBeInstanceOf(GleifValidationError);
    expect(calls).toHaveLength(0);
  });

  test("keeps a genuine missing LEI distinct from unreadable data", async () => {
    stubFetch(() => Response.json({ errors: [] }, { status: 404 }));
    expect(await lookupGleifCompany(APPLE_LEI, OPTIONS)).toBeNull();

    stubFetch(() => Response.json(appleSubsidiary));
    expect(
      await rejectionOf(lookupGleifCompany(APPLE_LEI, OPTIONS)),
    ).toBeInstanceOf(GleifUnavailableError);

    stubFetch(() => Response.json({ data: {} }));
    expect(
      await rejectionOf(lookupGleifCompany(APPLE_LEI, OPTIONS)),
    ).toBeInstanceOf(GleifUnavailableError);
  });

  test("reports rate limiting as retryable with the publisher delay", async () => {
    stubFetch(
      () =>
        new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
    );
    const failure = await rejectionOf(lookupGleifCompany(APPLE_LEI, OPTIONS));
    expect(failure).toBeInstanceOf(RegistryRateLimitedError);
    expect(failure).toMatchObject({ retryAfterMs: 30_000 });
  });

  test("omits a sole proprietor's address and local identifier", async () => {
    const record = structuredClone(apple);
    record.data.attributes.entity.category = "SOLE_PROPRIETOR";
    stubFetch(() => Response.json(record));
    const result = await lookupGleifCompany(APPLE_LEI, OPTIONS);
    expect(result).toMatchObject({
      address: null,
      registrationAuthorityEntityId: null,
    });
  });
});

describe("GLEIF accounting consolidation parents", () => {
  test("returns available parent evidence with a distinct unavailable branch", async () => {
    const child = structuredClone(appleSubsidiary);
    child.data.relationships["ultimate-parent"].links["lei-record"] =
      "https://outside.invalid/ultimate-parent";
    const requests = stubFetch((url) => {
      switch (url.pathname.split("/").at(-1)) {
        case APPLE_SUBSIDIARY_LEI:
          return Response.json(child);
        case "ultimate-parent":
          return Response.json(appleUltimateParent);
        default:
          return new Response(null, { status: 502 });
      }
    });
    let budgetChecks = 0;
    const result = await lookupGleifCompany(APPLE_SUBSIDIARY_LEI, {
      ...OPTIONS,
      detail: "full",
      beforeRequest: () => {
        budgetChecks += 1;
        return Promise.resolve();
      },
    });

    expect(result?.name).toBe("APPLE OPERATIONS INTERNATIONAL LIMITED");
    expect(result?.parents).toEqual({
      status: "unavailable",
      direct: {
        status: "unavailable",
        sourceUrl: `${API_BASE}/${APPLE_SUBSIDIARY_LEI}/direct-parent`,
      },
      ultimate: {
        status: "ok",
        lei: APPLE_LEI,
        name: "Apple Inc.",
        sourceUrl: `${API_BASE}/${APPLE_SUBSIDIARY_LEI}/ultimate-parent`,
      },
    });
    expect(requests.map(({ url }) => url)).toEqual([
      `${API_BASE}/${APPLE_SUBSIDIARY_LEI}`,
      `${API_BASE}/${APPLE_SUBSIDIARY_LEI}/direct-parent`,
      `${API_BASE}/${APPLE_SUBSIDIARY_LEI}/ultimate-parent`,
    ]);
    expect(budgetChecks).toBe(3);
  });

  test("reports the publisher's reason when a named parent is outside coverage", async () => {
    const requests = stubFetch((url) => {
      if (url.pathname.endsWith("/direct-parent-reporting-exception")) {
        return Response.json(appleDirectParentException);
      }
      if (url.pathname.endsWith("/ultimate-parent-reporting-exception")) {
        const ultimate = structuredClone(appleDirectParentException);
        ultimate.data.attributes.category =
          "ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT";
        return Response.json(ultimate);
      }
      return Response.json(apple);
    });

    const company = await lookupGleifCompany(APPLE_LEI, {
      ...OPTIONS,
      detail: "full",
    });
    expect(company?.parents).toEqual({
      status: "not-covered",
      direct: {
        status: "not-covered",
        reason: "NATURAL_PERSONS",
        sourceUrl: `${API_BASE}/${APPLE_LEI}/direct-parent-reporting-exception`,
      },
      ultimate: {
        status: "not-covered",
        reason: "NATURAL_PERSONS",
        sourceUrl: `${API_BASE}/${APPLE_LEI}/ultimate-parent-reporting-exception`,
      },
    });
    expect(requests).toHaveLength(3);
  });

  test("distinguishes a reported unregistered parent from absent coverage", async () => {
    const company = {
      data: {
        ...apple.data,
        relationships: {
          "direct-parent": apple.data.relationships["direct-parent"],
        },
      },
    };
    const exception = structuredClone(appleDirectParentException);
    exception.data.attributes.reason = "NO_LEI";
    const calls = stubFetch((url) =>
      Response.json(
        url.pathname.endsWith("/direct-parent-reporting-exception")
          ? exception
          : company,
      ),
    );
    const result = await lookupGleifCompany(APPLE_LEI, {
      ...OPTIONS,
      detail: "full",
    });
    expect(result?.parents).toMatchObject({
      status: "not-registered",
      direct: { status: "not-registered", reason: "NO_LEI" },
      ultimate: { status: "not-covered" },
    });
    expect(calls).toHaveLength(2);
  });
});

describe("GLEIF name search", () => {
  test("uses a bounded name filter and country-level formation jurisdiction", async () => {
    const calls = stubFetch(() => Response.json({ data: [apple.data] }));
    const companies = await searchGleifCompanies("Apple Inc.", {
      ...OPTIONS,
      jurisdiction: "us",
      limit: 900,
    });

    expect(companies.map(({ lei, name }) => ({ lei, name }))).toEqual([
      { lei: APPLE_LEI, name: "Apple Inc." },
    ]);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? API_BASE);
    expect(url.searchParams.get("filter[entity.legalName]")).toBe("Apple Inc.");
    expect(url.searchParams.get("filter[entity.jurisdiction]")).toBe("US*");
    expect(url.searchParams.get("page[size]")).toBe("20");
  });

  test("keeps an exact subdivision filter and treats an empty result as success", async () => {
    const calls = stubFetch(() => Response.json({ data: [] }));
    const results = await searchGleifCompanies("Apple Inc.", {
      ...OPTIONS,
      jurisdiction: "us-ca",
      limit: 1,
    });
    expect(results).toEqual([]);
    const url = new URL(calls[0]?.url ?? API_BASE);
    expect(url.searchParams.get("filter[entity.jurisdiction]")).toBe("US-CA");
    expect(url.searchParams.get("page[size]")).toBe("1");
  });
});
