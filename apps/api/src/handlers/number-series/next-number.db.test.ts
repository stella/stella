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

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  INVOICE_STATUS,
  invoices,
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  sellerProfiles,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import createNumberSeries from "@/api/handlers/number-series/create";
import previewNumberSeriesDraft from "@/api/handlers/number-series/draft/preview";
import previewNumberSeries from "@/api/handlers/number-series/preview";
import updateNumberSeries from "@/api/handlers/number-series/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import { allocateNumber } from "@/api/lib/billing/number-series";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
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

// timeout: booting the full PGlite schema can exceed the default hook budget.
setDefaultTimeout(120_000);

const ISSUE_DATE = "2026-10-02";
const LAST_SEQUENCE = 2_147_483_647;

let testDb: TestDatabase;
let ids: TestIds;
const invoiceIds: SafeId<"invoice">[] = [];
const sellerIds: SafeId<"sellerProfile">[] = [];

type CreateContext = Parameters<typeof createNumberSeries.handler>[0];
type UpdateContext = Parameters<typeof updateNumberSeries.handler>[0];
type PreviewContext = Parameters<typeof previewNumberSeries.handler>[0];
type DraftContext = Parameters<typeof previewNumberSeriesDraft.handler>[0];

const requestContext = (events: AuditEvent[] = []) => {
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [], ids.orgA, ids.userAdmin),
  );
  return {
    scopedDb,
    safeDb: safeDbFromScoped(scopedDb),
    audit: auditRecorderDouble((recorded) => {
      events.push(...recorded);
    }),
    memberRole: sessionMemberRole("owner"),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userAdmin },
    set: { headers: {} },
  };
};

type CreateOptions = Partial<CreateContext["body"]>;

const create = async (options: CreateOptions = {}) => {
  const created = await createNumberSeries.handler(
    createTestHandlerContext<CreateContext>({
      ...requestContext(),
      body: {
        documentType: "invoice",
        name: "Invoices",
        pattern: "INV-{SEQ}",
        padding: 3,
        ...options,
      },
      params: {},
      query: {},
      route: "/v1/number-series" satisfies ApiRoutePath,
      request: new Request("https://example.test/v1/number-series", {
        method: "POST",
      }),
    }),
  );
  if (!("id" in created)) {
    return panic(`Expected a series, got ${JSON.stringify(created)}`);
  }
  return created.id;
};

const update = async (
  seriesId: SafeId<"numberSeries">,
  body: UpdateContext["body"],
  events: AuditEvent[] = [],
) =>
  await updateNumberSeries.handler(
    createTestHandlerContext<UpdateContext>({
      ...requestContext(events),
      body,
      params: { numberSeriesId: seriesId },
      query: {},
      route: "/v1/number-series/:numberSeriesId" satisfies ApiRoutePath,
      request: new Request(
        `https://example.test/v1/number-series/${seriesId}`,
        { method: "PATCH" },
      ),
    }),
  );

const preview = async (seriesId: SafeId<"numberSeries">) =>
  await previewNumberSeries.handler(
    createTestHandlerContext<PreviewContext>({
      ...requestContext(),
      body: undefined,
      params: { numberSeriesId: seriesId },
      query: { issueDate: ISSUE_DATE },
      route: "/v1/number-series/:numberSeriesId/preview" satisfies ApiRoutePath,
      request: new Request(
        `https://example.test/v1/number-series/${seriesId}/preview?issueDate=${ISSUE_DATE}`,
      ),
    }),
  );

const previewDraft = async (query: DraftContext["query"]) =>
  await previewNumberSeriesDraft.handler(
    createTestHandlerContext<DraftContext>({
      ...requestContext(),
      body: undefined,
      params: {},
      query,
      route: "/v1/number-series/preview" satisfies ApiRoutePath,
      request: new Request("https://example.test/v1/number-series/preview"),
    }),
  );

const seedSeller = async (legalName: string) => {
  const id = createSafeId<"sellerProfile">();
  sellerIds.push(id);
  await testDb.insert(sellerProfiles).values({
    id,
    organizationId: ids.orgA,
    legalName,
    defaultCurrency: "EUR",
  });
  return id;
};

const issuedWith = async (
  sellerProfileId: SafeId<"sellerProfile">,
  numbers: readonly string[],
  workspaceId = ids.wsA2,
) => {
  const rows = numbers.map((invoiceNumber) => ({
    id: createSafeId<"invoice">(),
    organizationId: ids.orgA,
    workspaceId,
    sellerProfileId,
    invoiceNumber,
    invoiceDate: ISSUE_DATE,
    currency: "EUR",
    status: INVOICE_STATUS.FINALIZED,
    finalizedAt: new Date(`${ISSUE_DATE}T10:00:00Z`),
  }));
  invoiceIds.push(...rows.map(({ id }) => id));
  await testDb.insert(invoices).values(rows);
};

/** The number an invoice of the seller would get, given for good. */
const issue = async (
  seriesId: SafeId<"numberSeries">,
  sellerProfileId: SafeId<"sellerProfile">,
) => {
  const id = createSafeId<"invoice">();
  invoiceIds.push(id);
  await testDb.insert(invoices).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    sellerProfileId,
    invoiceDate: ISSUE_DATE,
    currency: "EUR",
  });
  const given = await createScopedDb(
    testDb,
    [],
    ids.orgA,
    ids.userAdmin,
  )(
    async (tx) =>
      await allocateNumber(
        testTransaction(tx),
        seriesId,
        new Date(`${ISSUE_DATE}T00:00:00Z`),
        { id, sellerProfileId },
      ),
  );
  return given.unwrap().number;
};

const countersOf = async (seriesId: SafeId<"numberSeries">) =>
  await testDb
    .select({
      periodKey: numberSeriesCounters.periodKey,
      lastValue: numberSeriesCounters.lastValue,
    })
    .from(numberSeriesCounters)
    .where(eq(numberSeriesCounters.seriesId, seriesId))
    .orderBy(numberSeriesCounters.periodKey);

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await enrolTimeBilling(testDb, [
    { userId: ids.userAdmin, organizationId: ids.orgA },
  ]);
});

afterEach(async () => {
  await testDb
    .delete(numberSeriesAllocations)
    .where(eq(numberSeriesAllocations.organizationId, ids.orgA));
  await testDb
    .delete(invoices)
    .where(inArray(invoices.id, invoiceIds.splice(0)));
  await testDb
    .delete(numberSeries)
    .where(eq(numberSeries.organizationId, ids.orgA));
  await testDb
    .delete(sellerProfiles)
    .where(inArray(sellerProfiles.id, sellerIds.splice(0)));
});

afterAll(releaseRlsFixture);

describe("the next number of a series", () => {
  test("a series created with a next number starts with it", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({
      sellerProfileId: seller,
      nextSequence: 512,
    });
    expect(await preview(seriesId)).toMatchObject({ number: "INV-512" });
    expect(await issue(seriesId, seller)).toBe("INV-512");
    expect(await issue(seriesId, seller)).toBe("INV-513");
  });

  test("a next number set later counts from there, and the change is recorded", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({ sellerProfileId: seller });
    expect(await issue(seriesId, seller)).toBe("INV-001");
    const events: AuditEvent[] = [];
    expect(await update(seriesId, { nextSequence: 40 }, events)).toEqual({
      id: seriesId,
    });
    expect(events).toMatchObject([
      { changes: { nextSequence: { old: 2, new: 40 } } },
    ]);
    expect(await issue(seriesId, seller)).toBe("INV-040");
  });

  test("a next number set back reaches no number already used", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({
      sellerProfileId: seller,
      nextSequence: 2,
    });
    expect(await issue(seriesId, seller)).toBe("INV-002");
    await issuedWith(seller, ["inv- 003"]);
    await update(seriesId, { nextSequence: 1 });
    expect(await countersOf(seriesId)).toEqual([]);
    const given = [];
    for (const expected of ["INV-001", "INV-004"]) {
      // db-await-in-loop: each number depends on the one given before.
      expect(await preview(seriesId)).toMatchObject({
        number: expected,
        variesBySeller: false,
      });
      given.push(await issue(seriesId, seller));
    }
    expect(given).toEqual(["INV-001", "INV-004"]);
  });

  test("the last number of a period can be the next one, and the one after it cannot", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({
      sellerProfileId: seller,
      nextSequence: LAST_SEQUENCE,
    });
    expect(await issue(seriesId, seller)).toBe(`INV-${LAST_SEQUENCE}`);
    expect(await preview(seriesId)).toMatchObject({ code: 409 });
  });

  test("a next number without a free one near it is refused and changes nothing", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({
      sellerProfileId: seller,
      nextSequence: 5000,
    });
    await issuedWith(
      seller,
      Array.from(
        { length: 1000 },
        (_, index) => `INV-${String(index + 1).padStart(3, "0")}`,
      ),
    );
    expect(await update(seriesId, { nextSequence: 1 })).toMatchObject({
      code: 409,
      response: { code: "number_series_next_numbers_used" },
    });
    expect(await countersOf(seriesId)).toEqual([
      { periodKey: "INV-", lastValue: 4999 },
    ]);
  });

  test("only the current period's next number changes", async () => {
    const seriesId = await create({ pattern: "Y{YYYY}-{SEQ}" });
    await testDb.insert(numberSeriesCounters).values({
      organizationId: ids.orgA,
      seriesId,
      periodKey: "Y2001-",
      lastValue: 7,
    });
    await update(seriesId, { nextSequence: 20 });
    expect(await countersOf(seriesId)).toEqual([
      { periodKey: "Y2001-", lastValue: 7 },
      { periodKey: expect.stringMatching(/^Y20[2-9]\d-$/u), lastValue: 19 },
    ]);
  });

  test("a template changed before the first number keeps the next number", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({
      sellerProfileId: seller,
      nextSequence: 30,
    });
    expect(await update(seriesId, { pattern: "FV-{SEQ}" })).toEqual({
      id: seriesId,
    });
    expect(await issue(seriesId, seller)).toBe("FV-030");
    expect(await update(seriesId, { pattern: "NEW-{SEQ}" })).toMatchObject({
      code: 409,
    });
  });

  test("the preview of an edit names the next number and the ones left unused", async () => {
    const seller = await seedSeller("Seller");
    const draft = {
      documentType: "invoice",
      pattern: "INV-{SEQ}",
      padding: 3,
      sellerProfileId: seller,
    } as const;
    await issuedWith(seller, ["INV-512"]);
    expect(await previewDraft({ ...draft, nextSequence: 512 })).toEqual({
      number: "INV-513",
      availability: "available",
      variesBySeller: false,
      skipped: { first: "INV-001", last: "INV-511" },
    });
    const seriesId = await create({
      sellerProfileId: seller,
      nextSequence: 7,
    });
    const edit = { ...draft, numberSeriesId: seriesId };
    expect(await previewDraft(edit)).toMatchObject({
      number: "INV-007",
      skipped: null,
    });
    expect(
      await previewDraft({ ...edit, pattern: "FV-{SEQ}", nextSequence: 9 }),
    ).toMatchObject({
      number: "FV-009",
      skipped: { first: "FV-007", last: "FV-008" },
    });
    expect(await previewDraft({ ...edit, nextSequence: 3 })).toMatchObject({
      number: "INV-003",
      skipped: null,
    });
    // Nothing was saved by looking.
    expect(await countersOf(seriesId)).toEqual([
      { periodKey: "INV-", lastValue: 6 },
    ]);
  });

  test("numbers already used are not among the ones a higher start leaves unused", async () => {
    const seller = await seedSeller("Seller");
    const seriesId = await create({ sellerProfileId: seller });
    expect(await issue(seriesId, seller)).toBe("INV-001");
    expect(await issue(seriesId, seller)).toBe("INV-002");
    expect(await update(seriesId, { nextSequence: 1 })).toEqual({
      id: seriesId,
    });
    const edit = {
      documentType: "invoice",
      pattern: "INV-{SEQ}",
      padding: 3,
      sellerProfileId: seller,
      numberSeriesId: seriesId,
    } as const;
    expect(await previewDraft({ ...edit, nextSequence: 6 })).toMatchObject({
      skipped: { first: "INV-003", last: "INV-005" },
    });
    expect(await previewDraft({ ...edit, nextSequence: 3 })).toMatchObject({
      number: "INV-003",
      skipped: null,
    });
  });

  test("a higher start past more used numbers than an issue looks through names none of them as unused", async () => {
    const seller = await seedSeller("Seller");
    await issuedWith(
      seller,
      Array.from(
        { length: 1001 },
        (_, index) => `INV-${String(index + 1).padStart(3, "0")}`,
      ),
    );
    const draft = {
      documentType: "invoice",
      pattern: "INV-{SEQ}",
      padding: 3,
      sellerProfileId: seller,
    } as const;
    expect(await previewDraft({ ...draft, nextSequence: 1005 })).toMatchObject({
      number: "INV-1005",
      skipped: { first: "INV-1002", last: "INV-1004" },
    });
    expect(await previewDraft({ ...draft, nextSequence: 1002 })).toMatchObject({
      number: "INV-1002",
      skipped: null,
    });
  });

  test("a series for all sellers says when the number depends on the seller", async () => {
    const first = await seedSeller("First");
    const second = await seedSeller("Second");
    const seriesId = await create();
    expect(await preview(seriesId)).toMatchObject({
      number: "INV-001",
      variesBySeller: false,
    });
    await issuedWith(first, ["INV-001"]);
    expect(await preview(seriesId)).toMatchObject({
      number: "INV-001",
      variesBySeller: true,
    });
    // No seller can get a number all of them used.
    await issuedWith(second, ["INV-001"], ids.wsA1);
    expect(await preview(seriesId)).toMatchObject({
      number: "INV-002",
      variesBySeller: false,
    });
    await issuedWith(second, ["INV-002"], ids.wsA1);
    expect(await preview(seriesId)).toMatchObject({
      number: "INV-002",
      variesBySeller: true,
    });
    // A seller with a default series of its own takes no number from this one.
    await create({ sellerProfileId: second, pattern: "SECOND-{SEQ}" });
    expect(await preview(seriesId)).toMatchObject({
      number: "INV-002",
      variesBySeller: false,
    });
    expect(await issue(seriesId, first)).toBe("INV-002");
  });
});
