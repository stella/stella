import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import { INVOICE_REPORT_SCHEMA } from "@stll/api-contract/invoice-report";
import { ZipArchive } from "@stll/docx-core/zip";

import { member, user as authUser } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  invoiceSends,
  sellerProfiles,
} from "@/api/db/schema";
import {
  createSafeDb,
  createScopedDb,
  createTenantlessDb,
} from "@/api/db/scoped";
import { buildLinkedEInvoice } from "@/api/handlers/invoice-links/e-invoice";
import { prepareLinkedInvoiceFile } from "@/api/handlers/invoice-links/file-preparation";
import exportMonthly from "@/api/handlers/invoice-reports/monthly/export";
import previewMonthly from "@/api/handlers/invoice-reports/monthly/get";
import archiveSettlementAccount from "@/api/handlers/seller-profiles/accounts/archive";
import createSettlementAccount from "@/api/handlers/seller-profiles/accounts/create";
import setDefaultSettlementAccount from "@/api/handlers/seller-profiles/accounts/default/update";
import updateSettlementAccount from "@/api/handlers/seller-profiles/accounts/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  createInvoiceLinkToken,
  hashInvoiceLinkToken,
  resolveInvoiceLink,
} from "@/api/lib/billing/invoice-links";
import { renderInvoiceWithTypst } from "@/api/lib/billing/invoice-pdf/typst/render-typst";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { TokenScopedDatabase } from "@/api/lib/root-scoped-db";
import { brandPersistedSettlementAccountId } from "@/api/lib/safe-id-boundaries";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
} from "@/api/tests/helpers/issuing-seller";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import exportInvoices from "./export";
import exportInvoicePdf from "./pdf/export";
import transitionInvoice from "./transition";
import updateInvoice from "./update";

type TransitionCtx = Parameters<typeof transitionInvoice.handler>[0];
type UpdateInvoiceCtx = Parameters<typeof updateInvoice.handler>[0];

const expectCreatedAccountId = (
  result: unknown,
): SafeId<"settlementAccount"> => {
  if (
    typeof result !== "object" ||
    result === null ||
    !("id" in result) ||
    typeof result.id !== "string"
  ) {
    throw new TypeError("Expected created settlement account id");
  }
  return brandPersistedSettlementAccountId(result.id);
};

let testDb: TestDatabase;
let ids: TestIds;

const seededInvoiceIds: SafeId<"invoice">[] = [];
const seededSellerIds: SafeId<"sellerProfile">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;

  await testDb
    .update(member)
    .set({ billingAccess: true })
    .where(eq(member.id, ids.memberA1org));
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1, ids.userAdmin]));
  await testDb
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      },
      {
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
});

afterAll(async () => {
  try {
    await testDb
      .update(member)
      .set({ billingAccess: false })
      .where(eq(member.id, ids.memberA1org));
    if (seededInvoiceIds.length > 0) {
      await testDb
        .delete(invoices)
        .where(inArray(invoices.id, seededInvoiceIds));
    }
    if (seededSellerIds.length > 0) {
      await testDb
        .delete(sellerProfiles)
        .where(inArray(sellerProfiles.id, seededSellerIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

const createInvoiceContext = (invoiceId: SafeId<"invoice">) => {
  const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  const safeDb = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  const auditEvents: AuditEvent[] = [];
  const recordAuditEvent: TransitionCtx["recordAuditEvent"] = async (
    _tx,
    events,
  ) => {
    if (Array.isArray(events)) {
      auditEvents.push(...events);
      return;
    }
    auditEvents.push(events);
  };
  return {
    auditEvents,
    base: {
      getActiveWorkspaceIds: async () => [ids.wsA1],
      getAccessibleWorkspaces: async () => [{ id: ids.wsA1, status: "active" }],
      getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
      createAuditRecorder: () => recordAuditEvent,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      params: { workspaceId: ids.wsA1, invoiceId },
      recordAuditEvent,
      request: new Request(`https://example.test/workspaces/${ids.wsA1}`),
      safeDb,
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    },
  };
};

const createRootContext = (route: ApiRoutePath) => {
  const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userAdmin);
  const safeDb = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userAdmin);
  const auditEvents: AuditEvent[] = [];
  const recordAuditEvent: TransitionCtx["recordAuditEvent"] = async (
    _tx,
    events,
  ) => {
    if (Array.isArray(events)) {
      auditEvents.push(...events);
      return;
    }
    auditEvents.push(events);
  };
  return {
    auditEvents,
    base: {
      createAuditRecorder: () => recordAuditEvent,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      recordAuditEvent,
      request: new Request(`https://example.test${route}`),
      route,
      safeDb,
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
    },
  };
};

const seedSeller = async (defaultCurrency = "EUR") => {
  const sellerProfileId = createSafeId<"sellerProfile">();
  seededSellerIds.push(sellerProfileId);
  await testDb.insert(sellerProfiles).values({
    id: sellerProfileId,
    organizationId: ids.orgA,
    legalName: "Snapshot Counsel s.r.o.",
    ...ISSUABLE_SELLER_PARTICULARS,
    country: "SK",
    defaultCurrency,
  });
  return sellerProfileId;
};

const seedDraftInvoice = async ({
  sellerProfileId,
  currency = "EUR",
  settlementAccountId = null,
}: {
  sellerProfileId: SafeId<"sellerProfile">;
  currency?: string;
  settlementAccountId?: SafeId<"settlementAccount"> | null;
}) => {
  const invoiceId = createSafeId<"invoice">();
  seededInvoiceIds.push(invoiceId);
  await testDb.insert(invoices).values({
    id: invoiceId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    sellerProfileId,
    settlementAccountId,
    invoiceNumber: `SNAP-${invoiceId.slice(-6)}`,
    invoiceDate: "2026-06-22",
    dueDate: "2026-07-06",
    language: "en",
    currency,
    status: INVOICE_STATUS.DRAFT,
    netAmount: cents(10_000),
    totalAmount: cents(10_000),
    ...ISSUABLE_BUYER_PARTICULARS,
  });
  return invoiceId;
};

const ISSUED_COORDINATES = {
  iban: "DE89370400440532013000",
  bic: "COBADEFFXXX",
  bankName: "Rosenwerder Bank",
};
const EDITED_COORDINATES = {
  iban: "FR1420041010050500013M02606",
  bic: "BNPAFRPPXXX",
  bankName: "Vallombre Banque",
};
const REPLACEMENT_IBAN = "NL91ABNA0417164300";

const expectExportCoordinates = async (
  invoiceId: SafeId<"invoice">,
  token: string,
) => {
  const { base: invoiceContext } = createInvoiceContext(invoiceId);
  const base = {
    ...invoiceContext,
    memberRole: sessionMemberRole("member", true),
  };
  const store = startFakeS3();
  const addedObject = async (run: () => Promise<unknown>) => {
    const before = new Set(store.objects.keys());
    expect(await run()).toMatchObject({ downloadUrl: expect.any(String) });
    const objects = [...store.objects].filter(([key]) => !before.has(key));
    expect(objects).toHaveLength(1);
    const object = objects.at(0)?.[1];
    if (!object) {
      throw new TypeError("Expected one stored export");
    }
    return object.bytes;
  };
  try {
    const normalPdf = await addedObject(
      async () =>
        await exportInvoicePdf.handler(
          asTestRaw<Parameters<typeof exportInvoicePdf.handler>[0]>({
            ...base,
            query: {},
            body: {},
            route: "/v1/invoices/:workspaceId/:invoiceId/pdf",
          }),
        ),
    );
    const query = { month: "2026-06", basis: "issue" } as const;
    const preview = v.parse(
      INVOICE_REPORT_SCHEMA,
      await previewMonthly.handler(
        asTestRaw<Parameters<typeof previewMonthly.handler>[0]>({
          ...base,
          query,
          route: "/v1/invoice-reports/monthly",
        }),
      ),
    );
    const archive = await ZipArchive.read(
      await addedObject(
        async () =>
          await exportMonthly.handler(
            asTestRaw<Parameters<typeof exportMonthly.handler>[0]>({
              ...base,
              body: { ...query, revision: preview.revision, format: "none" },
              route: "/v1/invoice-reports/monthly/export",
            }),
          ),
      ),
    );
    const pdfEntries = archive
      .entries()
      .filter(({ path }) => path.endsWith(".pdf"));
    expect(pdfEntries).toHaveLength(1);
    const monthlyPdf = await pdfEntries.at(0)?.bytes();
    if (!monthlyPdf) {
      throw new TypeError("Expected the monthly invoice PDF");
    }
    const ubl = new TextDecoder().decode(
      await addedObject(
        async () =>
          await exportInvoices.handler(
            asTestRaw<Parameters<typeof exportInvoices.handler>[0]>({
              ...base,
              body: { format: "ubl", invoiceIds: [invoiceId] },
              route: "/v1/invoices/:workspaceId/export",
            }),
          ),
      ),
    );
    const paymentMeans = /<cac:PaymentMeans>[\s\S]*?<\/cac:PaymentMeans>/u
      .exec(ubl)
      ?.at(0);
    expect(paymentMeans).toContain(
      `<cbc:ID>${ISSUED_COORDINATES.iban}</cbc:ID>`,
    );
    expect(paymentMeans).toContain(
      `<cbc:ID>${ISSUED_COORDINATES.bic}</cbc:ID>`,
    );

    expect(paymentMeans).toContain(
      `<cbc:Name>${ISSUED_COORDINATES.bankName}</cbc:Name>`,
    );

    const database = {
      scoped: ({
        organizationId,
        userId,
        workspaceIds,
      }: Parameters<TokenScopedDatabase["scoped"]>[0]) =>
        driverScopedDb(
          createScopedDb(testDb, workspaceIds, organizationId, userId),
        ),
      tenantless: driverScopedDb(createTenantlessDb(testDb)),
    };
    const scope = await resolveInvoiceLink(database, token);
    if (!scope) {
      throw new TypeError("Expected the invoice link to resolve");
    }
    const publicFile = await prepareLinkedInvoiceFile({
      caller: {
        ...scope,
        scopedDb: database.scoped({
          organizationId: scope.organizationId,
          userId: null,
          workspaceIds: [],
        }),
      },
      file: "pdf",
      buildEInvoice: buildLinkedEInvoice,
      renderInvoice: renderInvoiceWithTypst,
    });
    if (publicFile === null || publicFile.isErr()) {
      throw new TypeError("Expected the linked invoice PDF");
    }
    for (const [surface, pdf] of [
      ["invoice PDF", normalPdf],
      ["monthly PDF", monthlyPdf],
      ["linked PDF", publicFile.value.body],
    ] as const) {
      const printed = (await inspectPdfPages(pdf))
        .map(({ text }) => text)
        .join("\n");
      const compact = printed.replace(/\s/gu, "");
      expect(compact, surface).toContain(ISSUED_COORDINATES.iban);
      expect(printed, surface).toContain(ISSUED_COORDINATES.bic);
      expect(printed, surface).toContain(ISSUED_COORDINATES.bankName);
      expect(compact, surface).not.toContain(EDITED_COORDINATES.iban);
      expect(compact, surface).not.toContain(REPLACEMENT_IBAN);
    }
  } finally {
    store.stop();
  }
};

describe("invoice settlement account snapshotting workflow", () => {
  test("preserves issued settlement coordinates across export surfaces, account changes, and re-finalize", async () => {
    const sellerProfileId = await seedSeller("EUR");

    // 1. Create initial default EUR settlement account
    const rootCreate = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts",
    );
    const createdA = await createSettlementAccount.handler(
      asTestRaw<Parameters<typeof createSettlementAccount.handler>[0]>({
        ...rootCreate.base,
        params: { sellerProfileId },
        body: {
          scheme: "iban",
          label: "Primary EUR",
          currency: "EUR",
          ...ISSUED_COORDINATES,
        },
      }),
    );
    expect(createdA).toMatchObject({ isDefault: true });
    const accountAId = expectCreatedAccountId(createdA);

    // 2. Finalize draft invoice -> snapshots Primary EUR
    const invoiceId = await seedDraftInvoice({
      sellerProfileId,
      currency: "EUR",
    });
    await testDb.insert(invoiceLines).values({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      invoiceId,
      position: 0,
      source: INVOICE_LINE_SOURCE.MANUAL,
      description: "Contract review",
      quantity: "1",
      unitPrice: cents(10_000),
      netAmount: cents(10_000),
      vatAmount: cents(0),
      grossAmount: cents(10_000),
      vatTreatment: "not_vat_payer",
      vatRateBps: 0,
    });
    const ctx = createInvoiceContext(invoiceId);
    expect(
      await transitionInvoice.handler(
        asTestRaw<TransitionCtx>({
          ...ctx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "finalize" },
        }),
      ),
    ).toEqual({ id: invoiceId });

    const afterFirstFinalize = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
    });
    expect(afterFirstFinalize).toMatchObject({
      settlementAccountId: accountAId,
      settlementScheme: "iban",
      settlementIban: "DE89370400440532013000",
      settlementBic: "COBADEFFXXX",
      settlementBankName: ISSUED_COORDINATES.bankName,
    });
    expect(afterFirstFinalize?.settlementSnapshottedAt).not.toBeNull();

    const token = createInvoiceLinkToken();
    const sendId = createSafeId<"invoiceSend">();
    await testDb.insert(invoiceSends).values({
      id: sendId,
      organizationId: ids.orgA,
      invoiceId,
      sentByUserId: ids.userA1,
      recipients: ["billing@recipient.example"],
      language: "en",
      replyTo: "billing@issuer.example",
      tokenHash: hashInvoiceLinkToken(token),
      deliveryStatus: "pending",
    });
    await testDb
      .update(invoiceSends)
      .set({ deliveryStatus: "delivered" })
      .where(eq(invoiceSends.id, sendId));
    await expectExportCoordinates(invoiceId, token);

    // 3. Edit Primary EUR coordinates and replace the default EUR account.
    const rootUpdate = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId",
    );
    expect(
      await updateSettlementAccount.handler(
        asTestRaw<Parameters<typeof updateSettlementAccount.handler>[0]>({
          ...rootUpdate.base,
          params: { sellerProfileId, settlementAccountId: accountAId },
          body: {
            ...EDITED_COORDINATES,
          },
        }),
      ),
    ).toEqual({ id: accountAId });

    const createdB = await createSettlementAccount.handler(
      asTestRaw<Parameters<typeof createSettlementAccount.handler>[0]>({
        ...rootCreate.base,
        params: { sellerProfileId },
        body: {
          scheme: "iban",
          label: "New Default EUR",
          currency: "EUR",
          iban: REPLACEMENT_IBAN,
          bic: "ABNANL2A",
          bankName: "Rietdam Bank",
        },
      }),
    );
    const accountBId = expectCreatedAccountId(createdB);

    const rootDefault = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/default",
    );
    expect(
      await setDefaultSettlementAccount.handler(
        asTestRaw<Parameters<typeof setDefaultSettlementAccount.handler>[0]>({
          ...rootDefault.base,
          params: { sellerProfileId, settlementAccountId: accountBId },
        }),
      ),
    ).toEqual({ id: accountBId, isDefault: true });

    const rootArchive = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/archive",
    );
    expect(
      await archiveSettlementAccount.handler(
        asTestRaw<Parameters<typeof archiveSettlementAccount.handler>[0]>({
          ...rootArchive.base,
          params: { sellerProfileId, settlementAccountId: accountAId },
        }),
      ),
    ).toEqual({ id: accountAId, archived: true });
    await expectExportCoordinates(invoiceId, token);

    // 4. Revert to draft and re-finalize -> original snapshot MUST be preserved
    expect(
      await transitionInvoice.handler(
        asTestRaw<TransitionCtx>({
          ...ctx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "revert_to_draft" },
        }),
      ),
    ).toEqual({ id: invoiceId });

    expect(
      await transitionInvoice.handler(
        asTestRaw<TransitionCtx>({
          ...ctx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "finalize" },
        }),
      ),
    ).toEqual({ id: invoiceId });

    const afterRefinalize = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
    });
    expect(afterRefinalize).toMatchObject({
      settlementAccountId: accountAId,
      settlementScheme: "iban",
      settlementIban: "DE89370400440532013000",
      settlementBic: "COBADEFFXXX",
      settlementBankName: ISSUED_COORDINATES.bankName,
    });
    expect(afterRefinalize?.settlementSnapshottedAt).toEqual(
      afterFirstFinalize?.settlementSnapshottedAt,
    );
  });

  test("rejects currency mismatch on update, archived account at finalize, missing currency default, and cross-scheme account edits", async () => {
    const sellerProfileId = await seedSeller("EUR");
    const rootCreate = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts",
    );

    const eurCreated = await createSettlementAccount.handler(
      asTestRaw<Parameters<typeof createSettlementAccount.handler>[0]>({
        ...rootCreate.base,
        params: { sellerProfileId },
        body: {
          scheme: "iban",
          label: "EUR account",
          currency: "EUR",
          iban: "DE89 3704 0044 0532 0130 00",
        },
      }),
    );
    const eurAccountId = expectCreatedAccountId(eurCreated);

    // Cross-scheme edit rejected
    const rootUpdate = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId",
    );
    expect(
      await updateSettlementAccount.handler(
        asTestRaw<Parameters<typeof updateSettlementAccount.handler>[0]>({
          ...rootUpdate.base,
          params: { sellerProfileId, settlementAccountId: eurAccountId },
          body: { sortCode: "203253" },
        }),
      ),
    ).toMatchObject({
      code: 400,
      response: { code: "invalid_settlement_account" },
    });

    // Cross-currency selection rejected on invoices.update
    const usdInvoiceId = await seedDraftInvoice({
      sellerProfileId,
      currency: "USD",
    });
    const usdCtx = createInvoiceContext(usdInvoiceId);
    expect(
      await updateInvoice.handler(
        asTestRaw<UpdateInvoiceCtx>({
          ...usdCtx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId",
          body: { settlementAccountId: eurAccountId },
        }),
      ),
    ).toMatchObject({
      code: 400,
      response: { code: "settlement_account_currency_mismatch" },
    });

    // Finalizing USD invoice when seller has EUR account but no USD default is refused
    expect(
      await transitionInvoice.handler(
        asTestRaw<TransitionCtx>({
          ...usdCtx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "finalize" },
        }),
      ),
    ).toMatchObject({
      code: 409,
      response: { code: "settlement_account_not_found" },
    });

    // Archiving an explicitly selected account refuses finalize
    const eurInvoiceId = await seedDraftInvoice({
      sellerProfileId,
      currency: "EUR",
      settlementAccountId: eurAccountId,
    });
    const rootArchive = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/archive",
    );
    expect(
      await archiveSettlementAccount.handler(
        asTestRaw<Parameters<typeof archiveSettlementAccount.handler>[0]>({
          ...rootArchive.base,
          params: { sellerProfileId, settlementAccountId: eurAccountId },
        }),
      ),
    ).toEqual({ id: eurAccountId, archived: true });

    const eurCtx = createInvoiceContext(eurInvoiceId);
    expect(
      await transitionInvoice.handler(
        asTestRaw<TransitionCtx>({
          ...eurCtx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "finalize" },
        }),
      ),
    ).toMatchObject({
      code: 409,
      response: { code: "settlement_account_not_found" },
    });

    // Archiving the seller's only settlement account must NOT fall back to
    // legacy seller_profiles.iban when finalizing a draft without explicit selection.
    await testDb
      .update(sellerProfiles)
      .set({ iban: "NL91ABNA0417164300" })
      .where(eq(sellerProfiles.id, sellerProfileId));
    const defaultEurInvoiceId = await seedDraftInvoice({
      sellerProfileId,
      currency: "EUR",
      settlementAccountId: null,
    });
    const defaultEurCtx = createInvoiceContext(defaultEurInvoiceId);
    expect(
      await transitionInvoice.handler(
        asTestRaw<TransitionCtx>({
          ...defaultEurCtx.base,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "finalize" },
        }),
      ),
    ).toMatchObject({
      code: 409,
      response: { code: "settlement_account_not_found" },
    });
  });
});
