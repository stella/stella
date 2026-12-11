import { panic, Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";

import { CONTACT_DATE_TIME_ZONE } from "@stll/api-contract/contact-date";
import type { CountryCode } from "@stll/country-codes";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import type {
  BusinessRegistryHit,
  executeRegistryLookup,
} from "@/api/lib/business-registries/dispatch";
import {
  personDateOfBirth,
  runEntityCheckShared,
} from "@/api/lib/business-registries/entity-checks";
import { IsirLookupBudgetError } from "@/api/lib/business-registries/isir-lookup-budget";
import { runSanctionsCheck } from "@/api/lib/business-registries/sanctions-check";
import type { SanctionsCheckDependencies } from "@/api/lib/business-registries/sanctions-check";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  SanctionsPossibleMatch,
  SanctionsScreening,
  screenSanctionsSubject,
} from "@/api/lib/lists/sanctions/screening-service";
import { SanctionsSubjectError } from "@/api/lib/lists/sanctions/screening-service";
import { sanctionsSourceIds } from "@/api/lib/lists/sanctions/source-config";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: {} });

// The register, the lists and the firm's settings are all replaced: these
// tests pin how a subject becomes a name to screen, and what happens when it
// cannot.

const permit = grantThirdPartyOutboundPermit();

const noDatabase: ScopedDb = async () =>
  panic("This test must not reach the database");

const CLEAR_SCREENING: SanctionsScreening = {
  status: "clear",
  checkedAt: "2026-09-29T08:00:00.000Z",
  cutoff: 0.8,
  lists: [],
};

const aresHit = (id: string, name: string): BusinessRegistryHit => ({
  registry: "ares",
  id,
  name,
  legalForm: null,
  address: null,
  registryUrl: `https://ares.gov.cz/ekonomicke-subjekty?ico=${id}`,
});

const dependencies = ({
  executeLookup,
  screen = mock<typeof screenSanctionsSubject>(async () =>
    Result.ok(CLEAR_SCREENING),
  ),
  jurisdictions = ["CZ"],
}: {
  executeLookup?: typeof executeRegistryLookup;
  screen?: typeof screenSanctionsSubject;
  jurisdictions?: CountryCode[];
}): SanctionsCheckDependencies => ({
  observer: "unobserved",
  permit,
  scopedDb: noDatabase,
  organizationId: toSafeId<"organization">("org_1"),
  executeLookup:
    executeLookup ?? (async () => panic("This test must not read a register")),
  screen,
  loadPracticeJurisdictions: async () => jurisdictions,
});

describe("sanctions check", () => {
  test("states each match's publisher link as source_url", async () => {
    const match = {
      sourceEntryId: "EU.1.2",
      editionId: "edition-1",
      score: 0.9,
      sourceUrl: "https://lists.example/eu/1",
      name: "Radim Kolářík",
      referenceNumber: null,
      entityType: "person",
      programme: null,
      listedOn: null,
      evidence: {
        nameScore: 0.9,
        matchedName: "Radim Kolářík",
        birthDate: "not-compared",
        nationality: "not-compared",
        entityType: "match",
        identifier: "not-compared",
        conflicts: [],
      },
    } satisfies SanctionsPossibleMatch;
    const screening: SanctionsScreening = {
      ...CLEAR_SCREENING,
      status: "possible-match",
      lists: [
        {
          source: sanctionsSourceIds().at(0) ?? panic("A list is configured"),
          issuer: "EU",
          classification: "binding",
          pendingUpdate: null,
          editionId: "edition-1",
          publishedAt: "2026-09-01T00:00:00.000Z",
          verifiedAt: "2026-09-29T07:00:00.000Z",
          status: "possible-match",
          reason: null,
          totalMatches: 1,
          truncated: false,
          possibleMatches: [match],
        },
      ],
    };
    const result = await runSanctionsCheck({
      subject: {
        type: "person",
        firstName: "Example",
        lastName: "Person",
        dateOfBirth: null,
        nationalityCodes: [],
      },
      dependencies: dependencies({
        screen: mock<typeof screenSanctionsSubject>(async () =>
          Result.ok(screening),
        ),
      }),
    });
    const { sourceUrl, ...rest } = match;
    expect(result.unwrap().lists.at(0)?.possibleMatches).toEqual([
      { ...rest, source_url: sourceUrl },
    ]);
  });

  test("discloses Hungarian national list coverage for a Hungarian practice", async () => {
    const result = await runSanctionsCheck({
      subject: {
        type: "organization",
        name: "Dunamenti Gépipar Zrt.",
        companyId: null,
      },
      dependencies: dependencies({ jurisdictions: ["HU"] }),
    });

    expect(result.unwrap()).toMatchObject({
      status: "clear",
      coverageNote: expect.stringContaining(
        "Hungary’s national terrorism sanctions list",
      ),
    });
  });

  test("preserves both coverage notes for a Hungarian subject screened by a Polish practice", async () => {
    const result = await runSanctionsCheck({
      subject: {
        type: "person",
        firstName: "Márton",
        lastName: "Farkas",
        dateOfBirth: null,
        nationalityCodes: ["HU"],
      },
      dependencies: dependencies({ jurisdictions: ["PL"] }),
    });

    const { coverageNote } = result.unwrap();
    expect(coverageNote).toContain("MSWiA and GIIF");
    expect(coverageNote).toContain(
      "Hungary’s national terrorism sanctions list",
    );
  });

  test("screens a company ID under the name its register gives", async () => {
    const executeLookup = mock<typeof executeRegistryLookup>(
      async ({ handler }) => ({
        type: "lookup",
        registry: handler.slug,
        hit: aresHit("99300516", "Doubravská správa pohledávek, a.s."),
      }),
    );
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    const observer = { onRequest: () => undefined, onError: () => undefined };
    const result = await runSanctionsCheck({
      subject: { type: "company-id", value: " 99300516 ", country: "CZ" },
      dependencies: { ...dependencies({ executeLookup, screen }), observer },
    });

    expect(executeLookup.mock.calls.at(0)?.at(0)).toMatchObject({
      handler: { slug: "ares" },
      query: "99300516",
    });
    expect(executeLookup.mock.calls.at(0)?.at(0)?.observer).toBe(observer);
    expect(screen.mock.calls.at(0)?.at(0)).toMatchObject({
      subject: {
        type: "organization",
        name: "Doubravská správa pohledávek, a.s.",
        identifiers: ["99300516"],
      },
      practiceJurisdictions: ["CZ"],
    });
    expect(result.unwrap()).not.toHaveProperty("coverageNote");
    expect(result.unwrap()).toMatchObject({
      kind: "sanctions",
      status: "clear",
      subject: {
        type: "organization",
        name: "Doubravská správa pohledávek, a.s.",
        resolvedFrom: {
          type: "company-id",
          value: "99300516",
          country: "CZ",
          registry: "ares",
        },
      },
    });
  });

  test("screens the registered legal name and canonical identifier for a GB CRN", async () => {
    testState.setEnv("COMPANIES_HOUSE_API_KEY", "configured-key");
    const { scopedDb } = createScopedDbMock({
      query: { businessRegistryCredentials: { findMany: async () => [] } },
    });
    const executeLookup = mock<typeof executeRegistryLookup>(
      async ({ handler }) => ({
        type: "lookup",
        registry: handler.slug,
        hit: {
          registry: "companies-house",
          id: "SL099001",
          name: "HALLOWBY TRADING LP",
          legalForm: "scottish-partnership",
          address: null,
          registryUrl:
            "https://find-and-update.company-information.service.gov.uk/company/SL099001",
        },
      }),
    );
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    const result = await runSanctionsCheck({
      subject: { type: "company-id", value: "SL99001", country: "GB" },
      dependencies: { ...dependencies({ executeLookup, screen }), scopedDb },
    });
    expect(executeLookup.mock.calls.at(0)?.at(0)).toMatchObject({
      handler: { slug: "companies-house" },
      query: "SL99001",
    });
    expect(screen.mock.calls.at(0)?.at(0)).toMatchObject({
      nameSource: "register",
      subject: {
        type: "organization",
        name: "HALLOWBY TRADING LP",
        identifiers: ["SL099001"],
      },
    });
    expect(result.unwrap().subject).toMatchObject({
      resolvedFrom: {
        country: "GB",
        registry: "companies-house",
        value: "SL99001",
      },
    });
  });

  test("reports an unconfigured GB registry without screening any lists", async () => {
    testState.deleteEnv("COMPANIES_HOUSE_API_KEY");
    const { scopedDb } = createScopedDbMock({
      query: { businessRegistryCredentials: { findMany: async () => [] } },
    });
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    const result = (
      await runSanctionsCheck({
        subject: { type: "company-id", value: "SL099001", country: "GB" },
        dependencies: { ...dependencies({ screen }), scopedDb },
      })
    ).unwrap();
    expect(screen).not.toHaveBeenCalled();
    expect(result.status).toBe("unavailable");
    expect(
      result.lists.map((list) => [
        list.status,
        "reason" in list && list.reason,
      ]),
    ).toEqual(
      sanctionsSourceIds().map(() => [
        "unavailable",
        "registry-not-configured",
      ]),
    );
  });

  test("register names bypass free-text limits and uncorrectable names return unavailable", async () => {
    const name = Array.from({ length: 30 }, (_, index) => `Word${index}`).join(
      " ",
    );
    const executeLookup = mock<typeof executeRegistryLookup>(
      async ({ handler }) => ({
        type: "lookup",
        registry: handler.slug,
        hit: aresHit("99300516", name),
      }),
    );
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.err(
        new SanctionsSubjectError({
          code: "empty-query",
          message: "the register name could not be screened",
        }),
      ),
    );
    const result = await runSanctionsCheck({
      subject: { type: "company-id", value: "99300516", country: "CZ" },
      dependencies: dependencies({ executeLookup, screen }),
    });
    expect(screen.mock.calls.at(0)?.at(0)).toMatchObject({
      nameSource: "register",
      subject: { name },
    });
    expect(result.isOk()).toBe(true);
    expect(result.unwrap().status).toBe("unavailable");
    expect(
      result.unwrap().lists.every((list) => list.status === "unavailable"),
    ).toBe(true);
  });

  test("reads a Slovak company ID from its own register", async () => {
    const executeLookup = mock<typeof executeRegistryLookup>(
      async ({ handler }) => ({
        type: "lookup",
        registry: handler.slug,
        hit: {
          ...aresHit("98901923", "Záhorská montáž, s.r.o."),
          registry: "rpo",
        },
      }),
    );
    await runSanctionsCheck({
      subject: { type: "company-id", value: "98901923", country: "SK" },
      dependencies: dependencies({ executeLookup }),
    });
    expect(executeLookup.mock.calls.at(0)?.at(0)).toMatchObject({
      handler: { slug: "rpo" },
    });
  });

  test("screens a Polish KRS number under the name and canonical identifier returned by KRS", async () => {
    const executeLookup = mock<typeof executeRegistryLookup>(
      async ({ handler }) => ({
        type: "lookup",
        registry: handler.slug,
        hit: {
          ...aresHit("0001946305", "BIELAWSKA PETROCHEMIA SPÓŁKA AKCYJNA"),
          registry: "krs",
        },
      }),
    );
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    const result = await runSanctionsCheck({
      subject: { type: "company-id", value: "00019 46305", country: "PL" },
      dependencies: dependencies({ executeLookup, screen }),
    });
    expect(executeLookup.mock.calls.at(0)?.at(0)).toMatchObject({
      handler: { slug: "krs" },
    });
    expect(screen.mock.calls.at(0)?.at(0)?.subject).toEqual({
      type: "organization",
      name: "BIELAWSKA PETROCHEMIA SPÓŁKA AKCYJNA",
      identifiers: ["0001946305"],
    });
    expect(result.unwrap().coverageNote).toContain("MSWiA and GIIF");
    expect(result.unwrap().subject).toMatchObject({
      resolvedFrom: {
        type: "company-id",
        value: "0001946305",
        country: "PL",
        registry: "krs",
      },
    });
  });

  test("names the Polish coverage gap on an unresolved KRS number", async () => {
    const executeLookup = mock<typeof executeRegistryLookup>(
      async ({ handler }) => ({
        type: "lookup",
        registry: handler.slug,
        hit: null,
      }),
    );
    const result = await runSanctionsCheck({
      subject: { type: "company-id", value: "0001946305", country: "PL" },
      dependencies: dependencies({ executeLookup }),
    });
    expect(result.unwrap()).toMatchObject({
      status: "unavailable",
      coverageNote: expect.stringContaining("MSWiA and GIIF"),
    });
  });

  test.each([
    {
      name: "the register holds no such company",
      answer: async () => ({
        type: "lookup" as const,
        registry: "ares" as const,
        hit: null,
      }),
      reason: "company-not-found",
    },
    {
      name: "the register fails",
      answer: async () =>
        new HandlerError({
          status: 502,
          code: "internal_error",
          message: "Registry 'ares' lookup failed",
        }),
      reason: "registry-unavailable",
    },
  ])(
    "reports every list unavailable, never clear, when $name",
    async ({ answer, reason }) => {
      const screen = mock<typeof screenSanctionsSubject>(async () =>
        Result.ok(CLEAR_SCREENING),
      );
      const result = await runSanctionsCheck({
        subject: { type: "company-id", value: "99300516", country: "CZ" },
        dependencies: dependencies({ executeLookup: answer, screen }),
      });
      const check = result.unwrap();
      expect(screen).not.toHaveBeenCalled();
      expect(check.status).toBe("unavailable");
      expect(check.subject).toEqual({
        type: "company-id",
        value: "99300516",
        country: "CZ",
      });
      expect(check.lists.map((list) => list.source).toSorted()).toEqual(
        sanctionsSourceIds().toSorted(),
      );
      for (const list of check.lists) {
        expect(list).toMatchObject({
          status: "unavailable",
          reason,
          editionId: null,
          possibleMatches: [],
        });
      }
      // The labels still come from the firm's jurisdictions.
      expect(
        check.lists.find((list) => list.source === "eu")?.classification,
      ).toBe("binding");
    },
  );

  test("asks for a valid company ID when the register refuses the one given", async () => {
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    const result = await runSanctionsCheck({
      // Eight digits, but the checksum fails at the register.
      subject: { type: "company-id", value: "26863155", country: "CZ" },
      dependencies: dependencies({
        executeLookup: async () =>
          new HandlerError({ status: 400, message: "Invalid IČO checksum" }),
        screen,
      }),
    });
    expect(screen).not.toHaveBeenCalled();
    expect(result.isErr() && result.error).toMatchObject({
      status: 400,
      code: "validation_error",
      message: "Company ID must be a valid Czech IČO (8 digits)",
      hint: expect.stringContaining("organization"),
    });
  });

  test.each([
    { name: "not configured", status: 428 as const },
    { name: "rate limited", status: 429 as const },
    { name: "down", status: 503 as const },
    { name: "failing upstream", status: 502 as const },
  ])(
    "reports the lists unavailable when the register is $name",
    async ({ status }) => {
      const result = await runSanctionsCheck({
        subject: { type: "company-id", value: "99300516", country: "CZ" },
        dependencies: dependencies({
          executeLookup: async () =>
            new HandlerError({
              status,
              code: "internal_error",
              message: "Register did not answer",
            }),
        }),
      });
      const check = result.unwrap();
      expect(check.status).toBe("unavailable");
      for (const list of check.lists) {
        expect(list.reason).toBe("registry-unavailable");
      }
    },
  );

  test("reports the lists unavailable when the ID check itself fails", async () => {
    const isCanonicalId = spyOn(
      BUSINESS_REGISTRY_DISPATCH.ares,
      "isCanonicalId",
    ).mockImplementation(() => {
      throw new Error("checksum binding failed");
    });
    try {
      const result = await runSanctionsCheck({
        subject: { type: "company-id", value: "99300516", country: "CZ" },
        dependencies: dependencies({}),
      });
      const check = result.unwrap();
      expect(check.status).toBe("unavailable");
      for (const list of check.lists) {
        expect(list.reason).toBe("registry-unavailable");
      }
    } finally {
      isCanonicalId.mockRestore();
    }
  });

  test("asks for a valid company ID before reading any register", async () => {
    const result = await runSanctionsCheck({
      subject: { type: "company-id", value: "12AB", country: "CZ" },
      dependencies: dependencies({}),
    });
    expect(result.isErr() && result.error).toMatchObject({
      status: 400,
      code: "validation_error",
      message: "Company ID must be a valid Czech IČO (8 digits)",
    });
  });

  test("screens a person with the date and nationalities known", async () => {
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    const result = await runSanctionsCheck({
      subject: {
        type: "person",
        firstName: " Ivan ",
        lastName: "Sidorov",
        dateOfBirth: { precision: "month", year: 1960, month: 5 },
        nationalityCodes: ["RU", "RU", "BY"],
      },
      dependencies: dependencies({ screen }),
    });
    expect(screen.mock.calls.at(0)?.at(0)?.subject).toEqual({
      type: "person",
      name: "Ivan Sidorov",
      birthDate: { year: 1960, month: 5 },
      nationalityCodes: ["RU", "BY"],
    });
    expect(result.unwrap().subject).toEqual({
      type: "person",
      name: "Ivan Sidorov",
      dateOfBirth: { precision: "month", year: 1960, month: 5 },
      nationalityCodes: ["RU", "BY"],
    });
  });

  test("screens an organization by name with its company ID as an identifier", async () => {
    const screen = mock<typeof screenSanctionsSubject>(async () =>
      Result.ok(CLEAR_SCREENING),
    );
    await runSanctionsCheck({
      subject: {
        type: "organization",
        name: "Brejcha Trading",
        companyId: "123 45 678",
      },
      dependencies: dependencies({ screen }),
    });
    expect(screen.mock.calls.at(0)?.at(0)?.subject).toEqual({
      type: "organization",
      name: "Brejcha Trading",
      identifiers: ["123 45 678"],
    });
  });
});

describe("counterparty check subject routing", () => {
  const sanctions = { ...dependencies({}), runSanctionsCheck };
  const neverRunCheck = async () => panic("The register must not be asked");

  test("refuses a tax ID for the sanctions check and names the subjects it takes", async () => {
    const result = await runEntityCheckShared({
      observer: "unobserved",
      permit,
      check: "sanctions",
      subject: { type: "tax-id", value: "CZ99487535" },
      runCheck: neverRunCheck,
      sanctions,
    });
    expect(result.isErr() && result.error).toMatchObject({
      status: 400,
      code: "validation_error",
      hint: expect.stringContaining("company-id"),
    });
  });

  test.each([
    {
      name: "a person without a full birth date",
      subject: {
        type: "person" as const,
        firstName: "Jan",
        lastName: "Novák",
        dateOfBirth: { precision: "year" as const, year: 1980 },
        nationalityCodes: [],
      },
      message: "The cz-insolvency check needs the person's full birth date",
    },
    {
      name: "a Slovak company ID",
      subject: {
        type: "company-id" as const,
        value: "98901923",
        country: "SK" as const,
      },
      message: "The cz-insolvency check covers Czech companies only",
    },
    {
      name: "an organization named without its ID",
      subject: {
        type: "organization" as const,
        name: "Brejcha Trading",
        companyId: null,
      },
      message: "The cz-insolvency check does not take an organization by name",
    },
    {
      // Its registration number carries no country, so it is never read as
      // a Czech company ID.
      name: "an organization named with a registration number",
      subject: {
        type: "organization" as const,
        name: "Záhorská montáž, s.r.o.",
        companyId: "98901923",
      },
      message: "The cz-insolvency check does not take an organization by name",
    },
  ])(
    "asks the caller to correct $name for a register check",
    async ({ subject, message }) => {
      const result = await runEntityCheckShared({
        observer: "unobserved",
        permit,
        check: "cz-insolvency",
        subject,
        runCheck: neverRunCheck,
        sanctions,
      });
      expect(result.isErr() && result.error).toMatchObject({
        status: 400,
        code: "validation_error",
        message,
      });
    },
  );

  test("an insolvency lookup the register's budget cannot pay for is refused before it asks", async () => {
    const result = await runEntityCheckShared({
      observer: "unobserved",
      permit,
      check: "cz-insolvency",
      subject: { type: "company-id", value: "99000008", country: "CZ" },
      runCheck: neverRunCheck,
      reserveLookup: async () =>
        await Promise.resolve(
          Result.err(
            new IsirLookupBudgetError({
              message: "The insolvency register's lookups for today are spent",
              reason: "spent",
            }),
          ),
        ),
      sanctions,
    });
    expect(result.isErr() && result.error).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      retryable: true,
    });
  });

  test("does not ask for a birth date the VAT check would not use", async () => {
    const result = await runEntityCheckShared({
      observer: "unobserved",
      permit,
      check: "cz-vat-reliability",
      subject: {
        type: "person",
        firstName: "Jan",
        lastName: "Novák",
        dateOfBirth: null,
        nationalityCodes: [],
      },
      runCheck: neverRunCheck,
      sanctions,
    });
    const error = result.isErr() ? result.error : null;
    expect(error).toMatchObject({
      status: 400,
      message: "The cz-vat-reliability check does not screen persons",
    });
    expect(error?.hint).not.toContain("birth date");
  });
});

describe("person birth date", () => {
  test.each([
    { name: "a full date", birthDate: "1990-02-31", dateOfBirth: undefined },
    {
      name: "a day-precision date of birth",
      birthDate: undefined,
      dateOfBirth: {
        precision: "day" as const,
        year: 1990,
        month: 2,
        day: 31,
      },
    },
  ])(
    "refuses $name that is not in the calendar",
    ({ birthDate, dateOfBirth }) => {
      const result = personDateOfBirth({ birthDate, dateOfBirth });
      expect(result.isErr() && result.error).toMatchObject({
        status: 400,
        code: "validation_error",
        message: "The birth date must be from 1900 through today",
      });
    },
  );

  test("reads a leap day", () => {
    expect(
      personDateOfBirth({
        birthDate: undefined,
        dateOfBirth: { precision: "day", year: 1988, month: 2, day: 29 },
      }).unwrap(),
    ).toEqual({ precision: "day", year: 1988, month: 2, day: 29 });
  });

  test.each([
    { precision: "year" as const, year: 1899 },
    // Next year is always in the future, whenever this runs.
    {
      precision: "month" as const,
      year: Temporal.Now.plainDateISO(CONTACT_DATE_TIME_ZONE).year + 1,
      month: 1,
    },
  ])("refuses an out-of-range $precision date", (dateOfBirth) => {
    const result = personDateOfBirth({ birthDate: undefined, dateOfBirth });
    expect(result.isErr() && result.error).toMatchObject({
      status: 400,
      code: "validation_error",
      message: "The birth date must be from 1900 through today",
    });
  });

  test.each([
    { precision: "year" as const, year: 1960 },
    { precision: "month" as const, year: 1960, month: 5 },
    { precision: "day" as const, year: 1960, month: 5, day: 12 },
  ])(
    "takes the full date beside a $precision-precision date that agrees",
    (dateOfBirth) => {
      expect(
        personDateOfBirth({ birthDate: "1960-05-12", dateOfBirth }).unwrap(),
      ).toEqual({ precision: "day", year: 1960, month: 5, day: 12 });
    },
  );

  test.each([
    { precision: "year" as const, year: 1961 },
    { precision: "month" as const, year: 1960, month: 6 },
    { precision: "day" as const, year: 1960, month: 5, day: 13 },
  ])(
    "refuses a $precision-precision date that contradicts the full date",
    (dateOfBirth) => {
      const result = personDateOfBirth({
        birthDate: "1960-05-12",
        dateOfBirth,
      });
      expect(result.isErr() && result.error).toMatchObject({
        message:
          "The full birth date and the date of birth name different dates",
      });
    },
  );
});
