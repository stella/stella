import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { user as authUser } from "@/api/db/auth-schema";
import type { OnlineMigrationConnection } from "@/api/db/online-migration-connection";
import {
  featureEnrolments,
  INVOICE_STATUS,
  invoices,
  sellerProfiles,
  settlementAccounts,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import transitionInvoice from "@/api/handlers/invoices/transition";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  layOutInvoiceDocument,
  loadedInvoiceLedger,
  loadInvoiceDocument,
} from "@/api/lib/billing/invoice-pdf/document";
import { SELLER_SETTLEMENT_ACCOUNTS_BACKFILL } from "@/api/lib/billing/settlement-account-backfill";
import { readEffectiveInvoiceSettlement } from "@/api/lib/billing/settlement-accounts";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
} from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const compareCurrencyCode = (
  left: { currency: string },
  right: { currency: string },
) => {
  if (left.currency < right.currency) {
    return -1;
  }
  if (left.currency > right.currency) {
    return 1;
  }
  return 0;
};

describe.skipIf(!runPostgresTests)(
  "settlement account multi-currency and CZ/SK domestic backfill on Postgres",
  () => {
    let testDb: TestDatabase;
    let ids: TestIds;
    let databaseUrl: string;
    const seededInvoiceIds: SafeId<"invoice">[] = [];
    const seededSellerIds: SafeId<"sellerProfile">[] = [];

    const withMigrationConnection = async <T>(
      fn: (connection: OnlineMigrationConnection) => Promise<T>,
    ): Promise<T> =>
      withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const client = openClient({ max: 1 });
        const reserved = await client.sql.reserve();
        const connection: OnlineMigrationConnection = {
          execute: async (query, params = []) => {
            await reserved.unsafe(query, [...params]);
          },
          query: async (query, params = []) => {
            const rows: unknown = await reserved.unsafe(query, [...params]);
            if (!Array.isArray(rows)) {
              return [];
            }
            const list: unknown[] = [];
            for (const row of rows) {
              list.push(row);
            }
            return list;
          },
          release: async () => {
            await reserved.release();
          },
        };
        try {
          return await fn(connection);
        } finally {
          await connection.release();
        }
      });

    const createTransitionContext = (invoiceId: SafeId<"invoice">) => {
      const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
      const safeDb = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
      const auditEvents: AuditEvent[] = [];
      const recordAuditEvent: Parameters<
        typeof transitionInvoice.handler
      >[0]["recordAuditEvent"] = async (_tx, events) => {
        if (Array.isArray(events)) {
          auditEvents.push(...events);
          return;
        }
        auditEvents.push(events);
      };
      return {
        getActiveWorkspaceIds: async () => [ids.wsA1],
        getAccessibleWorkspaces: async () => [
          { id: ids.wsA1, status: "active" },
        ],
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
      };
    };

    beforeAll(async () => {
      const fixture = await getRlsFixture();
      testDb = fixture.testDb;
      ids = fixture.ids;
      const url = process.env["DATABASE_URL"];
      if (!url) {
        panic("DATABASE_URL is required for Postgres tests");
      }
      databaseUrl = url;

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

    test("backfills missing EUR currency when CZK default already exists and enables finalizing EUR draft with same IBAN", async () => {
      const sellerProfileId = createSafeId<"sellerProfile">();
      seededSellerIds.push(sellerProfileId);
      const iban = "CZ6508000000192000145399";
      const accountNumber = "19-2000145399/0800";

      await testDb.insert(sellerProfiles).values({
        id: sellerProfileId,
        organizationId: ids.orgA,
        legalName: "Prague Counsel s.r.o.",
        ...ISSUABLE_SELLER_PARTICULARS,
        country: "CZ",
        defaultCurrency: "CZK",
        iban,
        bic: "GIBACZPX",
        accountNumber,
      });

      // Seller already has their CZK default settlement account.
      await testDb.insert(settlementAccounts).values({
        organizationId: ids.orgA,
        sellerProfileId,
        label: "Existing CZK account",
        currency: "CZK",
        scheme: "iban",
        iban,
        bic: "GIBACZPX",
        accountNumber,
        isDefault: true,
      });

      // Seed both an issued EUR invoice and an unissued EUR draft.
      const eurIssuedId = createSafeId<"invoice">();
      const eurDraftId = createSafeId<"invoice">();
      seededInvoiceIds.push(eurIssuedId, eurDraftId);
      await testDb.insert(invoices).values([
        {
          id: eurIssuedId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          sellerProfileId,
          invoiceNumber: `MC-ISS-${eurIssuedId.slice(-6)}`,
          invoiceDate: "2026-06-20",
          currency: "EUR",
          language: "en",
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date("2026-06-20T10:00:00Z"),
          totalAmount: cents(15_000),
          ...ISSUABLE_BUYER_PARTICULARS,
        },
        {
          id: eurDraftId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          sellerProfileId,
          invoiceNumber: `MC-DRF-${eurDraftId.slice(-6)}`,
          invoiceDate: "2026-06-22",
          currency: "EUR",
          language: "en",
          status: INVOICE_STATUS.DRAFT,
          totalAmount: cents(10_000),
          ...ISSUABLE_BUYER_PARTICULARS,
        },
      ]);

      const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);

      // Before backfill: EUR draft resolves no bank details and draft layout warns.
      const beforeLayout = await scopedDb(async (tx) => {
        const loaded = await loadInvoiceDocument(testTransaction(tx), {
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          invoiceId: eurDraftId,
        });
        if (!loaded) {
          return panic("Expected loaded EUR draft");
        }
        const effective = await readEffectiveInvoiceSettlement(
          testTransaction(tx),
          loaded.invoice,
          loaded.seller,
        );
        const template = layOutInvoiceDocument(
          loaded,
          loadedInvoiceLedger(loaded),
        ).unwrap();
        return { effective, template };
      });
      expect(beforeLayout.effective.settlementIban).toBeNull();
      expect(beforeLayout.template.payment?.status).toBe("due");
      if (beforeLayout.template.payment?.status === "due") {
        expect(beforeLayout.template.payment.missingBankDetailsNotice).toBe(
          "Bank details are missing for EUR.",
        );
      }

      // Run online backfill and verify idempotency.
      await withMigrationConnection(async (connection) => {
        expect(
          (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
            .type,
        ).toBe("incomplete");
        expect(
          await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
        ).toEqual({ type: "complete" });
        expect(
          (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
            .type,
        ).toBe("complete");
        // Second run is a strict no-op.
        expect(
          await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
        ).toEqual({ type: "complete" });
      });

      // Both CZK (original) and EUR (backfilled) defaults now exist with the same IBAN.
      const accounts = await testDb
        .select({
          currency: settlementAccounts.currency,
          label: settlementAccounts.label,
          iban: settlementAccounts.iban,
          isDefault: settlementAccounts.isDefault,
        })
        .from(settlementAccounts)
        .where(eq(settlementAccounts.sellerProfileId, sellerProfileId));
      expect(accounts.toSorted(compareCurrencyCode)).toEqual([
        {
          currency: "CZK",
          label: "Existing CZK account",
          iban,
          isDefault: true,
        },
        {
          currency: "EUR",
          label: "Operating account",
          iban,
          isDefault: true,
        },
      ]);

      // After backfill: EUR draft layout resolves IBAN without missing-bank notice.
      const afterLayout = await scopedDb(async (tx) => {
        const loaded = await loadInvoiceDocument(testTransaction(tx), {
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          invoiceId: eurDraftId,
        });
        if (!loaded) {
          return panic("Expected loaded EUR draft after backfill");
        }
        return layOutInvoiceDocument(
          loaded,
          loadedInvoiceLedger(loaded),
        ).unwrap();
      });
      expect(afterLayout.payment?.status).toBe("due");
      if (afterLayout.payment?.status === "due") {
        expect(afterLayout.payment.missingBankDetailsNotice).toBeUndefined();
      }

      // Finalizing the EUR draft succeeds and snapshots the same IBAN.
      const transitioned = await transitionInvoice.handler(
        asTestRaw<Parameters<typeof transitionInvoice.handler>[0]>({
          ...createTransitionContext(eurDraftId),
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          body: { action: "finalize" },
        }),
      );
      expect(transitioned).toEqual({ id: eurDraftId });

      const [finalized] = await testDb
        .select({
          status: invoices.status,
          settlementScheme: invoices.settlementScheme,
          settlementIban: invoices.settlementIban,
          settlementAccountNumber: invoices.settlementAccountNumber,
        })
        .from(invoices)
        .where(eq(invoices.id, eurDraftId));
      expect(finalized).toEqual({
        status: INVOICE_STATUS.FINALIZED,
        settlementScheme: "iban",
        settlementIban: iban,
        settlementAccountNumber: accountNumber,
      });
    });

    test("converts CZ domestic-only seller account without IBAN across all seller currencies", async () => {
      const sellerProfileId = createSafeId<"sellerProfile">();
      seededSellerIds.push(sellerProfileId);
      const domestic = "2970297/0100";
      const expectedIban = "CZ3301000000000002970297";

      await testDb.insert(sellerProfiles).values({
        id: sellerProfileId,
        organizationId: ids.orgA,
        legalName: "Brno Domestic Counsel s.r.o.",
        ...ISSUABLE_SELLER_PARTICULARS,
        country: "CZ",
        defaultCurrency: "CZK",
        iban: null,
        bic: "KOMBCZPP",
        accountNumber: domestic,
      });

      const eurDraftId = createSafeId<"invoice">();
      seededInvoiceIds.push(eurDraftId);
      await testDb.insert(invoices).values({
        id: eurDraftId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        sellerProfileId,
        invoiceNumber: `DOM-DRF-${eurDraftId.slice(-6)}`,
        invoiceDate: "2026-06-22",
        currency: "EUR",
        language: "cs",
        status: INVOICE_STATUS.DRAFT,
        totalAmount: cents(10_000),
        ...ISSUABLE_BUYER_PARTICULARS,
      });

      await withMigrationConnection(async (connection) => {
        expect(
          await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
        ).toEqual({ type: "complete" });
      });

      const accounts = await testDb
        .select({
          currency: settlementAccounts.currency,
          scheme: settlementAccounts.scheme,
          iban: settlementAccounts.iban,
          accountNumber: settlementAccounts.accountNumber,
          isDefault: settlementAccounts.isDefault,
        })
        .from(settlementAccounts)
        .where(eq(settlementAccounts.sellerProfileId, sellerProfileId));
      expect(accounts.toSorted(compareCurrencyCode)).toEqual([
        {
          currency: "CZK",
          scheme: "iban",
          iban: expectedIban,
          accountNumber: domestic,
          isDefault: true,
        },
        {
          currency: "EUR",
          scheme: "iban",
          iban: expectedIban,
          accountNumber: domestic,
          isDefault: true,
        },
      ]);
    });
  },
);
