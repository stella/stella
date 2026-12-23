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

import type { ContactBillingAddress } from "@stll/api-contract/contact-write";
import { missingInvoiceAddressFields } from "@stll/api-contract/invoice-address";
import { createTestClock } from "@stll/test-kit";

import { user as authUser } from "@/api/db/auth-schema";
import {
  contacts,
  expenses,
  featureEnrolments,
  invoiceLines,
  invoices,
  numberSeries,
  organizationSettings,
  sellerProfiles,
  timeEntries,
  vatRates,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import updateContact from "@/api/handlers/contacts/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { MemberRole } from "@/api/lib/member-roles";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { ISSUABLE_SELLER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import createInvoice from "./create";
import addEntries from "./entries/add";
import createLine from "./lines/create";
import updateLine from "./lines/update";
import prefillInvoice from "./prefill";
import transitionInvoice from "./transition";
import updateInvoice from "./update";

setDefaultTimeout(120_000);
const clock = createTestClock();
let db: TestDatabase;
let ids: TestIds;
const entryIds: SafeId<"timeEntry">[] = [];
const expenseIds: SafeId<"expense">[] = [];
const invoiceIds: SafeId<"invoice">[] = [];
const sellerIds: SafeId<"sellerProfile">[] = [];
const vatRateIds: SafeId<"vatRate">[] = [];
const seriesIds: SafeId<"numberSeries">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1]));
  await db
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
});

afterEach(async () => {
  if (invoiceIds.length) {
    await db.delete(invoices).where(inArray(invoices.id, invoiceIds));
  }
  if (entryIds.length) {
    await db.delete(timeEntries).where(inArray(timeEntries.id, entryIds));
  }
  if (expenseIds.length) {
    await db.delete(expenses).where(inArray(expenses.id, expenseIds));
  }
  if (seriesIds.length) {
    await db.delete(numberSeries).where(inArray(numberSeries.id, seriesIds));
  }
  if (sellerIds.length) {
    await db
      .delete(sellerProfiles)
      .where(inArray(sellerProfiles.id, sellerIds));
  }
  if (vatRateIds.length) {
    await db.delete(vatRates).where(inArray(vatRates.id, vatRateIds));
  }
  await db
    .update(contacts)
    .set({
      taxId: null,
      registrationNumber: null,
      billingAddress: null,
      paymentTermDays: null,
    })
    .where(eq(contacts.id, ids.contactA2));
  for (const list of [
    invoiceIds,
    entryIds,
    expenseIds,
    seriesIds,
    sellerIds,
    vatRateIds,
  ]) {
    list.length = 0;
  }
});
afterAll(releaseRlsFixture);

const context = <TContext extends SafeHandlerLogContext>(
  _handler: (context: TContext) => unknown,
  body: unknown,
  {
    params = {},
    query = {},
    role = "owner",
  }: {
    params?: Record<string, unknown>;
    query?: Record<string, unknown>;
    role?: MemberRole;
  } = {},
): TContext =>
  asTestRaw<TContext>({
    body,
    params: { workspaceId: ids.wsA2, ...params },
    query,
    workspaceId: ids.wsA2,
    safeDb: createSafeDb(db, [ids.wsA2], ids.orgA, ids.userA1),
    scopedDb: createScopedDb(db, [ids.wsA2], ids.orgA, ids.userA1),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    request: new Request("https://example.test/invoices", { method: "PUT" }),
    route: "/v1/invoices/:workspaceId/prefill" satisfies ApiRoutePath,
    memberRole: sessionMemberRole(role),
    getWorkspaceAccess: async () => ({ id: ids.wsA2, status: "active" }),
    getActiveWorkspaceIds: async () => [ids.wsA2],
    getAccessibleWorkspaces: async () => [{ id: ids.wsA2, status: "active" }],
    recordAuditEvent: async () => {},
    createAuditRecorder: () => async () => {},
    getOrgAISettings: createTestOrgAISettingsGetter(),
  });

const seedEntry = async (dateWorked: string, billedMinutes = 90) => {
  const id = createSafeId<"timeEntry">();
  entryIds.push(id);
  await db.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
    dateWorked,
    timezoneId: "UTC",
    durationMinutes: billedMinutes,
    billedMinutes,
    rateAtEntry: cents(250_000),
    currency: "CZK",
    status: "approved",
    narrative: `Drafting on ${dateWorked}`,
  });
  return id;
};

const seedExpense = async (dateIncurred: string, amount: number) => {
  const id = createSafeId<"expense">();
  expenseIds.push(id);
  await db.insert(expenses).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
    matterId: ids.entityA2,
    dateIncurred,
    amount: cents(amount),
    currency: "CZK",
    category: "filing_fee",
    description: "Court fee",
    status: "approved",
  });
  return id;
};

const seedSeller = async (vatId: string | null, vatPayer = vatId !== null) => {
  const id = createSafeId<"sellerProfile">();
  sellerIds.push(id);
  await db.insert(sellerProfiles).values({
    id,
    organizationId: ids.orgA,
    legalName: "Example Legal s.r.o.",
    ...ISSUABLE_SELLER_PARTICULARS,
    country: "CZ",
    vatId,
    vatPayer,
    defaultCurrency: "CZK",
    iban: "CZ6508000000192000145399",
    isDefault: true,
  });
  return id;
};

const seedVatRates = async () => {
  for (const [code, rateBps] of [
    ["standard", 2100],
    ["reduced", 1200],
  ] as const) {
    const id = createSafeId<"vatRate">();
    vatRateIds.push(id);
    // db-await-in-loop: two fixture rows
    await db.insert(vatRates).values({
      id,
      organizationId: ids.orgA,
      code,
      name: code,
      rateBps,
      validFrom: "2020-01-01",
    });
  }
};

// The standard rate rises on 2026-09-20, between the two seeded work dates.
const seedVatRateChange = async () => {
  for (const [rateBps, validFrom, validTo] of [
    [2100, "2020-01-01", "2026-09-20"],
    [2300, "2026-09-20", null],
  ] as const) {
    const id = createSafeId<"vatRate">();
    vatRateIds.push(id);
    // db-await-in-loop: two fixture rows
    await db.insert(vatRates).values({
      id,
      organizationId: ids.orgA,
      code: "standard",
      name: "standard",
      rateBps,
      validFrom,
      validTo,
    });
  }
};

const setClient = async ({
  taxId,
  vatId = null,
  country = "CZ",
}: {
  taxId: string;
  vatId?: string | null;
  country?: string;
}) => {
  await db
    .update(contacts)
    .set({
      taxId,
      vatId,
      vatPayer: vatId === null ? null : true,
      registrationNumber: "87654321",
      billingAddress: {
        line1: "Na Příkopě 1",
        city: "Praha",
        postalCode: "110 00",
        country,
      },
      paymentTermDays: 30,
    })
    .where(eq(contacts.id, ids.contactA2));
};

type CreateBody = Parameters<typeof createInvoice.handler>[0]["body"];
const create = async (body: Partial<CreateBody>, role?: MemberRole) => {
  const result = await createInvoice.handler(
    context(
      createInvoice.handler,
      {
        invoiceDate: "2026-10-12",
        currency: "CZK",
        timeEntryIds: [],
        ...body,
      },
      role === undefined ? {} : { role },
    ),
  );
  if ("id" in result) {
    invoiceIds.push(result.id);
  }
  return result;
};

const readInvoice = async (id: SafeId<"invoice">) =>
  (await db.query.invoices.findFirst({
    where: { id: { eq: id } },
    with: { lines: { orderBy: { position: "asc" } } },
  })) ?? panic("Created invoice is missing");

const createdId = (result: Awaited<ReturnType<typeof create>>) =>
  "id" in result ? result.id : panic(JSON.stringify(result));

describe("invoice prefill", () => {
  test("creation freezes explicit, client, organization and seller language precedence", async () => {
    const previousContact =
      (await db.query.contacts.findFirst({
        where: { id: { eq: ids.contactA2 } },
        columns: { invoiceLanguage: true },
      })) ?? panic("Invoice client fixture is missing");
    const previousSettings = await db.query.organizationSettings.findFirst({
      where: { organizationId: { eq: ids.orgA } },
      columns: { invoiceLanguage: true },
    });
    const seller = await seedSeller(null);
    await db
      .update(sellerProfiles)
      .set({ country: "SK" })
      .where(eq(sellerProfiles.id, seller));
    try {
      await db
        .update(contacts)
        .set({ invoiceLanguage: null })
        .where(eq(contacts.id, ids.contactA2));
      await db
        .insert(organizationSettings)
        .values({
          organizationId: ids.orgA,
          invoiceLanguage: null,
        })
        .onConflictDoUpdate({
          target: organizationSettings.organizationId,
          set: { invoiceLanguage: null },
        });
      const sellerDefault = createdId(
        await create({ sellerProfileId: seller }),
      );
      await db
        .update(organizationSettings)
        .set({ invoiceLanguage: "de" })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      const organizationDefault = createdId(
        await create({ sellerProfileId: seller }),
      );
      await db
        .update(contacts)
        .set({ invoiceLanguage: "fr" })
        .where(eq(contacts.id, ids.contactA2));
      const clientDefault = createdId(
        await create({ sellerProfileId: seller }),
      );
      const explicit = createdId(
        await create({ sellerProfileId: seller, language: "pl" }),
      );
      // Read every document after the defaults changed: language is a stored snapshot.
      const documents = await Promise.all(
        [sellerDefault, organizationDefault, clientDefault, explicit].map(
          async (id) => await readInvoice(id),
        ),
      );
      expect(documents.map((document) => document.language)).toEqual([
        "sk",
        "de",
        "fr",
        "pl",
      ]);
    } finally {
      await db
        .update(contacts)
        .set(previousContact)
        .where(eq(contacts.id, ids.contactA2));
      if (previousSettings === undefined) {
        await db
          .delete(organizationSettings)
          .where(eq(organizationSettings.organizationId, ids.orgA));
      } else {
        await db
          .update(organizationSettings)
          .set(previousSettings)
          .where(eq(organizationSettings.organizationId, ids.orgA));
      }
    }
  });

  test("a VAT payer billing a domestic client charges the standard rate and copies the buyer", async () => {
    const seller = await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const early = await seedEntry("2026-09-02");
    const late = await seedEntry("2026-09-30");

    const id = createdId(await create({ timeEntryIds: [early, late] }));
    const invoice = await readInvoice(id);

    expect(invoice).toMatchObject({
      sellerProfileId: seller,
      buyerName: "Contact A2",
      buyerRegistrationId: "87654321",
      buyerTaxId: "87654321",
      buyerVatId: "CZ87654321",
      buyerAddressLine1: "Na Příkopě 1",
      buyerCity: "Praha",
      buyerPostalCode: "110 00",
      buyerCountry: "CZ",
      taxableSupplyDate: "2026-09-30",
      dueDate: "2026-11-11",
      // 2 × 1.5 h × 2,500.00 = 7,500.00 net; 21 % VAT per line.
      netAmount: 750_000,
      vatAmount: 157_500,
      totalAmount: 907_500,
    });
    expect(
      invoice.lines.map((line) => [line.vatTreatment, line.vatRateBps]),
    ).toEqual([
      ["domestic_vat", 2100],
      ["domestic_vat", 2100],
    ]);
  });

  test("a seller without a VAT ID is not a VAT payer", async () => {
    await seedSeller(null);
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const entry = await seedEntry("2026-09-15");

    const invoice = await readInvoice(
      createdId(await create({ timeEntryIds: [entry] })),
    );

    expect(invoice.lines.at(0)).toMatchObject({
      vatTreatment: "not_vat_payer",
      vatRateBps: 0,
    });
    expect(invoice.totalAmount).toBe(cents(375_000));
  });

  test("a registered person with a VAT ID who is not a payer charges no VAT", async () => {
    await seedSeller("CZ12345678", false);
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const entry = await seedEntry("2026-09-15");

    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    expect(prefill).toMatchObject({
      seller: { vatId: "CZ12345678", vatPayer: false },
      vat: {
        vatTreatment: "not_vat_payer",
        vatRateBps: 0,
        reason: "seller_not_vat_payer",
      },
    });
    const invoice = await readInvoice(
      createdId(await create({ timeEntryIds: [entry] })),
    );
    expect(invoice.lines.at(0)).toMatchObject({
      vatTreatment: "not_vat_payer",
      vatRateBps: 0,
    });
    expect(invoice.vatAmount).toBe(cents(0));
  });

  test("a business client registered in another member state is reverse charged", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({
      taxId: "298765432",
      vatId: "DE298765432",
      country: "DE",
    });
    const entry = await seedEntry("2026-09-15");

    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    expect(prefill).toMatchObject({
      currency: "CZK",
      sellerSource: "default",
      buyerSource: "client",
      vat: {
        vatTreatment: "reverse_charge",
        vatRateBps: 0,
        reason: "reverse_charge",
      },
      dueDays: 30,
      dueDaysSource: "client",
      taxableSupplyDate: "2026-09-15",
      timeEntries: [{ id: entry, billedMinutes: 90 }],
    });

    const invoice = await readInvoice(
      createdId(await create({ timeEntryIds: [entry] })),
    );
    expect(invoice.lines.at(0)).toMatchObject({
      vatTreatment: "reverse_charge",
      vatRateBps: 0,
    });
    expect(invoice.vatAmount).toBe(cents(0));
  });

  test("a business client outside the EU is invoiced outside the scope of VAT", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "GB123456789", country: "GB" });
    const entry = await seedEntry("2026-09-15");

    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    expect(prefill).toMatchObject({
      vat: {
        vatTreatment: "outside_scope",
        vatRateBps: 0,
        reason: "outside_scope",
      },
    });

    const invoice = await readInvoice(
      createdId(await create({ timeEntryIds: [entry] })),
    );
    expect(invoice.lines.at(0)).toMatchObject({
      vatTreatment: "outside_scope",
      vatRateBps: 0,
    });
    expect(invoice.vatAmount).toBe(cents(0));
  });

  test("a free-text tax ID of a Czech client keeps the standard rate", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "HRB123456" });
    const entry = await seedEntry("2026-09-15");

    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    expect(prefill).toMatchObject({
      vat: {
        vatTreatment: "domestic_vat",
        vatRateBps: 2100,
        reason: "domestic_rate",
      },
    });
    const invoice = await readInvoice(
      createdId(await create({ timeEntryIds: [entry] })),
    );
    expect(invoice.lines.at(0)).toMatchObject({
      vatTreatment: "domestic_vat",
      vatRateBps: 2100,
    });
    expect(invoice.vatAmount).toBe(cents(78_750));
  });

  test("without a seller profile lines keep 0 % VAT and explicit dates win", async () => {
    const entry = await seedEntry("2026-09-15");

    const invoice = await readInvoice(
      createdId(
        await create({
          timeEntryIds: [entry],
          dueDate: null,
          taxableSupplyDate: "2026-09-20",
        }),
      ),
    );

    expect(invoice).toMatchObject({
      sellerProfileId: null,
      dueDate: null,
      taxableSupplyDate: "2026-09-20",
      vatAmount: 0,
    });
  });
});

describe("invoice prefill issue readiness", () => {
  const readBlockers = async () => {
    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    return "issueBlockers" in prefill
      ? prefill.issueBlockers.map((blocker) => blocker.code)
      : panic(JSON.stringify(prefill));
  };
  const finalize = async (id: SafeId<"invoice">) =>
    await transitionInvoice.handler(
      context(
        transitionInvoice.handler,
        { action: "finalize" },
        { params: { invoiceId: id } },
      ),
    );

  test("is not ready while a seller or a number series is missing, and issuing refuses with the same codes", async () => {
    const first = await seedEntry("2026-09-10");
    const second = await seedEntry("2026-09-11");
    expect(await readBlockers()).toEqual([
      "invoice_seller_profile_missing",
      "invoice_number_series_missing",
    ]);
    const sellerless = createdId(await create({ timeEntryIds: [first] }));
    expect(await finalize(sellerless)).toMatchObject({
      code: 409,
      response: { code: "invoice_seller_profile_missing" },
    });

    await seedSeller(null);
    expect(await readBlockers()).toEqual(["invoice_number_series_missing"]);
    const unnumbered = createdId(await create({ timeEntryIds: [second] }));
    expect(await finalize(unnumbered)).toMatchObject({
      code: 409,
      response: { code: "invoice_number_series_missing" },
    });
    expect(await readInvoice(unnumbered)).toMatchObject({
      status: "draft",
      invoiceNumber: null,
    });

    const seriesId = createSafeId<"numberSeries">();
    seriesIds.push(seriesId);
    await db.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Invoices",
      pattern: "RD-{SEQ}",
      padding: 3,
      isDefault: true,
    });
    expect(await readBlockers()).toEqual([]);
    expect(await finalize(unnumbered)).toEqual({ id: unnumbered });
    expect(await readInvoice(unnumbered)).toMatchObject({
      status: "finalized",
      invoiceNumber: "RD-001",
    });
  });

  test("an address saved on the client ends the refusal, and a partial one does not", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    const seriesId = createSafeId<"numberSeries">();
    seriesIds.push(seriesId);
    await db.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Invoices",
      pattern: "AD-{SEQ}",
      padding: 3,
      isDefault: true,
    });
    const saveAddress = async (billingAddress: ContactBillingAddress) => {
      const saved = await updateContact.handler(
        context(
          updateContact.handler,
          { billingAddress },
          { params: { contactId: ids.contactA2 } },
        ),
      );
      expect(saved).toEqual({ id: ids.contactA2 });
    };
    const first = await seedEntry("2026-09-10");
    const second = await seedEntry("2026-09-11");

    expect(await readBlockers()).toEqual(["invoice_buyer_address_missing"]);
    const refused = createdId(await create({ timeEntryIds: [first] }));
    expect(await finalize(refused)).toMatchObject({
      code: 409,
      response: { code: "invoice_buyer_address_missing" },
    });

    const address = { line1: "Dlouhá 14", city: "Brno" };
    await saveAddress(address);
    expect(missingInvoiceAddressFields(address)).toEqual(["country"]);
    expect(await readBlockers()).toEqual(["invoice_buyer_address_missing"]);

    const complete = { ...address, country: "CZ" };
    await saveAddress(complete);
    expect(missingInvoiceAddressFields(complete)).toEqual([]);
    expect(await readBlockers()).toEqual([]);
    const id = createdId(await create({ timeEntryIds: [second] }));
    expect(await finalize(id)).toEqual({ id });
    expect(await readInvoice(id)).toMatchObject({
      status: "finalized",
      invoiceNumber: "AD-001",
      buyerAddressLine1: "Dlouhá 14",
      buyerCity: "Brno",
      buyerCountry: "CZ",
    });

    // The draft refused before takes the address when it is issued.
    expect(await readInvoice(refused)).toMatchObject({
      status: "draft",
      buyerAddressLine1: null,
      buyerCity: null,
      buyerCountry: null,
    });
    expect(await finalize(refused)).toEqual({ id: refused });
    const issued = await readInvoice(refused);
    expect(issued).toMatchObject({
      status: "finalized",
      invoiceNumber: "AD-002",
      buyerAddressLine1: "Dlouhá 14",
      buyerCity: "Brno",
      buyerCountry: "CZ",
    });

    // What was issued stays, whatever the client's address becomes.
    await saveAddress({ line1: "Krátká 3", city: "Olomouc", country: "CZ" });
    expect(await readInvoice(refused)).toEqual(issued);
  });

  test("a seller outside VAT states why when the invoice is created, and can then issue it", async () => {
    const sellerId = await seedSeller(null);
    await db
      .update(sellerProfiles)
      .set({ country: "PL", taxId: "3607739190" })
      .where(eq(sellerProfiles.id, sellerId));
    await setClient({ taxId: "7250018513", country: "PL" });
    const seriesId = createSafeId<"numberSeries">();
    seriesIds.push(seriesId);
    await db.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Invoices",
      pattern: "EX-{SEQ}",
      padding: 3,
      isDefault: true,
    });
    const without = await seedEntry("2026-09-10");
    const stated = await seedEntry("2026-09-11");
    expect(await readBlockers()).toEqual(["invoice_exemption_reason_missing"]);

    const refused = createdId(await create({ timeEntryIds: [without] }));
    expect(await finalize(refused)).toMatchObject({
      code: 409,
      response: { code: "invoice_exemption_reason_missing" },
    });
    const exemptionReason = "art. 43 ust. 1 pkt 29";
    const id = createdId(
      await create({ timeEntryIds: [stated], exemptionReason }),
    );
    expect(await finalize(id)).toEqual({ id });
    expect(await readInvoice(id)).toMatchObject({
      status: "finalized",
      invoiceNumber: "EX-001",
      lines: [{ vatTreatment: "not_vat_payer", exemptionReason }],
    });
  });

  test("an exemption reason is refused for work that carries VAT, and nothing is written", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const entry = await seedEntry("2026-09-15");

    expect(
      await create({ timeEntryIds: [entry], exemptionReason: "§ 51" }),
    ).toMatchObject({
      code: 409,
      response: { code: "invoice_exemption_reason_not_applicable" },
    });
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: entry } } }),
    ).toMatchObject({ status: "approved", invoiceId: null });
  });

  const seedIssuing = async (pattern: string) => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    const seriesId = createSafeId<"numberSeries">();
    seriesIds.push(seriesId);
    await db.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Invoices",
      pattern,
      padding: 3,
      isDefault: true,
    });
  };
  const clearClientAddress = async () => {
    await db
      .update(contacts)
      .set({ billingAddress: null })
      .where(eq(contacts.id, ids.contactA2));
  };

  test("a draft that says where its buyer is keeps it when the client moves", async () => {
    await seedIssuing("KP-{SEQ}");
    await setClient({ taxId: "87654321" });
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-10")] }),
    );
    await db
      .update(contacts)
      .set({
        billingAddress: { line1: "Krátká 3", city: "Olomouc", country: "CZ" },
      })
      .where(eq(contacts.id, ids.contactA2));

    expect(await finalize(id)).toEqual({ id });
    expect(await readInvoice(id)).toMatchObject({
      buyerAddressLine1: "Na Příkopě 1",
      buyerCity: "Praha",
      buyerPostalCode: "110 00",
      buyerCountry: "CZ",
    });
  });

  test("a part of an address, or another buyer, is not completed from the client", async () => {
    await seedIssuing("OB-{SEQ}");
    await setClient({ taxId: "87654321" });
    await clearClientAddress();
    const partial = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-10")] }),
    );
    const other = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-11")] }),
    );
    await db
      .update(invoices)
      .set({ buyerCity: "Plzeň" })
      .where(eq(invoices.id, partial));
    await db
      .update(invoices)
      .set({ buyerName: "Modrá řeka s.r.o.", buyerRegistrationId: null })
      .where(eq(invoices.id, other));
    await setClient({ taxId: "87654321" });

    for (const id of [partial, other]) {
      expect(await finalize(id)).toMatchObject({
        code: 409,
        response: { code: "invoice_buyer_address_missing" },
      });
      expect(await readInvoice(id)).toMatchObject({
        status: "draft",
        buyerAddressLine1: null,
        buyerCountry: null,
      });
    }
  });

  test("a refused issue leaves the draft without the client's address", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "87654321" });
    await clearClientAddress();
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-10")] }),
    );
    const draft = await readInvoice(id);
    await setClient({ taxId: "87654321" });

    expect(await finalize(id)).toMatchObject({
      code: 409,
      response: { code: "invoice_number_series_missing" },
    });
    expect(await readInvoice(id)).toEqual(draft);
  });

  test("a client's address that calls for other VAT is never put on lines without it", async () => {
    await seedIssuing("VT-{SEQ}");
    await setClient({ taxId: "298765432", vatId: "DE298765432" });
    await clearClientAddress();
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-10")] }),
    );
    const draft = await readInvoice(id);
    expect(draft.lines.at(0)).toMatchObject({
      vatTreatment: "domestic_vat",
      vatRateBps: 2100,
    });
    await setClient({
      taxId: "298765432",
      vatId: "DE298765432",
      country: "DE",
    });

    expect(await finalize(id)).toMatchObject({
      code: 409,
      response: { code: "invoice_client_address_changes_vat" },
    });
    expect(await readInvoice(id)).toEqual(draft);

    // Once the draft holds the address, its VAT follows and it can be issued.
    expect(
      await updateInvoice.handler(
        context(
          updateInvoice.handler,
          {
            buyerAddressLine1: "Beispielweg 1",
            buyerCity: "Berlin",
            buyerCountry: "DE",
          },
          { params: { invoiceId: id } },
        ),
      ),
    ).toEqual({ id });
    expect(await finalize(id)).toEqual({ id });
    expect(await readInvoice(id)).toMatchObject({
      status: "finalized",
      buyerCity: "Berlin",
      vatAmount: 0,
      lines: [{ vatTreatment: "reverse_charge", vatRateBps: 0 }],
    });
  });
});

describe("invoice create with expenses and billed-time changes", () => {
  test("bills expenses and adjusted entries in one call and issues the draft", async () => {
    await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const written = await seedEntry("2026-09-10", 120);
    const waived = await seedEntry("2026-09-11", 30);
    const fee = await seedExpense("2026-09-12", 60_000);
    const seriesId = createSafeId<"numberSeries">();
    seriesIds.push(seriesId);
    await db.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Invoices",
      pattern: "PF-{YYYY}-{SEQ}",
      padding: 4,
      isDefault: true,
    });

    const id = createdId(
      await create({
        timeEntryIds: [written, waived],
        expenseIds: [fee],
        entryAdjustments: [
          { timeEntryId: written, billedMinutes: 60, noCharge: false },
          { timeEntryId: waived, billedMinutes: 30, noCharge: true },
        ],
      }),
    );
    const invoice = await readInvoice(id);
    // 1 h × 2,500.00 + no-charge entry + 600.00 expense = 3,100.00 net.
    expect(invoice).toMatchObject({
      netAmount: 310_000,
      vatAmount: 65_100,
      totalAmount: 375_100,
      taxableSupplyDate: "2026-09-12",
    });
    expect(invoice.lines.map((line) => line.source)).toEqual([
      "time_entry",
      "time_entry",
      "expense",
    ]);
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: written } } }),
    ).toMatchObject({
      billedMinutes: 60,
      durationMinutes: 120,
    });
    expect(
      await db.query.expenses.findFirst({ where: { id: { eq: fee } } }),
    ).toMatchObject({
      status: "billed",
      invoiceId: id,
    });

    const issued = await transitionInvoice.handler(
      context(
        transitionInvoice.handler,
        { action: "finalize" },
        { params: { invoiceId: id } },
      ),
    );
    expect(issued).toEqual({ id });
    expect(await readInvoice(id)).toMatchObject({
      status: "finalized",
      invoiceNumber: "PF-2026-0001",
    });
  });

  test("changing billed time needs approval rights", async () => {
    const entry = await seedEntry("2026-09-10", 120);

    const result = await create(
      {
        timeEntryIds: [entry],
        entryAdjustments: [
          { timeEntryId: entry, billedMinutes: 60, noCharge: false },
        ],
      },
      "member",
    );

    expect(result).toMatchObject({
      code: 403,
      response: { code: "entry_adjustment_forbidden" },
    });
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: entry } } }),
    ).toMatchObject({
      billedMinutes: 120,
      status: "approved",
      invoiceId: null,
    });
  });

  test("an adjustment must name an included entry", async () => {
    const included = await seedEntry("2026-09-10");
    const other = await seedEntry("2026-09-11");

    const result = await create({
      timeEntryIds: [included],
      entryAdjustments: [
        { timeEntryId: other, billedMinutes: 30, noCharge: false },
      ],
    });

    expect(result).toMatchObject({
      code: 400,
      response: { code: "invalid_entry_adjustments" },
    });
  });

  test("billing only work before a rate change uses the earlier rate, and a stale reviewed total is refused", async () => {
    await seedSeller("CZ12345678");
    await seedVatRateChange();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const early = await seedEntry("2026-09-02");
    await seedEntry("2026-09-30");

    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    // All unbilled work ends on 2026-09-30, after the change.
    expect(prefill).toMatchObject({
      taxableSupplyDate: "2026-09-30",
      vat: { vatTreatment: "domestic_vat", vatRateBps: 2300 },
      vatRatePeriods: expect.arrayContaining([
        { validFrom: "2020-01-01", validTo: "2026-09-20", rateBps: 2100 },
        { validFrom: "2026-09-20", validTo: null, rateBps: 2300 },
      ]),
    });

    // 1.5 h × 2,500.00 = 3,750.00 net. A total reviewed at 23 % is stale once
    // the later entry is left out, so nothing is created.
    const stale = await create({
      timeEntryIds: [early],
      taxableSupplyDate: "2026-09-02",
      expectedTotalAmount: 461_250,
    });
    expect(stale).toMatchObject({
      code: 409,
      response: { code: "invoice_total_changed" },
    });
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: early } } }),
    ).toMatchObject({
      status: "approved",
      invoiceId: null,
    });

    const id = createdId(
      await create({
        timeEntryIds: [early],
        taxableSupplyDate: "2026-09-02",
        expectedTotalAmount: 453_750,
      }),
    );
    expect(await readInvoice(id)).toMatchObject({
      taxableSupplyDate: "2026-09-02",
      vatAmount: 78_750,
      totalAmount: 453_750,
    });
  });

  test("the reviewed seller stays on the invoice when the default changes before create", async () => {
    const reviewed = await seedSeller("CZ12345678");
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const entry = await seedEntry("2026-09-02");

    const prefill = await prefillInvoice.handler(
      context(prefillInvoice.handler, {}),
    );
    expect(prefill).toMatchObject({ seller: { id: reviewed } });

    // Another profile becomes the default while the composer is open.
    await db
      .update(sellerProfiles)
      .set({ isDefault: false })
      .where(eq(sellerProfiles.id, reviewed));
    await seedSeller("CZ87654320");

    const id = createdId(
      await create({ timeEntryIds: [entry], sellerProfileId: reviewed }),
    );
    expect(await readInvoice(id)).toMatchObject({ sellerProfileId: reviewed });
  });

  test("a VAT payer without a rate in force on the supply date cannot create an invoice", async () => {
    await seedSeller("CZ12345678");
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const entry = await seedEntry("2026-09-02");

    const refused = await create({
      timeEntryIds: [entry],
      taxableSupplyDate: "2026-09-02",
    });
    expect(refused).toMatchObject({
      code: 409,
      response: { code: "vat_rate_missing" },
    });
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: entry } } }),
    ).toMatchObject({
      status: "approved",
      invoiceId: null,
    });
  });

  for (const { name, sellerVatId, client, vat } of [
    {
      name: "a VAT payer with a domestic client",
      sellerVatId: "CZ12345678",
      client: { taxId: "87654321", vatId: "CZ87654321" },
      vat: { vatTreatment: "domestic_vat", vatRateBps: 2100 },
    },
    {
      name: "a seller that is not a VAT payer",
      sellerVatId: null,
      client: { taxId: "87654321" },
      vat: { vatTreatment: "not_vat_payer", vatRateBps: 0 },
    },
    {
      name: "a business client in another member state",
      sellerVatId: "CZ12345678",
      client: { taxId: "87654321", vatId: "DE123456789", country: "DE" },
      vat: { vatTreatment: "reverse_charge", vatRateBps: 0 },
    },
  ] as const) {
    test(`work added later takes the VAT creation gave the draft, whatever its client says now: ${name}`, async () => {
      await seedSeller(sellerVatId);
      await seedVatRates();
      await setClient(client);
      const first = await seedEntry("2026-09-02");
      const later = await seedEntry("2026-09-03");
      const id = createdId(await create({ timeEntryIds: [first] }));
      await setClient({ taxId: "1", vatId: "ATU12345678", country: "AT" });

      expect(
        await addEntries.handler(
          context(
            addEntries.handler,
            { timeEntryIds: [later] },
            { params: { invoiceId: id } },
          ),
        ),
      ).toHaveProperty("totalAmount");
      const { lines } = await readInvoice(id);
      expect(
        lines.map(({ vatTreatment, vatRateBps }) => ({
          vatTreatment,
          vatRateBps,
        })),
      ).toEqual([vat, vat]);
    });
  }

  for (const { stated, taxableSupplyDate, stored, vatRateBps } of [
    {
      stated: "no supply date",
      taxableSupplyDate: null,
      stored: null,
      vatRateBps: 2300,
    },
    {
      stated: "an omitted supply date",
      taxableSupplyDate: undefined,
      stored: "2026-09-02",
      vatRateBps: 2100,
    },
    {
      stated: "a supply date after the rate change",
      taxableSupplyDate: "2026-09-25",
      stored: "2026-09-25",
      vatRateBps: 2300,
    },
  ]) {
    test(`a draft keeps one VAT rate across a rate change: ${stated}`, async () => {
      await seedSeller("CZ12345678");
      await setClient({ taxId: "87654321", vatId: "CZ87654321" });
      await seedVatRateChange();
      const first = await seedEntry("2026-09-02");
      const later = await seedEntry("2026-09-03");

      const id = createdId(
        await create({
          timeEntryIds: [first],
          invoiceDate: "2026-10-05",
          taxableSupplyDate,
        }),
      );
      expect(
        await addEntries.handler(
          context(
            addEntries.handler,
            { timeEntryIds: [later] },
            { params: { invoiceId: id } },
          ),
        ),
      ).toHaveProperty("totalAmount");

      const invoice = await readInvoice(id);
      expect(invoice.taxableSupplyDate).toBe(stored);
      expect(invoice.lines.map((line) => line.vatRateBps)).toEqual([
        vatRateBps,
        vatRateBps,
      ]);
    });
  }

  test("work is not added while the draft's VAT payer has no rate in force", async () => {
    await seedSeller("CZ12345678");
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    await seedVatRates();
    const id = createdId(await create({ taxableSupplyDate: "2026-09-02" }));
    await db
      .update(invoices)
      .set({ taxableSupplyDate: "2019-01-01" })
      .where(eq(invoices.id, id));
    const entry = await seedEntry("2026-09-02");

    expect(
      await addEntries.handler(
        context(
          addEntries.handler,
          { timeEntryIds: [entry] },
          { params: { invoiceId: id } },
        ),
      ),
    ).toMatchObject({ code: 409, response: { code: "vat_rate_missing" } });
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: entry } } }),
    ).toMatchObject({
      status: "approved",
      invoiceId: null,
    });
  });
});

describe("the VAT of a draft's lines", () => {
  const update = async (id: SafeId<"invoice">, body: Record<string, unknown>) =>
    await updateInvoice.handler(
      context(updateInvoice.handler, body, { params: { invoiceId: id } }),
    );
  const finalize = async (id: SafeId<"invoice">) =>
    await transitionInvoice.handler(
      context(
        transitionInvoice.handler,
        { action: "finalize" },
        { params: { invoiceId: id } },
      ),
    );
  /** A line that states its VAT, or leaves it to the invoice. */
  const addLine = async (id: SafeId<"invoice">, vatRateBps?: number) =>
    await createLine.handler(
      context(
        createLine.handler,
        {
          source: {
            type: "manual",
            description: "Consultation",
            quantity: "1",
            unitPriceMinor: 100_000,
          },
          ...(vatRateBps === undefined
            ? {}
            : { vatRateBps, vatTreatment: "domestic_vat" }),
        },
        { params: { invoiceId: id } },
      ),
    );
  const rates = async (id: SafeId<"invoice">) =>
    (await readInvoice(id)).lines.map((line) => [
      line.vatTreatment,
      line.vatRateBps,
    ]);
  const seedSeries = async () => {
    const id = createSafeId<"numberSeries">();
    seriesIds.push(id);
    await db.insert(numberSeries).values({
      id,
      organizationId: ids.orgA,
      name: "Invoices",
      documentType: "invoice",
      pattern: "DV-{SEQ}",
      padding: 3,
      isDefault: true,
    });
  };

  test("a draft started without a seller takes the VAT of the seller it is given", async () => {
    await seedVatRates();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-02")] }),
    );
    expect(await addLine(id)).toHaveProperty("id");
    expect(await addLine(id, 1200)).toHaveProperty("id");
    expect(await addLine(id, 0)).toHaveProperty("id");
    expect(await rates(id)).toEqual([
      ["domestic_vat", 0],
      ["domestic_vat", 0],
      ["domestic_vat", 1200],
      ["domestic_vat", 0],
    ]);

    const seller = await seedSeller("CZ12345678");
    expect(await update(id, { sellerProfileId: seller })).toEqual({ id });

    // A stated rate stays, also 0 %; the others follow the seller.
    const followed = [
      ["domestic_vat", 2100],
      ["domestic_vat", 2100],
      ["domestic_vat", 1200],
      ["domestic_vat", 0],
    ] satisfies Awaited<ReturnType<typeof rates>>;
    expect(await rates(id)).toEqual(followed);
    // Net 3,750.00 + 3 x 1,000.00; VAT 787.50 + 210.00 + 120.00 + 0.
    expect(await readInvoice(id)).toMatchObject({
      netAmount: 675_000,
      vatAmount: 111_750,
      totalAmount: 786_750,
    });
    await seedSeries();
    expect(await finalize(id)).toEqual({ id });
    expect(await rates(id)).toEqual(followed);
  });

  test("the lines follow every later change of seller, buyer and date", async () => {
    const payer = await seedSeller("CZ12345678");
    // An organization has one default seller.
    await db
      .update(sellerProfiles)
      .set({ isDefault: false })
      .where(eq(sellerProfiles.id, payer));
    const nonPayer = await seedSeller(null);
    await seedVatRateChange();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const id = createdId(
      await create({
        sellerProfileId: payer,
        taxableSupplyDate: "2026-09-02",
        timeEntryIds: [await seedEntry("2026-09-02")],
      }),
    );
    for (const [body, expected] of [
      [{ taxableSupplyDate: "2026-09-25" }, ["domestic_vat", 2300]],
      [
        { buyerVatId: "DE123456789", buyerCountry: "DE" },
        ["reverse_charge", 0],
      ],
      [{ buyerVatId: null, buyerCountry: "CZ" }, ["domestic_vat", 2300]],
      [{ sellerProfileId: nonPayer }, ["not_vat_payer", 0]],
      [{ sellerProfileId: null }, ["domestic_vat", 0]],
      [{ sellerProfileId: payer }, ["domestic_vat", 2300]],
      [{ notes: "Thank you" }, ["domestic_vat", 2300]],
    ] as const) {
      // db-await-in-loop: each step changes the draft the previous one left
      expect(await update(id, body)).toEqual({ id });
      expect(await rates(id)).toEqual([[...expected]]);
    }
  });

  const refusedAsOutdated = {
    code: 409,
    response: {
      code: "invoice_line_vat_outdated",
      issues: [expect.objectContaining({ path: "lines.vat" })],
    },
  };

  test("a refused draft is issued once its VAT is recalculated, also for an archived seller", async () => {
    await seedVatRates();
    await seedSeries();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const seller = await seedSeller("CZ12345678", false);
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-02")] }),
    );
    expect(await rates(id)).toEqual([["not_vat_payer", 0]]);
    await db
      .update(sellerProfiles)
      .set({
        vatPayer: true,
        archivedAt: new Date(clock.now()),
        isDefault: false,
      })
      .where(eq(sellerProfiles.id, seller));

    expect(await finalize(id)).toMatchObject(refusedAsOutdated);
    expect(await update(id, { recalculateVat: true })).toEqual({ id });
    expect(await readInvoice(id)).toMatchObject({
      status: "draft",
      sellerProfileId: seller,
      netAmount: 375_000,
      vatAmount: 78_750,
      totalAmount: 453_750,
    });
    expect(await finalize(id)).toEqual({ id });
    expect(await rates(id)).toEqual([["domestic_vat", 2100]]);
  });

  test("a line changed to a rate keeps it through a recalculation", async () => {
    await seedVatRates();
    await seedSeller("CZ12345678");
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-02")] }),
    );
    const line =
      (await readInvoice(id)).lines.at(0) ?? panic("The draft has one line");
    for (const vatRateBps of [0, 2100]) {
      expect(
        // db-await-in-loop: each step changes the line the previous one left
        await updateLine.handler(
          context(
            updateLine.handler,
            { vatRateBps },
            { params: { invoiceId: id, lineId: line.id } },
          ),
        ),
      ).toHaveProperty("id");
      expect(await update(id, { recalculateVat: true })).toEqual({ id });
      expect(await rates(id)).toEqual([["domestic_vat", vatRateBps]]);
    }
    // Stated for the line, so a change of seller leaves it too.
    expect(await update(id, { sellerProfileId: null })).toEqual({ id });
    expect(await rates(id)).toEqual([["domestic_vat", 2100]]);
  });

  test("entries that never had a line are billed at the VAT a recalculation decides, not issued at 0 %", async () => {
    await seedVatRates();
    await seedSeries();
    await seedSeller("CZ12345678");
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const id = createdId(await create({ taxableSupplyDate: "2026-09-02" }));
    // As stored before invoices had lines.
    const entry = await seedEntry("2026-09-02");
    await db
      .update(timeEntries)
      .set({ invoiceId: id, status: "billed" })
      .where(eq(timeEntries.id, entry));
    await db
      .update(invoices)
      .set({
        netAmount: null,
        vatAmount: null,
        totalAmount: cents(375_000),
      })
      .where(eq(invoices.id, id));

    expect(await finalize(id)).toMatchObject(refusedAsOutdated);
    expect(await readInvoice(id)).toMatchObject({ status: "draft", lines: [] });

    expect(await update(id, { recalculateVat: true })).toEqual({ id });
    expect(await rates(id)).toEqual([["domestic_vat", 2100]]);
    expect(await readInvoice(id)).toMatchObject({ totalAmount: 453_750 });
    expect(await finalize(id)).toEqual({ id });
  });

  test.each([
    { stored: 0, recalculated: 2100 },
    { stored: 1200, recalculated: 1200 },
  ])(
    "a line stored at $stored bps before its basis was recorded becomes $recalculated bps",
    async ({ stored, recalculated }) => {
      await seedVatRates();
      await seedSeller("CZ12345678");
      await setClient({ taxId: "87654321", vatId: "CZ87654321" });
      const id = createdId(await create({}));
      expect(await addLine(id, stored)).toHaveProperty("id");
      await db
        .update(invoiceLines)
        .set({ vatBasis: null })
        .where(eq(invoiceLines.invoiceId, id));
      expect(await update(id, { recalculateVat: true })).toEqual({ id });
      expect(await rates(id)).toEqual([["domestic_vat", recalculated]]);
    },
  );

  test("the invoice date decides the VAT of a draft without a supply date", async () => {
    await seedVatRateChange();
    await seedSeller("CZ12345678");
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-02")] }),
    );
    expect(await update(id, { taxableSupplyDate: null })).toEqual({ id });
    expect(await rates(id)).toEqual([["domestic_vat", 2300]]);
    expect(await update(id, { invoiceDate: "2026-09-10" })).toEqual({ id });
    expect(await rates(id)).toEqual([["domestic_vat", 2100]]);
  });

  test("without a rate in force only a line that states its VAT can be issued", async () => {
    await seedSeries();
    await setClient({ taxId: "87654321", vatId: "CZ87654321" });
    const id = createdId(await create({ taxableSupplyDate: "2026-09-02" }));
    const sellerProfileId = await seedSeller("CZ12345678");
    expect(await update(id, { sellerProfileId })).toEqual({ id });
    expect(await addLine(id)).toMatchObject({
      code: 409,
      response: { code: "vat_rate_missing" },
    });
    expect(await addLine(id, 0)).toHaveProperty("id");
    expect(await finalize(id)).toEqual({ id });
    expect(await rates(id)).toEqual([["domestic_vat", 0]]);
  });

  test("a seller without a rate in force is refused while lines follow it", async () => {
    const id = createdId(
      await create({ timeEntryIds: [await seedEntry("2026-09-02")] }),
    );
    const seller = await seedSeller("CZ12345678");
    expect(await update(id, { sellerProfileId: seller })).toMatchObject({
      code: 409,
      response: { code: "vat_rate_missing" },
    });
    expect(await readInvoice(id)).toMatchObject({ sellerProfileId: null });
  });
});
