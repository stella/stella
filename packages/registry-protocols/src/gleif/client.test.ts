import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type {
  RegistryFailure,
  RegistryHttpResponse,
  RegistryTransport,
} from "../transport.js";
import appleFixtures from "./__fixtures__/apple.json" with { type: "json" };
import { lookupGleifCompany, searchGleifCompanies } from "./client.js";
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
const http = (
  body: unknown,
  status = 200,
): Result<RegistryHttpResponse, RegistryFailure> => Result.ok({ status, body });

const stubTransport = (
  response: (url: URL) => Result<RegistryHttpResponse, RegistryFailure>,
) => {
  const calls: string[] = [];
  const transport: RegistryTransport = (url) => {
    calls.push(url.href);
    return Promise.resolve(response(url));
  };
  return { calls, transport };
};

describe("GLEIF lookup", () => {
  test("normalizes a valid LEI and keeps standard detail to one request", async () => {
    const { calls, transport } = stubTransport(() => http(apple));
    const result = await lookupGleifCompany("  hwupkr0mpou8fgxbt394  ", {
      transport,
    });

    expect(result.unwrap()).toEqual({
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
    expect(calls).toEqual([`${API_BASE}/${APPLE_LEI}`]);
  });

  test("rejects a bad checksum before requesting data", async () => {
    const { calls, transport } = stubTransport(() => http(apple));
    const invalid = "HWUPKR0MPOU8FGXBT395";
    expect(isGleifLei(invalid)).toBe(true);
    expect(validateGleifLei(invalid)).toBe(false);
    expect(validateGleifLei(APPLE_LEI)).toBe(true);
    const result = await lookupGleifCompany(invalid, { transport });
    expect(result).toMatchObject({ error: { type: "validation" } });
    expect(calls).toHaveLength(0);
  });

  test("keeps a genuine missing LEI distinct from unreadable data", async () => {
    const missing = await lookupGleifCompany(
      APPLE_LEI,
      stubTransport(() => http({ errors: [] }, 404)),
    );
    expect(missing.unwrap()).toBeNull();

    for (const body of [appleSubsidiary, { data: {} }]) {
      const malformed = await lookupGleifCompany(
        APPLE_LEI,
        stubTransport(() => http(body)),
      );
      expect(malformed).toMatchObject({ error: { type: "unavailable" } });
    }
  });

  test("preserves the transport's rate limiting failure", async () => {
    const rateLimit = {
      type: "rate-limited",
      message: "GLEIF rate limit reached",
      retryAfterMs: 30_000,
    } satisfies RegistryFailure;
    const failure = await lookupGleifCompany(
      APPLE_LEI,
      stubTransport(() => Result.err(rateLimit)),
    );
    expect(failure).toMatchObject({ error: rateLimit });
  });

  test("omits a sole proprietor's address and local identifier", async () => {
    const record = structuredClone(apple);
    record.data.attributes.entity.category = "SOLE_PROPRIETOR";
    const result = await lookupGleifCompany(
      APPLE_LEI,
      stubTransport(() => http(record)),
    );
    expect(result.unwrap()).toMatchObject({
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
    const { calls, transport } = stubTransport((url) => {
      switch (url.pathname.split("/").at(-1)) {
        case APPLE_SUBSIDIARY_LEI:
          return http(child);
        case "ultimate-parent":
          return http(appleUltimateParent);
        default:
          return http(null, 502);
      }
    });
    const result = await lookupGleifCompany(APPLE_SUBSIDIARY_LEI, {
      transport,
      detail: "full",
    });

    expect(result.unwrap()?.name).toBe(
      "APPLE OPERATIONS INTERNATIONAL LIMITED",
    );
    expect(result.unwrap()?.parents).toEqual({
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
    expect(calls).toEqual([
      `${API_BASE}/${APPLE_SUBSIDIARY_LEI}`,
      `${API_BASE}/${APPLE_SUBSIDIARY_LEI}/direct-parent`,
      `${API_BASE}/${APPLE_SUBSIDIARY_LEI}/ultimate-parent`,
    ]);
  });

  test("reports the publisher's reason when a named parent is outside coverage", async () => {
    const { calls, transport } = stubTransport((url) => {
      if (url.pathname.endsWith("/direct-parent-reporting-exception")) {
        return http(appleDirectParentException);
      }
      if (url.pathname.endsWith("/ultimate-parent-reporting-exception")) {
        const ultimate = structuredClone(appleDirectParentException);
        ultimate.data.attributes.category =
          "ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT";
        return http(ultimate);
      }
      return http(apple);
    });

    const company = await lookupGleifCompany(APPLE_LEI, {
      transport,
      detail: "full",
    });
    expect(company.unwrap()?.parents).toEqual({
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
    expect(calls).toHaveLength(3);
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
    const { calls, transport } = stubTransport((url) =>
      http(
        url.pathname.endsWith("/direct-parent-reporting-exception")
          ? exception
          : company,
      ),
    );
    const result = await lookupGleifCompany(APPLE_LEI, {
      transport,
      detail: "full",
    });
    expect(result.unwrap()?.parents).toMatchObject({
      status: "not-registered",
      direct: { status: "not-registered", reason: "NO_LEI" },
      ultimate: { status: "not-covered" },
    });
    expect(calls).toHaveLength(2);
  });
});

describe("GLEIF name search", () => {
  test("uses a bounded name filter and country-level formation jurisdiction", async () => {
    const { calls, transport } = stubTransport(() =>
      http({ data: [apple.data] }),
    );
    const companies = await searchGleifCompanies("Apple Inc.", {
      transport,
      jurisdiction: "us",
      limit: 900,
    });

    expect(companies.unwrap().map(({ lei, name }) => ({ lei, name }))).toEqual([
      { lei: APPLE_LEI, name: "Apple Inc." },
    ]);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0] ?? API_BASE);
    expect(url.searchParams.get("filter[entity.legalName]")).toBe("Apple Inc.");
    expect(url.searchParams.get("filter[entity.jurisdiction]")).toBe("US*");
    expect(url.searchParams.get("page[size]")).toBe("20");
  });

  test("keeps an exact subdivision filter and treats an empty result as success", async () => {
    const { calls, transport } = stubTransport(() => http({ data: [] }));
    const results = await searchGleifCompanies("Apple Inc.", {
      transport,
      jurisdiction: "us-ca",
      limit: 1,
    });
    expect(results.unwrap()).toEqual([]);
    const url = new URL(calls[0] ?? API_BASE);
    expect(url.searchParams.get("filter[entity.jurisdiction]")).toBe("US-CA");
    expect(url.searchParams.get("page[size]")).toBe("1");
  });
});
