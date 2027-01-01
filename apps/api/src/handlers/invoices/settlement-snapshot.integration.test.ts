import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { user as authUser } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_STATUS,
  invoices,
  sellerProfiles,
  settlementAccounts,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import archiveSettlementAccount from "@/api/handlers/seller-profiles/accounts/archive";
import createSettlementAccount from "@/api/handlers/seller-profiles/accounts/create";
import setDefaultSettlementAccount from "@/api/handlers/seller-profiles/accounts/default/update";
import updateSettlementAccount from "@/api/handlers/seller-profiles/accounts/update";
import updateSellerProfile from "@/api/handlers/seller-profiles/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedSettlementAccountId } from "@/api/lib/safe-id-boundaries";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
} from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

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
    currency,
    status: INVOICE_STATUS.DRAFT,
    totalAmount: cents(10_000),
    ...ISSUABLE_BUYER_PARTICULARS,
  });
  return invoiceId;
};

describe("invoice settlement account snapshotting workflow", () => {
  test("preserves snapshotted coordinates across account edit, default change, revert, and re-finalize", async () => {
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
          iban: "DE89 3704 0044 0532 0130 00",
          bic: "COBADEFFXXX",
          bankName: "Commerzbank",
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
      settlementBankName: "Commerzbank",
    });
    expect(afterFirstFinalize?.settlementSnapshottedAt).not.toBeNull();

    // 3. Edit Primary EUR coordinates AND create a new default EUR account
    const rootUpdate = createRootContext(
      "/v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId",
    );
    expect(
      await updateSettlementAccount.handler(
        asTestRaw<Parameters<typeof updateSettlementAccount.handler>[0]>({
          ...rootUpdate.base,
          params: { sellerProfileId, settlementAccountId: accountAId },
          body: {
            iban: "FR14 2004 1010 0505 0001 3M02 606",
            bic: "BNPAFRPPXXX",
            bankName: "BNP Paribas",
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
          iban: "NL91 ABNA 0417 1643 00",
          bic: "ABNANL2A",
          bankName: "ABN AMRO",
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
      settlementBankName: "Commerzbank",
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

    // Updating legacy seller-profiles.iban syncs default settlement account
    const rootSellerUpdate = createRootContext(
      "/v1/seller-profiles/:sellerProfileId",
    );
    expect(
      await updateSellerProfile.handler(
        asTestRaw<Parameters<typeof updateSellerProfile.handler>[0]>({
          ...rootSellerUpdate.base,
          params: { sellerProfileId },
          body: { iban: "NL91 ABNA 0417 1643 00" },
        }),
      ),
    ).toEqual({ id: sellerProfileId });

    const syncedAccounts = await testDb
      .select({
        iban: settlementAccounts.iban,
        isDefault: settlementAccounts.isDefault,
        archivedAt: settlementAccounts.archivedAt,
      })
      .from(settlementAccounts)
      .where(eq(settlementAccounts.sellerProfileId, sellerProfileId));
    expect(
      syncedAccounts.some(
        (row) =>
          row.iban === "NL91ABNA0417164300" &&
          row.isDefault &&
          row.archivedAt === null,
      ),
    ).toBe(true);
  });
});
