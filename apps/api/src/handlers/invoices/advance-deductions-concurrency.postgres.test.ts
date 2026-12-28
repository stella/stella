import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoicePayments,
  invoices,
  sellerProfiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import updateInvoice from "@/api/handlers/invoices/update";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
} from "@/api/tests/helpers/issuing-seller";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: each case seeds an organization and overlaps two handler transactions
setDefaultTimeout(180_000);
const testClock = createTestClock();
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Case = {
  name: string;
  /** What both drafts already deduct from the advance. */
  held: number;
  /** What each then asks for instead, the first to reach the advance first. */
  asks: [number, number];
  /** What each deducts in the end. */
  ends: [number, number];
  second: "written" | "refused";
};

// The advance has 121.00 paid; each draft asks for 242.00 before deductions.
const CASES: readonly Case[] = [
  {
    name: "both ask for all of it: the second gets nothing",
    held: 0,
    asks: [12_100, 12_100],
    ends: [12_100, 0],
    second: "refused",
  },
  {
    name: "together one cent too much: the second gets nothing",
    held: 0,
    asks: [6050, 6051],
    ends: [6050, 0],
    second: "refused",
  },
  {
    name: "together exactly all of it: both are taken off",
    held: 0,
    asks: [6050, 6050],
    ends: [6050, 6050],
    second: "written",
  },
  {
    name: "both raise 30.00 to 91.00: the second keeps its 30.00",
    held: 3000,
    asks: [9100, 9100],
    ends: [9100, 3000],
    second: "refused",
  },
];

if (!databaseUrl || !runPostgres) {
  describe.skip("two invoices deducting one advance (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("two invoices deducting one advance (postgres)", () => {
    const { db, sql: observer, cleanUp } = openGatedTestDatabase(databaseUrl);
    const orgIds: SafeId<"organization">[] = [];
    const userIds: SafeId<"user">[] = [];

    cleanUp(async () => {
      if (orgIds.length > 0) {
        await deleteOrganizationsForTest(db, orgIds);
      }
      if (userIds.length > 0) {
        await db.delete(user).where(inArray(user.id, userIds));
      }
    });

    const seedScenario = async () => {
      const orgId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const wsId = createSafeId<"workspace">();
      const sellerId = createSafeId<"sellerProfile">();
      orgIds.push(orgId);
      userIds.push(userId);
      const createdAt = new Date(testClock.now());
      await db.insert(user).values({
        id: userId,
        name: "Advance deductions",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      await db.insert(organization).values({
        id: orgId,
        name: "Advance deductions",
        slug: orgId,
        createdAt,
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt,
      });
      await db.insert(featureEnrolments).values({
        organizationId: orgId,
        userId,
        featureId: "time-billing",
      });
      await db.insert(workspaces).values({
        id: wsId,
        organizationId: orgId,
        name: "Advance deductions",
        reference: "ADV",
      });
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId: wsId,
        userId,
      });
      const scoped = createScopedDb(markRlsDatabase(db), [wsId], orgId, userId);
      await scoped(async (tx) => {
        await tx.insert(sellerProfiles).values({
          id: sellerId,
          organizationId: orgId,
          legalName: "Kanzlei Rhein",
          ...ISSUABLE_SELLER_PARTICULARS,
          country: "DE",
          defaultCurrency: "EUR",
          vatPayer: true,
          vatId: "DE123456789",
        });
      });
      return { orgId, userId, wsId, sellerId, scoped };
    };
    type Scenario = Awaited<ReturnType<typeof seedScenario>>;

    /** An invoice with one line at 21 % VAT. */
    const seedInvoice = async (
      scenario: Scenario,
      { net, vat }: { net: number; vat: number },
      issued: Partial<typeof invoices.$inferInsert> = {},
    ) => {
      const id = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id,
        organizationId: scenario.orgId,
        workspaceId: scenario.wsId,
        sellerProfileId: scenario.sellerId,
        invoiceDate: "2026-12-01",
        currency: "EUR",
        netAmount: cents(net),
        vatAmount: cents(vat),
        totalAmount: cents(net + vat),
        ...ISSUABLE_BUYER_PARTICULARS,
        ...issued,
      });
      await scenario.scoped(
        async (tx) =>
          await tx.insert(invoiceLines).values({
            organizationId: scenario.orgId,
            workspaceId: scenario.wsId,
            invoiceId: id,
            position: 0,
            description: "Legal services",
            quantity: "1",
            unitPrice: cents(net),
            netAmount: cents(net),
            vatRateBps: 2100,
            vatTreatment: "domestic_vat",
            vatAmount: cents(vat),
            grossAmount: cents(net + vat),
            source: "manual",
          }),
      );
      return id;
    };

    /** An issued advance of 121.00 with all of it paid. */
    const seedPaidAdvance = async (scenario: Scenario) => {
      const id = await seedInvoice(
        scenario,
        { net: 10_000, vat: 2100 },
        {
          documentType: "advance",
          invoiceNumber: "ADV-001",
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date("2026-12-01T09:00:00Z"),
        },
      );
      await scenario.scoped(
        async (tx) =>
          await tx.insert(invoicePayments).values({
            organizationId: scenario.orgId,
            invoiceId: id,
            amount: cents(12_100),
            paidOn: "2026-12-02",
            method: "bank_transfer",
            origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
            recordedBy: scenario.userId,
          }),
      );
      return id;
    };

    const deduct = async (
      scenario: Scenario,
      connection: GatedTestDb,
      invoiceId: SafeId<"invoice">,
      deduction: { advanceInvoiceId: SafeId<"invoice">; amount: number },
    ) =>
      await updateInvoice.handler(
        asTestRaw<Parameters<typeof updateInvoice.handler>[0]>({
          workspaceId: scenario.wsId,
          safeDb: createSafeDb(
            markRlsDatabase(connection),
            [scenario.wsId],
            scenario.orgId,
            scenario.userId,
          ),
          user: {
            id: scenario.userId,
            email: `${scenario.userId}@example.test`,
          },
          memberRole: sessionMemberRole("owner"),
          session: { activeOrganizationId: scenario.orgId },
          request: new Request(
            `https://example.test/v1/invoices/${scenario.wsId}/${invoiceId}`,
            { method: "PATCH" },
          ),
          route: "/v1/invoices/:workspaceId/:invoiceId",
          recordAuditEvent: async () => {},
          params: { workspaceId: scenario.wsId, invoiceId },
          body: { advanceDeductions: [deduction] },
        }),
      );

    /** What a draft deducts and what it still asks for. */
    const stateOf = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
    ) => {
      const deductions = await scenario.scoped(
        async (tx) =>
          await tx
            .select({ gross: invoiceAdvanceDeductions.grossAmount })
            .from(invoiceAdvanceDeductions)
            .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId)),
      );
      const row =
        (await db.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: { totalAmount: true },
        })) ?? panic("The draft is gone");
      return {
        deducted: deductions.reduce((sum, { gross }) => sum + Number(gross), 0),
        toPay: Number(row.totalAmount),
      };
    };

    test.each(CASES)("$name", async ({ held, asks, ends, second }) => {
      const scenario = await seedScenario();
      const advanceInvoiceId = await seedPaidAdvance(scenario);
      const draft = { net: 20_000, vat: 4200 };
      const drafts = [
        await seedInvoice(scenario, draft),
        await seedInvoice(scenario, draft),
      ] as const;
      if (held > 0) {
        for (const id of drafts) {
          // db-await-in-loop: two drafts take their first deduction in turn.
          expect(
            await deduct(scenario, db, id, { advanceInvoiceId, amount: held }),
          ).toEqual({ id });
        }
      }

      const results = await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const holder = openClient();
          const clients = [openClient(), openClient()] as const;
          const pidOf = async (client: typeof holder) =>
            (
              await client.sql<
                { pid: number }[]
              >`select pg_backend_pid() as pid`
            ).at(0)?.pid ?? panic("The session has no process id");
          const holdingPid = await pidOf(holder);
          const pids = [
            await pidOf(clients[0]),
            await pidOf(clients[1]),
          ] as const;
          // Holding the advance keeps the first change open until the second
          // has started, so the two transactions overlap.
          const pending: Promise<unknown>[] = [];
          try {
            const running = await holder.db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT 1 FROM ${invoices} WHERE ${invoices.id} = ${advanceInvoiceId} FOR UPDATE`,
              );
              const first = deduct(scenario, clients[0].db, drafts[0], {
                advanceInvoiceId,
                amount: asks[0],
              });
              pending.push(first);
              await waitForBlockedPid(observer, {
                waitingPid: pids[0],
                holdingPid,
              });
              const later = deduct(scenario, clients[1].db, drafts[1], {
                advanceInvoiceId,
                amount: asks[1],
              });
              pending.push(later);
              await waitForBlockedPid(observer, {
                waitingPid: pids[1],
                holdingPid: pids[0],
              });
              return { first, later };
            });
            return [await running.first, await running.later] as const;
          } finally {
            // Leaving the transaction releases the advance, so both calls end,
            // also when a wait was not observed; only then may the clients close.
            await Promise.allSettled(pending);
          }
        },
      );

      expect(results[0]).toEqual({ id: drafts[0] });
      if (second === "written") {
        expect(results[1]).toEqual({ id: drafts[1] });
      } else {
        expect(results[1]).toMatchObject({
          code: 409,
          response: { code: "advance_deduction_refused" },
        });
      }
      const states = [
        await stateOf(scenario, drafts[0]),
        await stateOf(scenario, drafts[1]),
      ];
      expect(states).toEqual(
        ends.map((deducted) => ({ deducted, toPay: 24_200 - deducted })),
      );
    });
  });
}
