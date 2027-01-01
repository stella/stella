import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import type { OnlineMigrationConnection } from "@/api/db/online-migration-connection";
import {
  featureEnrolments,
  INVOICE_STATUS,
  invoices,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  sellerProfiles,
  settlementAccounts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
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
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
} from "@/api/tests/helpers/issuing-seller";
import { deleteMatterBillingRecords } from "@/api/tests/helpers/matter-billing-cleanup";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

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

type BackfillFixture = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  asApp: <T>(run: (tx: Transaction) => Promise<T>) => Promise<T>;
  withOwnerConnection: <T>(
    run: (connection: OnlineMigrationConnection) => Promise<T>,
  ) => Promise<T>;
  finalizeInvoice: (
    invoiceId: SafeId<"invoice">,
  ) => ReturnType<typeof transitionInvoice.handler>;
};

const withBackfillFixture = async (
  run: (fixture: BackfillFixture) => Promise<void>,
) => {
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    panic("DATABASE_URL is required for Postgres tests");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient({ max: 1 });
    const ownerClient = openClient({ max: 1 });
    const organizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    const workspaceId = createSafeId<"workspace">();
    const createdAt = new Date("2026-06-01T00:00:00Z");

    try {
      await db.insert(user).values({
        id: userId,
        name: "Backfill test owner",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      await db.insert(organization).values({
        id: organizationId,
        name: "Settlement backfill test org",
        slug: organizationId,
        createdAt,
      });
      await db.insert(organizationAccessStates).values({
        organizationId,
        state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId,
        role: "owner",
        createdAt,
      });
      await db.insert(featureEnrolments).values({
        organizationId,
        userId,
        featureId: "time-billing",
      });
      await db.insert(workspaces).values({
        id: workspaceId,
        organizationId,
        name: "Settlement backfill matter",
        reference: workspaceId,
      });
      await db.insert(workspaceMembers).values({ workspaceId, userId });

      const rlsDb = markRlsDatabase(db);
      const scopedDb = createScopedDb(
        rlsDb,
        [workspaceId],
        organizationId,
        userId,
      );
      const safeDb = createSafeDb(rlsDb, [workspaceId], organizationId, userId);

      const withOwnerConnection = async <T>(
        fn: (connection: OnlineMigrationConnection) => Promise<T>,
      ): Promise<T> => {
        const reserved = await ownerClient.sql.reserve();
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
      };

      const finalizeInvoice = async (invoiceId: SafeId<"invoice">) => {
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
        return await transitionInvoice.handler(
          asTestRaw<Parameters<typeof transitionInvoice.handler>[0]>({
            getActiveWorkspaceIds: async () => [workspaceId],
            getAccessibleWorkspaces: async () => [
              { id: workspaceId, status: "active" },
            ],
            getWorkspaceAccess: async () => ({
              id: workspaceId,
              status: "active",
            }),
            createAuditRecorder: () => recordAuditEvent,
            memberRole: sessionMemberRole("owner"),
            getOrgAISettings: createTestOrgAISettingsGetter(),
            params: { workspaceId, invoiceId },
            recordAuditEvent,
            request: new Request(
              `https://example.test/workspaces/${workspaceId}`,
            ),
            safeDb,
            scopedDb,
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            workspaceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/transition",
            body: { action: "finalize" },
          }),
        );
      };

      await run({
        organizationId,
        workspaceId,
        userId,
        asApp: async (work) => await scopedDb(work),
        withOwnerConnection,
        finalizeInvoice,
      });
    } finally {
      await deleteMatterBillingRecords(db, { workspaceIds: [workspaceId] });
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    }
  });
};

describe.skipIf(!runPostgresTests)(
  "settlement account multi-currency and CZ/SK domestic backfill on Postgres",
  () => {
    test("seller with CZK default and EUR invoices gets two accounts (CZK and EUR)", async () => {
      await withBackfillFixture(
        async ({ organizationId, workspaceId, asApp, withOwnerConnection }) => {
          const sellerProfileId = createSafeId<"sellerProfile">();
          const iban = "CZ6508000000192000145399";
          const accountNumber = "19-2000145399/0800";

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values({
              id: sellerProfileId,
              organizationId,
              legalName: "CZK and EUR Counsel s.r.o.",
              ...ISSUABLE_SELLER_PARTICULARS,
              country: "CZ",
              defaultCurrency: "CZK",
              iban,
              bic: "GIBACZPX",
              accountNumber,
            });
            const eurInvoiceId = createSafeId<"invoice">();
            await tx.insert(invoices).values({
              id: eurInvoiceId,
              organizationId,
              workspaceId,
              sellerProfileId,
              invoiceNumber: `TWO-EUR-${eurInvoiceId.slice(-6)}`,
              invoiceDate: "2026-06-22",
              currency: "EUR",
              language: "en",
              status: INVOICE_STATUS.FINALIZED,
              finalizedAt: new Date("2026-06-22T10:00:00Z"),
              totalAmount: cents(12_000),
              ...ISSUABLE_BUYER_PARTICULARS,
            });
          });

          await withOwnerConnection(async (connection) => {
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("incomplete");
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("complete");
          });

          const accounts = await asApp(async (tx) =>
            tx
              .select({
                currency: settlementAccounts.currency,
                iban: settlementAccounts.iban,
                isDefault: settlementAccounts.isDefault,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId)),
          );
          expect(accounts.toSorted(compareCurrencyCode)).toEqual([
            { currency: "CZK", iban, isDefault: true },
            { currency: "EUR", iban, isDefault: true },
          ]);
        },
      );
    });

    test("an account the user has archived is not created again when the repair runs twice", async () => {
      await withBackfillFixture(
        async ({ organizationId, workspaceId, asApp, withOwnerConnection }) => {
          const sellerProfileId = createSafeId<"sellerProfile">();
          const iban = "CZ6508000000192000145399";
          const archivedAt = new Date("2026-06-01T12:00:00Z");

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values({
              id: sellerProfileId,
              organizationId,
              legalName: "Archived Account Counsel s.r.o.",
              ...ISSUABLE_SELLER_PARTICULARS,
              country: "CZ",
              defaultCurrency: "CZK",
              iban,
              bic: "GIBACZPX",
              accountNumber: "19-2000145399/0800",
            });
            // User archived their CZK settlement account (archived rows cannot be default).
            await tx.insert(settlementAccounts).values({
              organizationId,
              sellerProfileId,
              label: "Archived CZK account",
              currency: "CZK",
              scheme: "iban",
              iban,
              bic: "GIBACZPX",
              accountNumber: "19-2000145399/0800",
              isDefault: false,
              archivedAt,
            });
            // Seller also has an EUR invoice with no EUR account at all (active or archived).
            const eurInvoiceId = createSafeId<"invoice">();
            await tx.insert(invoices).values({
              id: eurInvoiceId,
              organizationId,
              workspaceId,
              sellerProfileId,
              invoiceNumber: `ARC-EUR-${eurInvoiceId.slice(-6)}`,
              invoiceDate: "2026-06-22",
              currency: "EUR",
              language: "en",
              status: INVOICE_STATUS.DRAFT,
              totalAmount: cents(10_000),
              ...ISSUABLE_BUYER_PARTICULARS,
            });
          });

          await withOwnerConnection(async (connection) => {
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("complete");
          });

          const accounts = await asApp(async (tx) =>
            tx
              .select({
                currency: settlementAccounts.currency,
                label: settlementAccounts.label,
                isDefault: settlementAccounts.isDefault,
                archivedAt: settlementAccounts.archivedAt,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId)),
          );
          expect(accounts.toSorted(compareCurrencyCode)).toEqual([
            {
              currency: "CZK",
              label: "Archived CZK account",
              isDefault: false,
              archivedAt,
            },
          ]);
        },
      );
    });

    test("editing or archiving a backfilled account prevents resurrecting stale legacy IBAN on later drafts", async () => {
      await withBackfillFixture(
        async ({ organizationId, workspaceId, asApp, withOwnerConnection }) => {
          const editedSellerId = createSafeId<"sellerProfile">();
          const archivedSellerId = createSafeId<"sellerProfile">();
          const legacyIban = "CZ6508000000192000145399";
          const editedIban = "CZ3301000000000002970297";
          const archivedAt = new Date("2026-06-05T12:00:00Z");

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values([
              {
                id: editedSellerId,
                organizationId,
                legalName: "Edited Account Counsel s.r.o.",
                ...ISSUABLE_SELLER_PARTICULARS,
                country: "CZ",
                defaultCurrency: "CZK",
                iban: legacyIban,
                bic: "GIBACZPX",
                accountNumber: "19-2000145399/0800",
              },
              {
                id: archivedSellerId,
                organizationId,
                legalName: "Retired Account Counsel s.r.o.",
                ...ISSUABLE_SELLER_PARTICULARS,
                country: "CZ",
                defaultCurrency: "CZK",
                iban: legacyIban,
                bic: "GIBACZPX",
                accountNumber: "19-2000145399/0800",
              },
            ]);
          });

          // Initial backfill creates CZK accounts for both sellers.
          await withOwnerConnection(async (connection) => {
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
          });

          // Edit seller 1's CZK IBAN X -> Y; archive seller 2's CZK account; add EUR drafts to both.
          await asApp(async (tx) => {
            await tx
              .update(settlementAccounts)
              .set({ iban: editedIban })
              .where(eq(settlementAccounts.sellerProfileId, editedSellerId));
            await tx
              .update(settlementAccounts)
              .set({ isDefault: false, archivedAt })
              .where(eq(settlementAccounts.sellerProfileId, archivedSellerId));
            const editedEurId = createSafeId<"invoice">();
            const archivedEurId = createSafeId<"invoice">();
            await tx.insert(invoices).values([
              {
                id: editedEurId,
                organizationId,
                workspaceId,
                sellerProfileId: editedSellerId,
                invoiceNumber: `EDT-EUR-${editedEurId.slice(-6)}`,
                invoiceDate: "2026-06-22",
                currency: "EUR",
                language: "en",
                status: INVOICE_STATUS.DRAFT,
                totalAmount: cents(10_000),
                ...ISSUABLE_BUYER_PARTICULARS,
              },
              {
                id: archivedEurId,
                organizationId,
                workspaceId,
                sellerProfileId: archivedSellerId,
                invoiceNumber: `RET-EUR-${archivedEurId.slice(-6)}`,
                invoiceDate: "2026-06-22",
                currency: "EUR",
                language: "en",
                status: INVOICE_STATUS.DRAFT,
                totalAmount: cents(10_000),
                ...ISSUABLE_BUYER_PARTICULARS,
              },
            ]);
          });

          // Re-running backfill must not resurrect stale IBAN X as an EUR account.
          await withOwnerConnection(async (connection) => {
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("complete");
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("complete");
          });

          const editedAccounts = await asApp(async (tx) =>
            tx
              .select({
                currency: settlementAccounts.currency,
                iban: settlementAccounts.iban,
                isDefault: settlementAccounts.isDefault,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, editedSellerId)),
          );
          expect(editedAccounts).toEqual([
            { currency: "CZK", iban: editedIban, isDefault: true },
          ]);

          const archivedAccounts = await asApp(async (tx) =>
            tx
              .select({
                currency: settlementAccounts.currency,
                iban: settlementAccounts.iban,
                isDefault: settlementAccounts.isDefault,
                archivedAt: settlementAccounts.archivedAt,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, archivedSellerId)),
          );
          expect(archivedAccounts).toEqual([
            {
              currency: "CZK",
              iban: legacyIban,
              isDefault: false,
              archivedAt,
            },
          ]);
        },
      );
    });

    test("a seller without any bank data gets none and the repair run still terminates cleanly", async () => {
      await withBackfillFixture(
        async ({ organizationId, workspaceId, asApp, withOwnerConnection }) => {
          const sellerProfileId = createSafeId<"sellerProfile">();

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values({
              id: sellerProfileId,
              organizationId,
              legalName: "No Bank Counsel s.r.o.",
              ...ISSUABLE_SELLER_PARTICULARS,
              country: "CZ",
              defaultCurrency: "CZK",
              iban: null,
              bic: null,
              accountNumber: null,
            });
            const eurDraftId = createSafeId<"invoice">();
            await tx.insert(invoices).values({
              id: eurDraftId,
              organizationId,
              workspaceId,
              sellerProfileId,
              invoiceNumber: `NBK-EUR-${eurDraftId.slice(-6)}`,
              invoiceDate: "2026-06-22",
              currency: "EUR",
              language: "en",
              status: INVOICE_STATUS.DRAFT,
              totalAmount: cents(5000),
              ...ISSUABLE_BUYER_PARTICULARS,
            });
          });

          await withOwnerConnection(async (connection) => {
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
          });

          const accounts = await asApp(async (tx) =>
            tx
              .select({ id: settlementAccounts.id })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId)),
          );
          expect(accounts).toEqual([]);
        },
      );
    });

    test("backfills missing EUR currency when CZK default already exists and enables finalizing EUR draft with same IBAN", async () => {
      await withBackfillFixture(
        async ({
          organizationId,
          workspaceId,
          asApp,
          withOwnerConnection,
          finalizeInvoice,
        }) => {
          const sellerProfileId = createSafeId<"sellerProfile">();
          const iban = "CZ6508000000192000145399";
          const accountNumber = "19-2000145399/0800";
          const eurIssuedId = createSafeId<"invoice">();
          const eurDraftId = createSafeId<"invoice">();

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values({
              id: sellerProfileId,
              organizationId,
              legalName: "Prague Counsel s.r.o.",
              ...ISSUABLE_SELLER_PARTICULARS,
              country: "CZ",
              defaultCurrency: "CZK",
              iban,
              bic: "GIBACZPX",
              accountNumber,
            });
            await tx.insert(settlementAccounts).values({
              organizationId,
              sellerProfileId,
              label: "Existing CZK account",
              currency: "CZK",
              scheme: "iban",
              iban,
              bic: "GIBACZPX",
              accountNumber,
              isDefault: true,
              createdAt: new Date("2026-06-25T00:00:00Z"),
            });
            await tx.insert(invoices).values([
              {
                id: eurIssuedId,
                organizationId,
                workspaceId,
                sellerProfileId,
                invoiceNumber: `MC-ISS-${eurIssuedId.slice(-6)}`,
                invoiceDate: "2026-06-20",
                currency: "EUR",
                language: "en",
                status: INVOICE_STATUS.FINALIZED,
                finalizedAt: new Date("2026-06-20T10:00:00Z"),
                createdAt: new Date("2026-06-20T09:00:00Z"),
                totalAmount: cents(15_000),
                ...ISSUABLE_BUYER_PARTICULARS,
              },
              {
                id: eurDraftId,
                organizationId,
                workspaceId,
                sellerProfileId,
                invoiceNumber: `MC-DRF-${eurDraftId.slice(-6)}`,
                invoiceDate: "2026-06-22",
                currency: "EUR",
                language: "en",
                status: INVOICE_STATUS.DRAFT,
                createdAt: new Date("2026-06-22T09:00:00Z"),
                totalAmount: cents(10_000),
                ...ISSUABLE_BUYER_PARTICULARS,
              },
            ]);
          });

          // Before backfill: EUR draft resolves no bank details and draft layout warns.
          const beforeLayout = await asApp(async (tx) => {
            const loaded = await loadInvoiceDocument(tx, {
              organizationId,
              workspaceId,
              invoiceId: eurDraftId,
            });
            if (!loaded) {
              return panic("Expected loaded EUR draft");
            }
            const effective = await readEffectiveInvoiceSettlement(
              tx,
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
          await withOwnerConnection(async (connection) => {
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("incomplete");
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("complete");
            // Second run is a strict no-op.
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
          });

          // Both CZK (original) and EUR (backfilled) defaults now exist with the same IBAN.
          const accounts = await asApp(async (tx) =>
            tx
              .select({
                currency: settlementAccounts.currency,
                label: settlementAccounts.label,
                iban: settlementAccounts.iban,
                isDefault: settlementAccounts.isDefault,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId)),
          );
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
          const afterLayout = await asApp(async (tx) => {
            const loaded = await loadInvoiceDocument(tx, {
              organizationId,
              workspaceId,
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
            expect(
              afterLayout.payment.missingBankDetailsNotice,
            ).toBeUndefined();
          }

          // Finalizing the EUR draft succeeds and snapshots the same IBAN.
          const transitioned = await finalizeInvoice(eurDraftId);
          expect(transitioned).toEqual({ id: eurDraftId });

          const [finalized] = await asApp(async (tx) =>
            tx
              .select({
                status: invoices.status,
                settlementScheme: invoices.settlementScheme,
                settlementIban: invoices.settlementIban,
                settlementAccountNumber: invoices.settlementAccountNumber,
              })
              .from(invoices)
              .where(eq(invoices.id, eurDraftId)),
          );
          expect(finalized).toEqual({
            status: INVOICE_STATUS.FINALIZED,
            settlementScheme: "iban",
            settlementIban: iban,
            settlementAccountNumber: accountNumber,
          });
        },
      );
    });

    test("converts CZ domestic-only seller account without IBAN across all seller currencies", async () => {
      await withBackfillFixture(
        async ({ organizationId, workspaceId, asApp, withOwnerConnection }) => {
          const sellerProfileId = createSafeId<"sellerProfile">();
          const domestic = "2970297/0100";
          const expectedIban = "CZ3301000000000002970297";

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values({
              id: sellerProfileId,
              organizationId,
              legalName: "Brno Domestic Counsel s.r.o.",
              ...ISSUABLE_SELLER_PARTICULARS,
              country: "CZ",
              defaultCurrency: "CZK",
              iban: null,
              bic: "KOMBCZPP",
              accountNumber: domestic,
            });
            const eurDraftId = createSafeId<"invoice">();
            await tx.insert(invoices).values({
              id: eurDraftId,
              organizationId,
              workspaceId,
              sellerProfileId,
              invoiceNumber: `DOM-DRF-${eurDraftId.slice(-6)}`,
              invoiceDate: "2026-06-22",
              currency: "EUR",
              language: "cs",
              status: INVOICE_STATUS.DRAFT,
              totalAmount: cents(10_000),
              ...ISSUABLE_BUYER_PARTICULARS,
            });
          });

          await withOwnerConnection(async (connection) => {
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
          });

          const accounts = await asApp(async (tx) =>
            tx
              .select({
                currency: settlementAccounts.currency,
                scheme: settlementAccounts.scheme,
                iban: settlementAccounts.iban,
                accountNumber: settlementAccounts.accountNumber,
                isDefault: settlementAccounts.isDefault,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId)),
          );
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
        },
      );
    });

    test("post-cutover draft in a new currency leaves readCompletion complete", async () => {
      await withBackfillFixture(
        async ({ organizationId, workspaceId, asApp, withOwnerConnection }) => {
          const sellerProfileId = createSafeId<"sellerProfile">();
          const iban = "CZ6508000000192000145399";

          await asApp(async (tx) => {
            await tx.insert(sellerProfiles).values({
              id: sellerProfileId,
              organizationId,
              legalName: "Post-Cutover Counsel s.r.o.",
              ...ISSUABLE_SELLER_PARTICULARS,
              country: "CZ",
              defaultCurrency: "CZK",
              iban,
              bic: "GIBACZPX",
              accountNumber: "19-2000145399/0800",
            });
          });

          await withOwnerConnection(async (connection) => {
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
          });

          // Create an EUR draft strictly after the backfilled CZK account was created.
          await asApp(async (tx) => {
            const [backfilled] = await tx
              .select({ createdAt: settlementAccounts.createdAt })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId));
            if (!backfilled) {
              panic("Expected backfilled CZK settlement account");
            }
            const postDraftId = createSafeId<"invoice">();
            await tx.insert(invoices).values({
              id: postDraftId,
              organizationId,
              workspaceId,
              sellerProfileId,
              invoiceNumber: `POST-EUR-${postDraftId.slice(-6)}`,
              invoiceDate: "2026-07-01",
              currency: "EUR",
              language: "en",
              status: INVOICE_STATUS.DRAFT,
              createdAt: new Date(backfilled.createdAt.getTime() + 60_000),
              totalAmount: cents(10_000),
              ...ISSUABLE_BUYER_PARTICULARS,
            });
          });

          await withOwnerConnection(async (connection) => {
            expect(
              (
                await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(
                  connection,
                )
              ).type,
            ).toBe("complete");
            expect(
              await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
            ).toEqual({ type: "complete" });
          });

          const accounts = await asApp(async (tx) =>
            tx
              .select({ currency: settlementAccounts.currency })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, sellerProfileId)),
          );
          expect(accounts).toEqual([{ currency: "CZK" }]);
        },
      );
    });
  },
);
