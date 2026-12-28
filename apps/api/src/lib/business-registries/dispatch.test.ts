import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import {
  AresAPIError,
  type AresCompany,
  AresRequestError,
} from "@stll/business-registries/ares";
import {
  BrregAPIError,
  BrregRequestError,
} from "@stll/business-registries/brreg";
import {
  CompaniesHouseAPIError,
  CompaniesHouseRequestError,
} from "@stll/business-registries/companies-house";
import {
  DenueAPIError,
  DenueRequestError,
} from "@stll/business-registries/denue";
import {
  EdgarAPIError,
  EdgarRequestError,
} from "@stll/business-registries/edgar";
import {
  EruRateLimitedError,
  EruRequestError,
  EruSourceRefusedError,
  EruTooBroadError,
  EruUnavailableError,
} from "@stll/business-registries/eru";
import { GcisAPIError, GcisRequestError } from "@stll/business-registries/gcis";
import { KrsAPIError, KrsRequestError } from "@stll/business-registries/krs";
import { OrsrAPIError, OrsrRequestError } from "@stll/business-registries/orsr";
import { PrhAPIError, PrhRequestError } from "@stll/business-registries/prh";
import {
  RechercheEntreprisesAPIError,
  RechercheEntreprisesRequestError,
} from "@stll/business-registries/recherche-entreprises";
import { RpoAPIError, RpoRequestError } from "@stll/business-registries/rpo";
import { ViesAPIError, ViesRequestError } from "@stll/business-registries/vies";
import { readFailureBrand } from "@stll/errors";
import { createTestState } from "@stll/test-state";

import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  BUSINESS_REGISTRY_DISPATCH,
  BUSINESS_REGISTRY_SLUGS,
  type BusinessRegistryHit,
  type BusinessRegistrySlug,
  ERU_WITHHELD_MATCHES_NOTE,
  executeRegistryLookup,
  getRegistryHandlerByCountry,
  isBusinessRegistryNativeToolDeployAvailable,
  NO_REGISTRY_WEB_SEARCH,
  registryConfigurationRequired,
  type RegistryHandler,
  requireCompaniesHouseApiKey,
  requireDenueApiToken,
  requireEdgarUserAgent,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { outboundRequests } from "@/api/lib/safe-outbound-fetch";
import type { WebSearchProvider } from "@/api/lib/web-search/types";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

registerSharedPublisherGate();

const TEST_ORGANIZATION_ID = toSafeId<"organization">("org_1");

const testState = createTestState({ file: import.meta.path, config: {} });

const testFetchState = createTestFetch();

const permit = grantThirdPartyOutboundPermit();

const registryHit = (
  hit: BusinessRegistryHit | HandlerError | null,
): BusinessRegistryHit | null =>
  HandlerError.is(hit) ? panic(`Registry lookup failed: ${hit.message}`) : hit;

const ARES_COMPANY_FIXTURE: AresCompany = {
  ico: "99000008",
  name: "Lhotická energetika a.s.",
  legalForm: "Akciová společnost",
  address: null,
  dateEstablished: null,
  dateDissolved: null,
  dateRegistered: null,
  czNace: [],
  registryUrl: "https://example.invalid/99000008",
  source: "res",
  status: null,
  courtFile: null,
  shareCapital: null,
  statutoryBodies: [{ organName: "Představenstvo", members: [] }],
  actingClause: null,
  rzp: { status: "complete", asOf: "2026-12-02", licences: [] },
  vrEnrichmentStatus: "complete",
};

const stubHandler = (
  override: Partial<RegistryHandler> = {},
): RegistryHandler => ({
  ...BUSINESS_REGISTRY_DISPATCH.ares,
  ...override,
});

describe("executeRegistryLookup — details channel", () => {
  test("lookup hits carry adapter-specific enrichment payload", async () => {
    const handler = stubHandler({
      isCanonicalId: () => true,
      lookup: async () => ({
        registry: "ares",
        id: "99000008",
        name: "Lhotická energetika a.s.",
        legalForm: "Akciová společnost",
        address: null,
        registryUrl: "https://example.invalid/99000008",
        details: { registry: "ares", company: ARES_COMPANY_FIXTURE },
      }),
    });

    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler,
      query: "99000008",
    });

    if (result instanceof Error) {
      throw new TypeError(`unexpected handler error: ${result.message}`);
    }
    if (result.type !== "lookup") {
      throw new Error(`expected lookup result, got ${result.type}`);
    }
    expect(result.hit?.details).toEqual({
      registry: "ares",
      company: ARES_COMPANY_FIXTURE,
    });
  });

  test("search hits do not carry a details payload", async () => {
    const handler = stubHandler({
      isCanonicalId: () => false,
      search: async () => [
        {
          registry: "ares",
          id: "99000008",
          name: "Lhotická energetika a.s.",
          legalForm: null,
          address: null,
          registryUrl: "https://example.invalid/99000008",
        },
      ],
    });

    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler,
      query: "Lhotická",
    });

    if (result instanceof Error) {
      throw new TypeError(`unexpected handler error: ${result.message}`);
    }
    if (result.type !== "search") {
      throw new Error(`expected search result, got ${result.type}`);
    }
    expect(result.hits[0]?.details).toBeUndefined();
  });

  test("maps ARES transport failures to a sanitized retryable-upstream tag", async () => {
    const cause = new AresRequestError(
      "https://ares.example.invalid/private-path",
      "sensitive transport detail",
    );
    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: stubHandler({
        lookup: async () => {
          throw cause;
        },
      }),
      query: "99000008",
    });

    expect(result).toEqual(
      expect.objectContaining({
        code: "upstream_unavailable",
        status: 502,
        message: "ARES is temporarily unavailable",
        cause,
      }),
    );
    if (!(result instanceof Error)) {
      throw new TypeError("expected a mapped HandlerError");
    }
    expect(result.message).not.toContain("sensitive transport detail");
  });
});

describe("ARES lookup detail", () => {
  test.each([
    { detail: undefined, rzpStatus: "not_requested" },
    { detail: "standard", rzpStatus: "not_requested" },
    { detail: "full", rzpStatus: "complete" },
  ] as const)(
    "reads RŽP only for full detail ($detail)",
    async ({ detail, rzpStatus }) => {
      const ico = "99000016";
      const paths: string[] = [];
      testFetchState.set(
        Object.assign(
          async (input: URL | Request | string) => {
            const path = new URL(input instanceof Request ? input.url : input)
              .pathname;
            paths.push(path);
            if (path.endsWith(`/ekonomicke-subjekty-vr/${ico}`)) {
              return Response.json({
                icoId: ico,
                zaznamy: [{ primarniZaznam: true }],
              });
            }
            return Response.json({
              icoId: ico,
              zaznamy: [
                {
                  ico,
                  obchodniJmeno: "Lomnická servisní, a. s.",
                  primarniZaznam: true,
                },
              ],
            });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      try {
        const result = await executeRegistryLookup({
          loadWebSearch: NO_REGISTRY_WEB_SEARCH,
          organizationId: TEST_ORGANIZATION_ID,
          observer: "unobserved",
          permit,
          handler: BUSINESS_REGISTRY_DISPATCH.ares,
          query: ico,
          detail,
        });
        expect(result).toMatchObject({
          type: "lookup",
          hit: { details: { company: { rzp: { status: rzpStatus } } } },
        });
        expect(
          paths.some((path) => path.endsWith(`/ekonomicke-subjekty-vr/${ico}`)),
        ).toBe(true);
        expect(
          paths.some((path) =>
            path.endsWith(`/ekonomicke-subjekty-rzp/${ico}`),
          ),
        ).toBe(detail === "full");
      } finally {
        testFetchState.restore();
      }
    },
  );
});

describe("PRH lookup detail", () => {
  test.each([
    { detail: "standard", query: "1234567-1", expected: "not_requested" },
    { detail: "full", query: "Esimerkkipuu", expected: "not_requested" },
    { detail: "full", query: "1234567-1", expected: "unavailable" },
    { detail: "full", query: "1234567-1", expected: "ok" },
  ] as const)(
    "reads notices only for an exact full lookup ($query, $detail, $expected)",
    async ({ detail, query, expected }) => {
      const paths: string[] = [];
      testFetchState.set(
        Object.assign(
          async (input: URL | Request | string) => {
            const path = new URL(input instanceof Request ? input.url : input)
              .pathname;
            paths.push(path);
            if (path === "/opendata-ytj-api/v3/companies") {
              return Response.json({
                totalResults: 1,
                companies: [
                  {
                    businessId: { value: "1234567-1" },
                    names: [{ name: "Esimerkkipuu Oyj", type: "1" }],
                  },
                ],
              });
            }
            if (expected === "ok") {
              return Response.json({
                businessId: { value: query },
                lastModified: "2026-11-10 17:07:58",
                publicNotices: [
                  {
                    registrationDate: "2026-10-22",
                    recordNumber: "2026/000001",
                  },
                ],
              });
            }
            return new Response(null, { status: 503 });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      try {
        const result = await executeRegistryLookup({
          loadWebSearch: NO_REGISTRY_WEB_SEARCH,
          organizationId: TEST_ORGANIZATION_ID,
          observer: "unobserved",
          permit,
          handler: BUSINESS_REGISTRY_DISPATCH.prh,
          query,
          detail,
        });
        expect(paths).toHaveLength(expected === "not_requested" ? 1 : 2);
        if (expected !== "not_requested") {
          expect(paths[1]).toBe("/opendata-registerednotices-api/v3/1234567-1");
          expect(result).toMatchObject({
            type: "lookup",
            hit: {
              id: query,
              details: {
                registry: "prh",
                company: { name: "Esimerkkipuu Oyj" },
                full: {
                  registrationHistory:
                    expected === "ok"
                      ? {
                          status: "ok",
                          notices: [
                            {
                              registrationDate: "2026-10-22",
                              recordNumber: "2026/000001",
                            },
                          ],
                        }
                      : { status: "unavailable", asOf: null },
                },
              },
            },
          });
        } else {
          expect(result).toMatchObject({
            type: query === "Esimerkkipuu" ? "search" : "lookup",
          });
        }
      } finally {
        testFetchState.restore();
      }
    },
  );
});

describe("French lookup detail", () => {
  const SIREN = "407333996";

  test.each([
    { detail: "standard", expected: "not_requested" },
    { detail: "full", expected: "ok" },
    { detail: "full", expected: "unavailable" },
  ] as const)(
    "reads BODACC notices only for a full lookup ($detail, $expected)",
    async ({ detail, expected }) => {
      const company: unknown = await Bun.file(
        new URL(
          "../../../../../packages/business-registries/src/recherche-entreprises/__fixtures__/lookup-siren.json",
          import.meta.url,
        ),
      ).json();
      const hosts: string[] = [];
      testFetchState.set(
        Object.assign(
          async (input: URL | Request | string) => {
            const { host } = new URL(
              input instanceof Request ? input.url : input,
            );
            hosts.push(host);
            if (host === "recherche-entreprises.api.gouv.fr") {
              return Response.json(company);
            }
            return expected === "ok"
              ? Response.json({
                  total_count: 1,
                  results: [
                    {
                      id: "B2026000001",
                      dateparution: "2026-12-01",
                      familleavis: "modification",
                      registre: [SIREN],
                    },
                  ],
                })
              : new Response(null, { status: 503 });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      try {
        const result = await executeRegistryLookup({
          loadWebSearch: NO_REGISTRY_WEB_SEARCH,
          organizationId: TEST_ORGANIZATION_ID,
          observer: "unobserved",
          permit,
          handler: BUSINESS_REGISTRY_DISPATCH["recherche-entreprises"],
          query: SIREN,
          detail,
        });
        expect(hosts).toEqual(
          expected === "not_requested"
            ? ["recherche-entreprises.api.gouv.fr"]
            : [
                "recherche-entreprises.api.gouv.fr",
                "bodacc-datadila.opendatasoft.com",
              ],
        );
        expect(result).toMatchObject({
          type: "lookup",
          hit: {
            id: SIREN,
            details: {
              registry: "recherche-entreprises",
              ...(expected !== "not_requested" && {
                full: { registrationChanges: { status: expected } },
              }),
            },
          },
        });
      } finally {
        testFetchState.restore();
      }
    },
  );
});

describe("ORSR lookup detail", () => {
  // Minimal ORSR payloads: one search row naming the file, and an extract
  // for the same IČO (reused for the full extract).
  const SEARCH = {
    data: [
      {
        id: 1,
        registrationNumber: "98004310",
        fileReference: { section: "Sro", insertNumber: 48_217, court: "B" },
      },
    ],
  };
  const EXTRACT = {
    fileReference: { section: "Sro", insertNumber: 48_217, court: "B" },
    legalPerson: {
      id: [{ identifierType: { item: "IČO" }, identifierValue: "98004310" }],
      corporateBody: {
        corporateBodyFullName: [
          { current: true, value: "Dunajská logistika, s.r.o." },
        ],
      },
    },
  };
  const BODY_BY_PATH: Record<string, unknown> = {
    "/api/legal-person": SEARCH,
    "/api/legal-person/extract": EXTRACT,
    "/api/legal-person/extract-full": EXTRACT,
    "/api/legal-person/documents": [],
    "/api/legal-person/related": { data: [] },
  };

  const lookupWith = async (
    detail: "standard" | "full" | undefined,
    refusedExtract?: Response,
    query = "98004310",
  ): Promise<{ paths: string[]; result: unknown }> => {
    const paths: string[] = [];
    const original = globalThis.fetch;
    testFetchState.set(
      Object.assign(
        async (input: URL | Request | string) => {
          const { pathname } = new URL(
            typeof input === "string" || input instanceof URL
              ? input
              : input.url,
          );
          paths.push(pathname);
          return pathname === "/api/legal-person/extract" && refusedExtract
            ? refusedExtract
            : Response.json(BODY_BY_PATH[pathname]);
        },
        { preconnect: original.preconnect },
      ),
    );
    try {
      const result = await executeRegistryLookup({
        loadWebSearch: NO_REGISTRY_WEB_SEARCH,
        organizationId: TEST_ORGANIZATION_ID,
        observer: "unobserved",
        permit,
        handler: BUSINESS_REGISTRY_DISPATCH.orsr,
        query,
        detail,
      });
      return { paths, result };
    } finally {
      testFetchState.restore();
    }
  };

  test("the default lookup reads only the search and the current extract", async () => {
    for (const detail of [undefined, "standard"] as const) {
      const { paths, result } = await lookupWith(detail);
      expect(paths).toEqual(["/api/legal-person", "/api/legal-person/extract"]);
      expect(result).toMatchObject({
        hit: { details: { registry: "orsr", detail: "standard" } },
      });
    }
  });

  test("requires an IČO before sending an ORSR request", async () => {
    const { paths, result } = await lookupWith(
      "full",
      undefined,
      "Dunajská logistika",
    );
    expect(paths).toEqual([]);
    expect(result).toMatchObject({
      code: "name_search_unsupported",
      status: 400,
    });
  });

  test.each([
    { status: 403, body: "Forbidden" },
    { status: 429, body: "Throttled" },
    { status: 200, body: "<html>Verify access</html>" },
  ])(
    "returns an upstream error on ORSR refusal ($status) before requesting additional records",
    async ({ status, body }) => {
      const { paths, result } = await lookupWith(
        "full",
        new Response(body, { status }),
      );
      expect(paths).toEqual(["/api/legal-person", "/api/legal-person/extract"]);
      expect(result).toMatchObject({
        code: "upstream_unavailable",
        status: 502,
        retryable: false,
      });
    },
  );

  test("the full lookup also reads history, documents, and related persons", async () => {
    const { paths, result } = await lookupWith("full");

    expect(paths.toSorted()).toEqual([
      "/api/legal-person",
      "/api/legal-person/documents",
      "/api/legal-person/extract",
      "/api/legal-person/extract-full",
      "/api/legal-person/related",
    ]);
    expect(result).toMatchObject({
      hit: {
        name: "Dunajská logistika, s.r.o.",
        details: {
          registry: "orsr",
          detail: "full",
          history: { status: "loaded", value: [] },
          documents: { status: "loaded", value: [] },
          related: { status: "loaded", value: [] },
        },
      },
    });
  });
});

describe("jurisdiction routing", () => {
  test("jurisdictions with implicit routing have one primary register", () => {
    const primaries = new Map<string, string[]>();
    for (const handler of Object.values(BUSINESS_REGISTRY_DISPATCH)) {
      if (handler.jurisdictionRole.type === "explicit-only") {
        continue;
      }
      primaries.set(handler.country, [
        ...(primaries.get(handler.country) ?? []),
        handler.slug,
      ]);
    }
    for (const [country, slugs] of primaries) {
      expect({ country, primaries: slugs.length }).toEqual({
        country,
        primaries: 1,
      });
    }
  });

  test("the worldwide GLEIF register requires explicit selection", () => {
    expect(getRegistryHandlerByCountry("001")).toBeUndefined();
    expect(BUSINESS_REGISTRY_DISPATCH.gleif.jurisdictionRole.type).toBe(
      "explicit-only",
    );
  });

  test("Slovakia resolves to RPO and ORSR is explicit-only", () => {
    expect(getRegistryHandlerByCountry("SK")?.slug).toBe("rpo");
    expect(BUSINESS_REGISTRY_DISPATCH.orsr).toMatchObject({
      country: "SK",
      jurisdictionRole: { type: "explicit-only" },
    });
  });

  test("ORSR requires full detail or an explicit current-extract request", () => {
    // Names unlike any surface's, so the issues can only come from `fields`.
    const select = (
      detail: "standard" | "full" | undefined,
      query: string,
      purpose?: "commercial-register-extract",
    ) =>
      validateRegistryLookupSelection({
        registry: "orsr",
        detail,
        query,
        purpose,
        fields: { query: "ico_input", detail: "record_input" },
      });
    expect(select(undefined, "98004310")).toMatchObject({
      status: 400,
      code: "validation_error",
      issues: [{ path: "record_input", reason: "conflict" }],
    });
    expect(select("standard", "98004310")).toMatchObject({
      status: 400,
      code: "validation_error",
    });
    expect(select("standard", "Dunajská")).toMatchObject({
      issues: [
        { path: "record_input", reason: "conflict" },
        { path: "ico_input", reason: "not_admitted" },
      ],
    });
    expect(select("full", "98004310")).toBeUndefined();
    expect(
      select("standard", "98004310", "commercial-register-extract"),
    ).toBeUndefined();
    expect(
      select("standard", "Dunajská logistika", "commercial-register-extract"),
    ).toMatchObject({
      status: 400,
      code: "validation_error",
      issues: [{ path: "ico_input", reason: "not_admitted" }],
    });
  });

  test("RPO treats any eight digits as an IČO, checksum or not", () => {
    const { isCanonicalId } = BUSINESS_REGISTRY_DISPATCH.rpo;
    expect(isCanonicalId("11111111")).toBe(true);
    expect(isCanonicalId("98 004 310")).toBe(true);
    expect(isCanonicalId("Dunajská logistika")).toBe(false);
  });
});

describe("VIES handler wiring", () => {
  test("is registered under the EU pseudo-jurisdiction", () => {
    const handler = getRegistryHandlerByCountry("EU");
    expect(handler).toBeDefined();
    expect(handler?.slug).toBe("vies");
  });

  test("isCanonicalId accepts well-formed EU VAT numbers", () => {
    const handler = BUSINESS_REGISTRY_DISPATCH.vies;
    expect(handler.isCanonicalId("DE143593636")).toBe(true);
    expect(handler.isCanonicalId(" ie 6388047v ")).toBe(true);
    expect(handler.isCanonicalId("IT00159560366")).toBe(true);
    expect(handler.isCanonicalId("RO12")).toBe(true);
  });

  test("isCanonicalId rejects inputs without a known VAT prefix", () => {
    const handler = BUSINESS_REGISTRY_DISPATCH.vies;
    expect(handler.isCanonicalId("143593636")).toBe(false);
    expect(handler.isCanonicalId("ZZ12345")).toBe(false);
  });

  test("isCanonicalId rejects ordinary names that start with VAT prefixes", () => {
    const handler = BUSINESS_REGISTRY_DISPATCH.vies;
    expect(handler.isCanonicalId("Deutsche Bank")).toBe(false);
  });

  test("isCanonicalId routes malformed numeric VATs to validation", () => {
    const handler = BUSINESS_REGISTRY_DISPATCH.vies;
    expect(handler.isCanonicalId("DE123")).toBe(true);
  });

  test("isCanonicalId accepts removed prefixes so lookup can give a tailored error", () => {
    // GB was removed from VIES after Brexit, but the prefix is still
    // a known VAT country — `isCanonicalId` must let it through to the
    // lookup path so `validateVat()` can raise the dedicated
    // "removed after Brexit" ViesValidationError. Returning false
    // here would instead surface the generic "name search not
    // supported" 400.
    const handler = BUSINESS_REGISTRY_DISPATCH.vies;
    expect(handler.isCanonicalId("GB123456789")).toBe(true);
  });

  test("search is null — VIES has no name-search endpoint", () => {
    expect(BUSINESS_REGISTRY_DISPATCH.vies.search).toBeNull();
  });

  test("name search is rejected with a useful error", async () => {
    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: BUSINESS_REGISTRY_DISPATCH.vies,
      query: "Acme Corp",
    });
    expect(result).toBeInstanceOf(Error);
    if (result instanceof Error) {
      expect(result.message).toContain("does not support name search");
      expect(result).toMatchObject({
        status: 400,
        code: "name_search_unsupported",
      });
      expect(readFailureBrand(result)).toEqual({
        reason: "request_invalid",
        source: "instance",
      });
    }
  });
});

describe("Companies House hit address", () => {
  // Exercises `companiesHouseCompanyToHit`'s line1 composition via
  // the dispatch lookup path. Downstream consumers (the contact-form
  // `toBillingAddress` mapper in apps/web) prefer the structured
  // address fields before falling back to `textAddress`, so c/o +
  // PO box need to appear in `line1` too — not just in `textAddress`.
  const stubCompaniesHouseFetch = (body: unknown): (() => void) => {
    const original = globalThis.fetch;
    const stub = async (): Promise<Response> =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    testFetchState.set(
      Object.assign(stub, {
        preconnect: original.preconnect,
      }),
    );
    return (): void => {
      testFetchState.restore();
    };
  };

  test("prepends care_of and po_box to line1 for agent-held addresses", async () => {
    testState.setEnv("COMPANIES_HOUSE_API_KEY", "test-key");
    const restore = stubCompaniesHouseFetch({
      company_name: "ACME SECRETARIAT LTD",
      company_number: "12345678",
      company_status: "active",
      type: "ltd",
      jurisdiction: "england-wales",
      date_of_creation: "2010-01-01",
      registered_office_address: {
        care_of: "Acme Secretaries Limited",
        po_box: "5000",
        address_line_1: "1 Imaginary Street",
        locality: "London",
        postal_code: "EC1A 1AA",
        country: "United Kingdom",
      },
    });
    try {
      const handler = BUSINESS_REGISTRY_DISPATCH["companies-house"];
      const hit = registryHit(
        await handler.lookup("12345678", {
          organizationId: TEST_ORGANIZATION_ID,
          observer: "unobserved",
          permit,
        }),
      );
      expect(hit?.address?.line1).toBe(
        "c/o Acme Secretaries Limited PO Box 5000 1 Imaginary Street",
      );
    } finally {
      restore();
    }
  });
});

describe("Companies House full lookup", () => {
  test("without a credential, each credentialed register answers configuration required before any request", async () => {
    testState.deleteEnv("COMPANIES_HOUSE_API_KEY");
    testState.deleteEnv("INEGI_DENUE_API_TOKEN");
    testState.deleteEnv("EDGAR_USER_AGENT");
    let requests = 0;
    const original = globalThis.fetch;
    testFetchState.set(
      Object.assign(
        async () => {
          requests += 1;
          return new Response(null, { status: 500 });
        },
        { preconnect: original.preconnect },
      ),
    );
    try {
      const cases = [
        ["companies-house", "99000001", "standard"],
        ["companies-house", "99000001", "full"],
        ["companies-house", "Hallowby Trading", undefined],
        ["denue", "9999999", undefined],
        ["denue", "restaurante", undefined],
        ["edgar", "9999999999", undefined],
      ] as const;
      for (const [registry, query, detail] of cases) {
        const answer = await executeRegistryLookup({
          loadWebSearch: NO_REGISTRY_WEB_SEARCH,
          observer: "unobserved",
          organizationId: TEST_ORGANIZATION_ID,
          permit,
          handler: BUSINESS_REGISTRY_DISPATCH[registry],
          query,
          detail,
        });
        expect(answer).toEqual(registryConfigurationRequired(registry));
        expect(answer).toMatchObject({
          status: 428,
          code: "registry_configuration_required",
          hint: expect.stringContaining("organization settings"),
        });
      }
      expect(requests).toBe(0);
    } finally {
      testFetchState.restore();
    }
  });

  test("keeps the profile when individual sections are empty, unavailable or outside coverage", async () => {
    testState.setEnv("COMPANIES_HOUSE_API_KEY", "instance-key");
    const companyNumber = "SL099001";
    const original = globalThis.fetch;
    const profileRequests: (string | null)[] = [];
    const profileFetch = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      profileRequests.push(new Headers(init?.headers).get("Authorization"));
      return Response.json({
        company_name: "HALLOWBY TRADING LP",
        company_number: companyNumber,
        company_status: "active",
        type: "scottish-partnership",
      });
    };
    testFetchState.set(
      Object.assign(profileFetch, { preconnect: original.preconnect }),
    );
    const sections = spyOn(outboundRequests, "bytes").mockImplementation(
      async ({ url }) => {
        const path = new URL(url).pathname;
        const cases = {
          officers: {
            status: 200,
            payload: { start_index: 0, total_results: 0 },
          },
          "persons-with-significant-control": { status: 429, payload: {} },
          "persons-with-significant-control-statements": {
            status: 404,
            payload: {},
          },
          charges: {
            status: 200,
            payload: {
              total_count: 1,
              items: [{ charge_number: 1, status: "satisfied" }],
            },
          },
        };
        const resource = Object.entries(cases).find(([name]) =>
          path.endsWith(`/${name}`),
        )?.[1];
        if (!resource) {
          throw new Error("Unexpected Companies House request");
        }
        return Result.ok({
          body: new TextEncoder().encode(JSON.stringify(resource.payload))
            .buffer,
          headers: new Headers(),
          status: resource.status,
          ok: resource.status === 200,
        });
      },
    );
    try {
      const handler = BUSINESS_REGISTRY_DISPATCH["companies-house"];
      const options = {
        observer: "unobserved",
        organizationId: TEST_ORGANIZATION_ID,
        permit,
        credential: "organization-key",
      } as const;
      const standard = registryHit(
        await handler.lookup(companyNumber, options),
      );
      expect(standard?.details).not.toHaveProperty("full");
      expect(sections).not.toHaveBeenCalled();

      const full = registryHit(
        await handler.lookup(companyNumber, {
          ...options,
          detail: "full",
        }),
      );
      expect(full?.name).toBe("HALLOWBY TRADING LP");
      expect(full?.details).toMatchObject({
        full: {
          officers: { status: "not-registered" },
          reportedControl: { status: "unavailable", reason: "rate-limited" },
          pscStatements: { status: "not-covered" },
          charges: {
            status: "ok",
            items: [{ chargeNumber: 1, status: "satisfied" }],
          },
        },
      });
      const auth = `Basic ${btoa("organization-key:")}`;
      expect(profileRequests).toEqual([auth, auth]);
      expect(sections).toHaveBeenCalledTimes(4);
      for (const [request] of sections.mock.calls) {
        expect(new Headers(request.headers).get("Authorization")).toBe(auth);
        expect(new URL(request.url).origin).toBe(
          "https://api.company-information.service.gov.uk",
        );
      }
      let gateNow = new Date("2026-12-05T08:00:00Z").getTime();
      const gate = publisherGateRedisFixture(() => gateNow);
      sections.mockClear();
      sections.mockImplementation(async ({ headers, url }) => {
        // Model the elapsed request time so each immediate admission sees
        // the previous dispatch interval complete.
        gateNow += 5000;
        const limited =
          new Headers(headers).get("Authorization") ===
          `Basic ${btoa("limited-key:")}`;
        const payload = new URL(url).pathname.endsWith("/charges")
          ? { total_count: 0 }
          : { total_results: 0 };
        return Result.ok({
          body: new TextEncoder().encode(JSON.stringify(payload)).buffer,
          headers: new Headers(),
          status: limited ? 429 : 200,
          ok: !limited,
        });
      });
      await withPublisherGateFixture(
        {
          redis: () => gate.redis,
          sleep: async (durationMs) => {
            if (durationMs !== 0) {
              throw new Error("The publisher slot is deferred");
            }
          },
        },
        async () => {
          const limitedLookup = async () =>
            registryHit(
              await handler.lookup(companyNumber, {
                ...options,
                detail: "full",
                credential: "limited-key",
              }),
            );

          expect((await limitedLookup())?.details).toMatchObject({
            full: {
              officers: { status: "unavailable", reason: "rate-limited" },
            },
          });
          expect(
            gate.commands.filter(
              (args) => args[2]?.endsWith(":cooldown") && args[3] !== undefined,
            ),
          ).toHaveLength(1);
          sections.mockClear();
          expect((await limitedLookup())?.details).toMatchObject({
            full: {
              officers: { status: "unavailable", reason: "rate-limited" },
            },
          });
          expect(sections).not.toHaveBeenCalled();

          const other = registryHit(
            await handler.lookup(companyNumber, {
              ...options,
              detail: "full",
            }),
          );
          expect(other?.details).toMatchObject({
            full: {
              officers: { status: "not-registered" },
              reportedControl: { status: "not-registered" },
              pscStatements: { status: "not-registered" },
              charges: { status: "not-registered" },
            },
          });
          expect(sections).toHaveBeenCalledTimes(4);
          expect(gate.bookings).toHaveLength(0);
        },
      );
    } finally {
      sections.mockRestore();
      testFetchState.restore();
    }
  });
});

describe("instance registry credentials", () => {
  const CREDENTIALS = [
    ["COMPANIES_HOUSE_API_KEY", requireCompaniesHouseApiKey],
    ["EDGAR_USER_AGENT", requireEdgarUserAgent],
    ["INEGI_DENUE_API_TOKEN", requireDenueApiToken],
  ] as const;

  test.each(CREDENTIALS)(
    "%s answers a request without its own credential, trimmed",
    (key, credentialFor) => {
      testState.setEnv(key, "  instance-credential  ");

      expect(credentialFor()).toBe("instance-credential");
      expect(credentialFor("  organization-credential ")).toBe(
        "organization-credential",
      );
    },
  );

  test.each(CREDENTIALS)(
    "a request with neither %s nor its own credential is refused for configuration",
    (key, credentialFor) => {
      testState.deleteEnv(key);

      expect(() => credentialFor("   ")).toThrow(
        "Configure credentials for the",
      );
    },
  );
});

describe("EDGAR deployment gating", () => {
  test("does not expose the US handler when EDGAR_USER_AGENT is missing", () => {
    testState.deleteEnv("EDGAR_USER_AGENT");

    expect(getRegistryHandlerByCountry("US")).toBeUndefined();
    expect(isBusinessRegistryNativeToolDeployAvailable("edgar")).toBe(false);
  });

  test("exposes the US handler when EDGAR_USER_AGENT is configured", () => {
    testState.setEnv("EDGAR_USER_AGENT", "Stella stella@example.com");

    expect(getRegistryHandlerByCountry("US")?.slug).toBe("edgar");
    expect(isBusinessRegistryNativeToolDeployAvailable("edgar")).toBe(true);
  });
});

describe("DENUE deployment gating", () => {
  test("normalizes lookup hits and preserves the DENUE enrichment payload", async () => {
    const originalFetch = globalThis.fetch;
    testState.setEnv("INEGI_DENUE_API_TOKEN", "test-token");
    const stub = async (): Promise<Response> =>
      new Response(
        JSON.stringify([
          {
            Id: "6281106",
            Nombre: "HOTEL MARRIOTT REFORMA",
            Razon_social: "HOTELERA REFORMA SA DE CV",
            Tipo_vialidad: "AVENIDA",
            Calle: "PASEO DE LA REFORMA",
            Num_Exterior: "276",
            CP: "06600",
            Ubicacion: "LOCALIDAD, MUNICIPIO, ESTADO",
            Latitud: "19.428611",
            Longitud: "-99.162222",
          },
        ]),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    testFetchState.set(
      Object.assign(stub, {
        preconnect: originalFetch.preconnect,
      }),
    );
    try {
      const hit = registryHit(
        await BUSINESS_REGISTRY_DISPATCH.denue.lookup("6281106", {
          organizationId: TEST_ORGANIZATION_ID,
          observer: "unobserved",
          permit,
        }),
      );
      expect(hit?.registry).toBe("denue");
      expect(hit?.legalForm).toBeNull();
      expect(hit?.address?.city).toBe("MUNICIPIO");
      expect(hit?.address?.region).toBe("ESTADO");
      expect(hit?.details).toEqual({
        registry: "denue",
        establishment: expect.objectContaining({
          id: "6281106",
          legalName: "HOTELERA REFORMA SA DE CV",
        }),
      });
    } finally {
      testFetchState.restore();
    }
  });

  test("does not expose the MX handler when INEGI_DENUE_API_TOKEN is missing", () => {
    testState.deleteEnv("INEGI_DENUE_API_TOKEN");

    expect(getRegistryHandlerByCountry("MX")).toBeUndefined();
    expect(isBusinessRegistryNativeToolDeployAvailable("denue")).toBe(false);
  });

  test("exposes the MX handler when INEGI_DENUE_API_TOKEN is configured", () => {
    testState.setEnv("INEGI_DENUE_API_TOKEN", "test-token");

    expect(getRegistryHandlerByCountry("MX")?.slug).toBe("denue");
    expect(isBusinessRegistryNativeToolDeployAvailable("denue")).toBe(true);
  });
});

describe("executeRegistryLookup — canonical-id guard", () => {
  test("maps an isCanonicalId failure to a handler error instead of throwing", async () => {
    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: stubHandler({
        isCanonicalId: () => {
          throw new Error("native binding unavailable");
        },
      }),
      query: "99000008",
    });

    if (!(result instanceof HandlerError)) {
      throw new TypeError("expected a handler error");
    }
    expect(result.status).toBe(500);
  });
});

const webProviderWith = (
  values: readonly { title: string; snippet?: string; url?: string }[],
): WebSearchProvider => ({
  name: "tavily",
  search: async () => ({
    results: values.map((value, index) => ({
      id: `fixture-${index}`,
      title: value.title,
      snippet: value.snippet ?? "",
      url: value.url ?? `https://example.invalid/result-${index}`,
      source: "fixture",
    })),
  }),
});

const krsWebHandler = (lookup: RegistryHandler["lookup"]): RegistryHandler => ({
  ...BUSINESS_REGISTRY_DISPATCH.krs,
  lookup,
});

const krsHit = (id: string, name: string) => ({
  registry: "krs" as const,
  id,
  name,
  legalForm: "spółka z ograniczoną odpowiedzialnością",
  address: null,
  registryUrl: `https://example.invalid/krs/${id}`,
});

describe("executeRegistryLookup — verified web candidates", () => {
  test("returns only an officially verified KRS record with provenance", async () => {
    let metered = 0;
    let providerLoads = 0;
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async (id) =>
        id === "0001952764" ? krsHit(id, "Żółć sp. z o.o.") : null,
      ),
      query: "Zolc spółka z ograniczoną odpowiedzialnością",
      loadWebSearch: () => {
        providerLoads += 1;
        return Result.ok({
          provider: webProviderWith([
            { title: "Noise KRS 0001999999" },
            { title: "Żółć", snippet: "Numer KRS: 0001952764" },
          ]),
          observer: () => {
            metered += 1;
          },
        });
      },
    });

    expect(result).toEqual({
      type: "search",
      registry: "krs",
      hits: [
        {
          ...krsHit("0001952764", "Żółć sp. z o.o."),
          provenance: {
            identifierSource: "web-search",
            recordSource: "official-registry",
          },
        },
      ],
    });
    expect(metered).toBe(1);
    expect(providerLoads).toBe(1);
  });

  test("reports an unrelated official candidate as a name mismatch", async () => {
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async (id) => krsHit(id, "Inna Firma S.A.")),
      query: "Szukana Firma sp. z o.o.",
      loadWebSearch: () =>
        Result.ok({
          provider: webProviderWith([{ title: "KRS 0001952764" }]),
          observer: () => undefined,
        }),
    });

    expect(result).toEqual({
      type: "name-search-not-found",
      registry: "krs",
      candidates: [
        {
          id: "0001952764",
          reason: "name-mismatch",
          officialName: "Inna Firma S.A.",
        },
      ],
    });
  });

  test.each([
    ["sp. z o.o.", "Fikcyjna Firma sp. z o.o."],
    ["Fikcyjna Firma sp. z o.o.", "S.A."],
  ])(
    "rejects an empty normalized name on either side",
    async (query, officialName) => {
      const result = await executeRegistryLookup({
        organizationId: TEST_ORGANIZATION_ID,
        observer: "unobserved",
        permit,
        handler: krsWebHandler(async (id) => krsHit(id, officialName)),
        query,
        loadWebSearch: () =>
          Result.ok({
            provider: webProviderWith([{ title: "KRS 0001952764" }]),
            observer: () => undefined,
          }),
      });

      expect(result).toMatchObject({
        type: "name-search-not-found",
        candidates: [{ id: "0001952764", reason: "name-mismatch" }],
      });
    },
  );

  test("preserves a failed configuration load as a lookup failure", async () => {
    const cause = new Error("configuration read unavailable");
    let candidateLookups = 0;
    const failure = new HandlerError({
      status: 500,
      message: "Could not load registry web-search settings",
      cause,
    });
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async () => {
        candidateLookups += 1;
        return null;
      }),
      query: "Company name",
      loadWebSearch: async () => Result.err(failure),
    });
    expect(result).toBeInstanceOf(HandlerError);
    if (!(result instanceof HandlerError)) {
      throw new TypeError("Expected a lookup failure");
    }
    expect(candidateLookups).toBe(0);
    expect(result).toBe(failure);
    expect(result.status).toBe(500);
    expect(result.cause).toBe(cause);
  });

  test("the registry failure owner retains a settings database error", async () => {
    const cause = new DatabaseError({ message: "Settings read unavailable" });
    let candidateLookups = 0;
    const result = await executeRegistryLookup({
      observer: "unobserved",
      organizationId: TEST_ORGANIZATION_ID,
      permit,
      handler: krsWebHandler(async () => {
        candidateLookups += 1;
        return null;
      }),
      query: "Company name",
      loadWebSearch: async () => Result.err(cause),
    });
    expect(result).toBeInstanceOf(HandlerError);
    if (!(result instanceof HandlerError)) {
      throw new TypeError("Expected a lookup failure");
    }
    expect(candidateLookups).toBe(0);
    expect(result.status).toBe(500);
    expect(result.cause).toBe(cause);
  });

  test("maps a rejected web search to retryable upstream unavailability", async () => {
    const cause = new Error("provider unavailable");
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async () => null),
      query: "Fikcyjna Firma",
      loadWebSearch: () =>
        Result.ok({
          provider: {
            name: "tavily",
            search: async () => {
              throw cause;
            },
          },
          observer: () => undefined,
        }),
    });

    expect(result).toBeInstanceOf(HandlerError);
    if (!(result instanceof HandlerError)) {
      throw new TypeError("expected a handler error");
    }
    expect(result).toEqual(
      expect.objectContaining({
        status: 502,
        code: "upstream_unavailable",
        cause,
      }),
    );
  });

  test("deduplicates candidates and verifies no more than the cap", async () => {
    const lookedUp: string[] = [];
    const ids = Array.from({ length: 7 }, (_, index) =>
      String(index + 1).padStart(10, "0"),
    );
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async (id) => {
        lookedUp.push(id);
        return null;
      }),
      query: "Missing Company",
      loadWebSearch: () =>
        Result.ok({
          provider: webProviderWith([
            { title: `${String(ids[0])} ${String(ids[0])} ${String(ids[1])}` },
            { title: ids.slice(2).join(" ") },
          ]),
          observer: () => undefined,
        }),
    });

    expect(lookedUp).toEqual(ids.slice(0, 5));
    expect(result).toMatchObject({
      type: "name-search-not-found",
      candidates: ids.slice(0, 5).map((id) => ({
        id,
        reason: "no-official-record",
      })),
    });
  });

  test("returns typed unavailability with the explicit no-web-search capability", async () => {
    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async () => null),
      query: "Missing Company",
    });
    expect(result).toEqual({
      type: "name-search-unavailable",
      registry: "krs",
      reason: "web-search-unavailable",
    });
  });

  test("native name search does not load web search configuration", async () => {
    let providerLoads = 0;
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: { ...BUSINESS_REGISTRY_DISPATCH.brreg, search: async () => [] },
      query: "Native company search",
      loadWebSearch: () => {
        providerLoads += 1;
        return Result.ok(null);
      },
    });
    expect(result).toEqual({ type: "search", registry: "brreg", hits: [] });
    expect(providerLoads).toBe(0);
  });

  test("keeps canonical KRS lookup independent of web search", async () => {
    let webCalls = 0;
    let providerLoads = 0;
    const result = await executeRegistryLookup({
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: krsWebHandler(async (id) => krsHit(id, "Direct Company")),
      query: "0001952764",
      loadWebSearch: () => {
        providerLoads += 1;
        return Result.ok({
          provider: webProviderWith([]),
          observer: () => {
            webCalls += 1;
          },
        });
      },
    });
    expect(result).toEqual({
      type: "lookup",
      registry: "krs",
      hit: krsHit("0001952764", "Direct Company"),
    });
    expect(webCalls).toBe(0);
    expect(providerLoads).toBe(0);
  });
});

// Every adapter reaches a remote register, so every adapter has the same two
// upstream failure modes: the register answers non-2xx (`*APIError`) or the
// request never completes (`*RequestError`). Both must carry
// `code: "upstream_unavailable"`, because consumers branch on the code rather
// than the 502: an untagged 502 reaches an MCP caller as a non-retryable
// `internal_error` and the chat boundary reads it as a defect in this
// codebase rather than as a transient outage.
//
// The table is keyed by `BusinessRegistrySlug`, so a newly added register
// fails to type-check until its upstream failures are covered here.
const UPSTREAM_FAILURES = {
  ares: {
    api: new AresAPIError({ message: "ARES 503", httpStatus: 503 }),
    request: new AresRequestError(
      "https://ares.example.invalid",
      "request failed",
    ),
  },
  brreg: {
    api: new BrregAPIError({ message: "Brreg 503", httpStatus: 503 }),
    request: new BrregRequestError(
      "https://brreg.example.invalid",
      "request failed",
    ),
  },
  "companies-house": {
    api: new CompaniesHouseAPIError({ message: "CH 503", httpStatus: 503 }),
    request: new CompaniesHouseRequestError(
      "https://companies-house.example.invalid",
      "request failed",
    ),
  },
  denue: {
    api: new DenueAPIError({ message: "DENUE 503", httpStatus: 503 }),
    request: new DenueRequestError(
      "https://denue.example.invalid",
      "request failed",
    ),
  },
  edgar: {
    api: new EdgarAPIError({ message: "EDGAR 503", httpStatus: 503 }),
    request: new EdgarRequestError(
      "https://edgar.example.invalid",
      "request failed",
    ),
  },
  gcis: {
    api: new GcisAPIError({ message: "GCIS 503", httpStatus: 503 }),
    request: new GcisRequestError(
      "https://gcis.example.invalid",
      "request failed",
    ),
  },
  gleif: {
    api: new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "GLEIF unavailable",
    }),
    request: new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "GLEIF request failed",
    }),
  },
  "us-fdic": {
    api: new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "BankFind unavailable",
    }),
    request: new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "BankFind request failed",
    }),
  },
  krs: {
    api: new KrsAPIError({ message: "KRS 503", httpStatus: 503 }),
    request: new KrsRequestError(
      "https://krs.example.invalid",
      "request failed",
    ),
  },
  orsr: {
    api: new OrsrAPIError({ message: "ORSR 503", httpStatus: 503 }),
    request: new OrsrRequestError(
      "https://orsr.example.invalid",
      "request failed",
    ),
  },
  prh: {
    api: new PrhAPIError({ message: "PRH 503", httpStatus: 503 }),
    request: new PrhRequestError(
      "https://prh.example.invalid",
      "request failed",
    ),
  },
  "recherche-entreprises": {
    api: new RechercheEntreprisesAPIError({
      message: "RNE 503",
      httpStatus: 503,
    }),
    request: new RechercheEntreprisesRequestError(
      "https://recherche-entreprises.example.invalid",
      "request failed",
    ),
  },
  eru: {
    api: new EruUnavailableError(503, "ERÚ 503", { retryable: true }),
    request: new EruRequestError(
      "https://eru.example.invalid",
      "request failed",
    ),
  },
  rpo: {
    api: new RpoAPIError({ message: "RPO 503", httpStatus: 503 }),
    request: new RpoRequestError(
      "https://rpo.example.invalid",
      "request failed",
    ),
  },
  vies: {
    api: new ViesAPIError({ message: "VIES 503", httpStatus: 503 }),
    request: new ViesRequestError(
      "https://vies.example.invalid",
      "request failed",
    ),
  },
} as const satisfies Record<
  BusinessRegistrySlug,
  { api: Error; request: Error }
>;

describe("mapError — upstream failures", () => {
  for (const slug of BUSINESS_REGISTRY_SLUGS) {
    test(`${slug} tags an unreachable register as a retryable upstream outage`, () => {
      const { mapError } = BUSINESS_REGISTRY_DISPATCH[slug];
      const { api, request } = UPSTREAM_FAILURES[slug];
      for (const failure of [api, request]) {
        const mapped = mapError(failure);
        if (!(mapped instanceof HandlerError)) {
          throw new TypeError(
            `${slug} left ${failure.name} unmapped; expected a handler error`,
          );
        }
        expect({ code: mapped.code, status: mapped.status }).toEqual({
          code: "upstream_unavailable",
          status: 502,
        });
      }
    });
  }
});

describe("executeRegistryLookup — facility filter", () => {
  test("names the field when the registry has no facility search", async () => {
    const result = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      organizationId: TEST_ORGANIZATION_ID,
      observer: "unobserved",
      permit,
      handler: BUSINESS_REGISTRY_DISPATCH.ares,
      query: "99000008",
      facility: { city: "Lhotice" },
    });
    expect(result).toMatchObject({
      status: 400,
      code: "validation_error",
      message: "'facility' is not supported by registry 'ares'",
    });
  });

  test("routes a facility filter, with or without a query, to the facility search", async () => {
    const calls: unknown[] = [];
    const handler = stubHandler({
      facilitySearch: async (query, facility) => {
        calls.push({ query, facility });
        return Result.ok({ hits: [], withheld: null });
      },
    });
    for (const query of [undefined, "  ", "99000008"]) {
      const result = await executeRegistryLookup({
        loadWebSearch: NO_REGISTRY_WEB_SEARCH,
        organizationId: TEST_ORGANIZATION_ID,
        observer: "unobserved",
        permit,
        handler,
        query,
        facility: { licence_type: "heat_generation" },
      });
      expect(result).toEqual({ type: "search", registry: "ares", hits: [] });
    }
    expect(calls).toEqual([
      { query: undefined, facility: { licence_type: "heat_generation" } },
      { query: undefined, facility: { licence_type: "heat_generation" } },
      { query: "99000008", facility: { licence_type: "heat_generation" } },
    ]);
  });

  test("an empty eru facility filter is refused before any request", async () => {
    const requests = spyOn(outboundRequests, "bytes").mockImplementation(
      async () =>
        Result.ok({
          body: new ArrayBuffer(0),
          headers: new Headers(),
          status: 500,
          ok: false,
        }),
    );
    try {
      const result = await executeRegistryLookup({
        loadWebSearch: NO_REGISTRY_WEB_SEARCH,
        organizationId: TEST_ORGANIZATION_ID,
        observer: "unobserved",
        permit,
        handler: BUSINESS_REGISTRY_DISPATCH.eru,
        facility: {},
      });
      expect(result).toMatchObject({ status: 400, code: "validation_error" });
      expect(requests).not.toHaveBeenCalled();
    } finally {
      requests.mockRestore();
    }
  });

  test("an eru register outage or refusal is an upstream failure", async () => {
    for (const [status, retryable] of [
      [503, true],
      [403, false],
    ] as const) {
      const requests = spyOn(outboundRequests, "bytes").mockImplementation(
        async () =>
          Result.ok({
            body: new ArrayBuffer(0),
            headers: new Headers(),
            status,
            ok: false,
          }),
      );
      try {
        const result = await executeRegistryLookup({
          loadWebSearch: NO_REGISTRY_WEB_SEARCH,
          organizationId: TEST_ORGANIZATION_ID,
          observer: "unobserved",
          permit,
          handler: BUSINESS_REGISTRY_DISPATCH.eru,
          facility: { city: "Lhotice" },
        });
        expect(result).toMatchObject({
          status: 502,
          code: "upstream_unavailable",
          retryable,
        });
        expect(requests).toHaveBeenCalledTimes(1);
      } finally {
        requests.mockRestore();
      }
    }
  });
});

describe("eru error mapping", () => {
  const { mapError } = BUSINESS_REGISTRY_DISPATCH.eru;

  test("too broad is a validation error that lists the matches", () => {
    const mapped = mapError(
      new EruTooBroadError({
        matched: 7,
        licences: [
          { licenceNumber: "119900029", status: "Udělená licence" },
          { licenceNumber: "119900011", status: "Zaniklá licence" },
        ],
        limit: 5,
      }),
    );
    expect(mapped).toMatchObject({
      status: 400,
      code: "validation_error",
      message:
        "ERÚ matched 7 licences, more than the 5 one call reads: 119900029 (Udělená licence), 119900011 (Zaniklá licence)",
    });
  });

  test("a refusal is not retryable", () => {
    expect(mapError(new EruSourceRefusedError(403))).toMatchObject({
      status: 502,
      code: "upstream_unavailable",
      retryable: false,
    });
  });

  test("a page the adapter cannot read is not retryable; an outage is", () => {
    expect(
      mapError(
        new EruUnavailableError(200, "list without its header row", {
          retryable: false,
        }),
      ),
    ).toMatchObject({ code: "upstream_unavailable", retryable: false });
    expect(
      mapError(
        new EruUnavailableError(503, "register unavailable", {
          retryable: true,
        }),
      ),
    ).toMatchObject({ code: "upstream_unavailable", retryable: true });
  });

  test("the register's own rate limit keeps its retry time", () => {
    expect(mapError(new EruRateLimitedError(30_000))).toMatchObject({
      code: "upstream_unavailable",
      retryable: true,
      retryAfterMs: 30_000,
    });
  });
});

describe("eru withheld matches", () => {
  test("a search answer counts the matches it does not return, with the reason", async () => {
    const handler = stubHandler({
      facilitySearch: async () =>
        Result.ok({
          hits: [],
          withheld: { matches: 2, note: ERU_WITHHELD_MATCHES_NOTE },
        }),
    });
    expect(
      await executeRegistryLookup({
        loadWebSearch: NO_REGISTRY_WEB_SEARCH,
        organizationId: TEST_ORGANIZATION_ID,
        observer: "unobserved",
        permit,
        handler,
        facility: { city: "Lhotice" },
      }),
    ).toEqual({
      type: "search",
      registry: "ares",
      hits: [],
      withheldMatches: 2,
      withheldNote: ERU_WITHHELD_MATCHES_NOTE,
    });
  });
});
