import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { organization } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  sellerProfiles,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import createNumberSeries from "@/api/handlers/number-series/create";
import previewNumberSeries from "@/api/handlers/number-series/preview";
import updateNumberSeries from "@/api/handlers/number-series/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { allocateNumber } from "@/api/lib/billing/number-series";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { enrolTimeBilling } from "@/api/tests/helpers/time-billing-enrolment";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
const createdSeriesIds: SafeId<"numberSeries">[] = [];
type UpdateContext = Parameters<typeof updateNumberSeries.handler>[0];
type CreateContext = Parameters<typeof createNumberSeries.handler>[0];

const createSeries = async (
  organizationId: SafeId<"organization">,
  options: {
    documentType?: "invoice" | "advance" | "credit_note";
    pattern?: string;
    padding?: number;
    isDefault?: boolean;
  } = {},
) => {
  const id = createSafeId<"numberSeries">();
  await testDb.insert(numberSeries).values({
    id,
    organizationId,
    documentType: options.documentType ?? "invoice",
    name: `Series ${id}`,
    pattern: options.pattern ?? "INV-{YYYY}-{SEQ}",
    padding: options.padding ?? 3,
    isDefault: options.isDefault ?? false,
  });
  createdSeriesIds.push(id);
  return id;
};

const requestSeries = async (
  body: CreateContext["body"],
  headers: Record<string, string> = {},
) => {
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [], ids.orgA, ids.userAdmin),
  );
  return await createNumberSeries.handler(
    createTestHandlerContext<CreateContext>({
      scopedDb,
      safeDb: safeDbFromScoped(scopedDb),
      audit: auditRecorderDouble(),
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
      body,
      params: {},
      query: {},
      route: "/v1/number-series" satisfies ApiRoutePath,
      set: { headers: {} },
      request: new Request("https://example.test/v1/number-series", {
        method: "POST",
        headers,
      }),
    }),
  );
};

const allocateInOrg = async (
  organizationId: SafeId<"organization">,
  seriesId: SafeId<"numberSeries">,
  issuedAt: Date,
) =>
  await createScopedDb(
    testDb,
    [],
    organizationId,
    ids.userA1,
  )(
    async (scoped) =>
      await allocateNumber(testTransaction(scoped), seriesId, issuedAt, null),
  );

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await enrolTimeBilling(testDb, [
    { userId: ids.userA1, organizationId: ids.orgA },
    { userId: ids.userAdmin, organizationId: ids.orgA },
  ]);
});

// The series of one organization share its numbers, so each test starts
// without the series and the numbers of the one before.
afterEach(async () => {
  await testDb
    .delete(numberSeries)
    .where(inArray(numberSeries.id, createdSeriesIds.splice(0)));
});

afterAll(releaseRlsFixture);

describe("number series allocation", () => {
  test("serializes allocations across transactions and resets at the period boundary", async () => {
    const seriesId = await createSeries(ids.orgA);
    const beforeRollover = new Date("2025-12-31T23:59:00.000Z");

    const allocations = await Promise.all(
      Array.from(
        { length: 8 },
        async () => await allocateInOrg(ids.orgA, seriesId, beforeRollover),
      ),
    );

    expect(
      allocations.map((result) => result.unwrap().number).toSorted(),
    ).toEqual(
      Array.from(
        { length: 8 },
        (_, index) => `INV-2025-${String(index + 1).padStart(3, "0")}`,
      ),
    );

    const nextPeriod = await allocateInOrg(
      ids.orgA,
      seriesId,
      new Date("2026-01-01T00:01:00.000Z"),
    );
    expect(nextPeriod.unwrap().number).toBe("INV-2026-001");
  });

  test("preview and issue agree on the final integer and leave an exhausted period unchanged", async () => {
    const seriesId = await createSeries(ids.orgA, {
      pattern: "LIMIT-{YYYY}-{SEQ}",
    });
    const issueDate = "2028-04-15";
    const issuedAt = new Date(issueDate);
    await testDb.insert(numberSeriesCounters).values({
      organizationId: ids.orgA,
      seriesId,
      periodKey: "LIMIT-2028-",
      lastValue: 2_147_483_646,
    });
    const preview = async () =>
      await previewNumberSeries.handler(
        asTestRaw<Parameters<typeof previewNumberSeries.handler>[0]>({
          params: { numberSeriesId: seriesId },
          query: { issueDate },
          request: new Request(
            `https://example.test/v1/number-series/${seriesId}/preview?issueDate=${issueDate}`,
          ),
          route:
            "/v1/number-series/:numberSeriesId/preview" satisfies ApiRoutePath,
          safeDb: createSafeDb(testDb, [], ids.orgA, ids.userA1),
          session: { activeOrganizationId: ids.orgA },
          memberRole: sessionMemberRole("owner"),
          user: { id: ids.userA1 },
          recordAuditEvent: async () => {},
        }),
      );
    const number = "LIMIT-2028-2147483647";
    expect(await preview()).toEqual({
      seriesId,
      number,
      availability: "available",
      variesBySeller: false,
    });
    const issued = await allocateInOrg(ids.orgA, seriesId, issuedAt);
    expect(issued.unwrap().number).toBe(number);
    expect(await preview()).toEqual({
      code: 409,
      response: { code: "conflict", message: "Number series exhausted" },
    });
    const refused = await allocateInOrg(ids.orgA, seriesId, issuedAt);
    expect(refused).toMatchObject({
      error: {
        status: 409,
        code: "conflict",
        message: "Number series exhausted",
      },
    });
    expect(
      await testDb
        .select({ lastValue: numberSeriesCounters.lastValue })
        .from(numberSeriesCounters)
        .where(eq(numberSeriesCounters.seriesId, seriesId)),
    ).toEqual([{ lastValue: 2_147_483_647 }]);
    expect(
      await testDb
        .select({ number: numberSeriesAllocations.number })
        .from(numberSeriesAllocations)
        .where(eq(numberSeriesAllocations.seriesId, seriesId)),
    ).toEqual([{ number }]);
    const next = await allocateInOrg(
      ids.orgA,
      seriesId,
      new Date("2029-01-01"),
    );
    expect(next.unwrap().number).toBe("LIMIT-2029-001");
  });

  test("renders a custom prefix and the configured sequence padding", async () => {
    const seriesId = await createSeries(ids.orgA, {
      pattern: "CZ-FV/{YY}/{SEQ}",
      padding: 5,
    });
    const allocated = await allocateInOrg(
      ids.orgA,
      seriesId,
      new Date("2026-07-01T00:00:00.000Z"),
    );

    expect(allocated.unwrap().number).toBe("CZ-FV/26/00001");
  });

  test("resets a monthly series when the rendered month changes", async () => {
    const seriesId = await createSeries(ids.orgA, {
      pattern: "INV-{YYYY}-{MM}-{SEQ}",
    });
    const january = await allocateInOrg(
      ids.orgA,
      seriesId,
      new Date("2026-01-15T12:00:00.000Z"),
    );
    const february = await allocateInOrg(
      ids.orgA,
      seriesId,
      new Date("2026-02-15T12:00:00.000Z"),
    );
    expect(january.unwrap().number).toBe("INV-2026-01-001");
    expect(february.unwrap().number).toBe("INV-2026-02-001");
  });

  test("keeps the pattern fixed after a number has been allocated", async () => {
    const seriesId = await createSeries(ids.orgA);
    await allocateInOrg(
      ids.orgA,
      seriesId,
      new Date("2026-06-15T12:00:00.000Z"),
    );
    const context = asTestRaw<UpdateContext>({
      params: { numberSeriesId: seriesId },
      body: { pattern: "CHANGED-{YYYY}-{SEQ}" },
      request: new Request(
        `https://example.test/v1/number-series/${seriesId}`,
        {
          method: "PATCH",
        },
      ),
      route: "/v1/number-series/:numberSeriesId" satisfies ApiRoutePath,
      safeDb: createSafeDb(testDb, [], ids.orgA, ids.userA1),
      session: { activeOrganizationId: ids.orgA },
      memberRole: sessionMemberRole("owner"),
      user: { id: ids.userA1 },
      recordAuditEvent: async () => {},
    });
    expect(await updateNumberSeries.handler(context)).toEqual({
      code: 409,
      response: {
        message: "Pattern and padding cannot change after allocation",
      },
    });
    const rows = await testDb
      .select({ pattern: numberSeries.pattern })
      .from(numberSeries)
      .where(inArray(numberSeries.id, [seriesId]));
    expect(rows.at(0)?.pattern).toBe("INV-{YYYY}-{SEQ}");
  });

  test("rejects a number already allocated by another series", async () => {
    const firstSeries = await createSeries(ids.orgA);
    const secondSeries = await createSeries(ids.orgA);
    const issuedAt = new Date("2027-04-15T12:00:00.000Z");
    expect(
      (await allocateInOrg(ids.orgA, firstSeries, issuedAt)).unwrap().number,
    ).toBe("INV-2027-001");
    const collision = await allocateInOrg(ids.orgA, secondSeries, issuedAt);
    expect(collision.isErr()).toBe(true);
    expect(
      (await allocateInOrg(ids.orgA, firstSeries, issuedAt)).unwrap().number,
    ).toBe("INV-2027-002");
    const receipts = await testDb
      .select({
        seriesId: numberSeriesAllocations.seriesId,
        number: numberSeriesAllocations.number,
      })
      .from(numberSeriesAllocations)
      .where(
        inArray(numberSeriesAllocations.seriesId, [firstSeries, secondSeries]),
      );
    expect(receipts).toEqual([
      { seriesId: firstSeries, number: "INV-2027-001" },
      { seriesId: firstSeries, number: "INV-2027-002" },
    ]);
  });

  test("rejects a seller profile from another organization", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgB,
      legalName: "Other organization",
      defaultCurrency: "EUR",
    });
    try {
      const refused = await requestSeries({
        documentType: "invoice",
        name: "Cross-org series",
        pattern: "INV-{YYYY}-{SEQ}",
        padding: 3,
        sellerProfileId,
      });
      expect(refused).toEqual({
        code: 404,
        response: { message: "Seller profile not found" },
      });
    } finally {
      await testDb
        .delete(sellerProfiles)
        .where(inArray(sellerProfiles.id, [sellerProfileId]));
    }
  });

  test("one request key makes one series and repeats its reply", async () => {
    const name = `Repeated ${createSafeId<"numberSeries">()}`;
    const create = async (key: string) =>
      await requestSeries(
        {
          documentType: "credit_note",
          name,
          pattern: "CN-{YYYY}-{SEQ}",
          padding: 4,
        },
        { "Idempotency-Key": key },
      );
    const stored = async () =>
      await testDb
        .select({ id: numberSeries.id, isDefault: numberSeries.isDefault })
        .from(numberSeries)
        .where(eq(numberSeries.name, name))
        .orderBy(numberSeries.id);
    try {
      const key = mintAuthProviderIdValue();
      const first = await create(key);
      const [series, ...others] = await stored();
      expect(others).toEqual([]);
      if (series === undefined) {
        panic("The request made no series");
      }
      expect(first).toEqual(series);
      const repeated = await create(key);
      if (!(repeated instanceof Response)) {
        panic("The repeated request ran the create again");
      }
      expect(repeated.headers.get("Idempotency-Replayed")).toBe("true");
      expect(await repeated.json()).toEqual(series);
      expect(await stored()).toHaveLength(1);
      await create(mintAuthProviderIdValue());
      expect(await stored()).toHaveLength(2);
    } finally {
      await testDb.delete(numberSeries).where(eq(numberSeries.name, name));
    }
  });

  test("deletes an organization with a series linked to its seller profile", async () => {
    const organizationId = toSafeId<"organization">(
      `org_${Bun.randomUUIDv7()}`,
    );
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(organization).values({
      id: organizationId,
      name: "Number series deletion test",
      slug: `number-series-${organizationId}`,
      createdAt: new Date(),
    });
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId,
      legalName: "Seller",
      defaultCurrency: "EUR",
    });
    const seriesId = createSafeId<"numberSeries">();
    await testDb.insert(numberSeries).values({
      id: seriesId,
      organizationId,
      sellerProfileId,
      documentType: "invoice",
      name: "Invoice series",
      pattern: "INV-{YYYY}-{SEQ}",
      padding: 3,
    });

    try {
      const deletionError = await rejectionOf(
        testDb
          .delete(sellerProfiles)
          .where(eq(sellerProfiles.id, sellerProfileId))
          .execute(),
      );
      expect(deletionError).toMatchObject({ cause: { code: "23503" } });
      await deleteOrganizationsForTest(testDb, [organizationId]);
    } finally {
      await testDb.delete(numberSeries).where(eq(numberSeries.id, seriesId));
      await testDb
        .delete(sellerProfiles)
        .where(eq(sellerProfiles.id, sellerProfileId));
      await deleteOrganizationsForTest(testDb, [organizationId]);
    }
  });

  test("allows one default series for each document type and rejects a duplicate default", async () => {
    const defaults = [];
    for (const documentType of ["invoice", "advance", "credit_note"] as const) {
      defaults.push(
        await createSeries(ids.orgA, { documentType, isDefault: true }),
      );
    }

    expect(defaults).toHaveLength(3);
    const duplicateError = await rejectionOf(
      createSeries(ids.orgA, {
        documentType: "invoice",
        isDefault: true,
      }),
    );
    expect(duplicateError).toMatchObject({
      cause: {
        code: "23505",
        constraint: "number_series_org_type_default_uidx",
      },
    });
  });

  test("keeps series and counters isolated by organization RLS", async () => {
    const orgASeries = await createSeries(ids.orgA);
    const orgBSeries = await createSeries(ids.orgB);
    await allocateInOrg(
      ids.orgA,
      orgASeries,
      new Date("2026-03-01T12:00:00.000Z"),
    );
    await allocateInOrg(
      ids.orgB,
      orgBSeries,
      new Date("2026-03-01T12:00:00.000Z"),
    );

    const rowsForOrgA = await createScopedDb(
      testDb,
      [],
      ids.orgA,
      ids.userA1,
    )(
      async (tx) =>
        await tx
          .select({ seriesId: numberSeriesCounters.seriesId })
          .from(numberSeriesCounters)
          .where(
            inArray(numberSeriesCounters.seriesId, [orgASeries, orgBSeries]),
          ),
    );

    expect(rowsForOrgA.map((row) => row.seriesId)).toEqual([orgASeries]);
    const otherOrgAllocation = await allocateInOrg(
      ids.orgA,
      orgBSeries,
      new Date("2026-03-02T12:00:00.000Z"),
    );
    expect(otherOrgAllocation.isErr()).toBe(true);
    const rootAllocation = await testDb.transaction(
      async (tx) =>
        await allocateNumber(
          testTransaction(tx),
          orgBSeries,
          new Date("2026-03-02T12:00:00.000Z"),
          null,
        ),
    );
    expect(rootAllocation.isErr()).toBe(true);
  });
});
