import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";

import { BILLING_STATUS, INVOICE_LINE_SOURCE } from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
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
  invoiceSends,
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  sellerProfiles,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import createInvoiceCorrection from "@/api/handlers/invoices/corrections/create";
import deleteInvoice from "@/api/handlers/invoices/delete";
import readInvoiceById from "@/api/handlers/invoices/get";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateInvoice from "@/api/handlers/invoices/update";
import previewNumberSeriesDraft from "@/api/handlers/number-series/draft/preview";
import updateNumberSeries from "@/api/handlers/number-series/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  createInvoiceLinkToken,
  hashInvoiceLinkToken,
} from "@/api/lib/billing/invoice-links";
import {
  allocateNumber,
  previewNumberRelease,
  releaseInvoiceNumber,
} from "@/api/lib/billing/number-series";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockNumberSeriesSettings } from "@/api/lib/db/aggregate-lock";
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

// timeout: each scenario seeds an organization and the property test runs
// several concurrent finalize and delete rounds against the real engine
setDefaultTimeout(180_000);
const testClock = createTestClock();
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgres) {
  describe.skip("invoice removal (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("invoice removal (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const orgIds: SafeId<"organization">[] = [];
    const userIds: SafeId<"user">[] = [];

    const seedScenario = async () => {
      const orgId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const wsId = createSafeId<"workspace">();
      const vatSeller = createSafeId<"sellerProfile">();
      const plainSeller = createSafeId<"sellerProfile">();
      const seriesId = createSafeId<"numberSeries">();
      const advanceSeriesId = createSafeId<"numberSeries">();
      orgIds.push(orgId);
      userIds.push(userId);
      await db.insert(user).values({
        id: userId,
        name: "Invoice removal",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      await db.insert(organization).values({
        id: orgId,
        name: "Invoice removal",
        slug: orgId,
        createdAt: new Date(testClock.now()),
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt: new Date(testClock.now()),
      });
      await db.insert(featureEnrolments).values({
        organizationId: orgId,
        userId,
        featureId: "time-billing",
      });
      await db.insert(workspaces).values({
        id: wsId,
        organizationId: orgId,
        name: "Removal",
        reference: "REM",
      });
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId: wsId,
        userId,
      });
      await createScopedDb(
        markRlsDatabase(db),
        [wsId],
        orgId,
        userId,
      )(async (tx) => {
        await tx.insert(sellerProfiles).values([
          {
            id: vatSeller,
            organizationId: orgId,
            legalName: "VAT payer",
            ...ISSUABLE_SELLER_PARTICULARS,
            country: "DE",
            defaultCurrency: "EUR",
            vatPayer: true,
            vatId: "DE123456789",
          },
          {
            id: plainSeller,
            organizationId: orgId,
            legalName: "Not a VAT payer",
            ...ISSUABLE_SELLER_PARTICULARS,
            country: "DE",
            defaultCurrency: "EUR",
            vatPayer: false,
          },
        ]);
        await tx.insert(numberSeries).values([
          {
            id: seriesId,
            organizationId: orgId,
            sellerProfileId: null,
            documentType: "invoice",
            name: "Invoices",
            pattern: "INV-{SEQ}",
            padding: 3,
            isDefault: true,
          },
          {
            id: advanceSeriesId,
            organizationId: orgId,
            sellerProfileId: null,
            documentType: "advance",
            name: "Advances",
            pattern: "ADV-{SEQ}",
            padding: 3,
            isDefault: true,
          },
          {
            id: createSafeId<"numberSeries">(),
            organizationId: orgId,
            sellerProfileId: null,
            documentType: "credit_note",
            name: "Credit notes",
            pattern: "CN-{SEQ}",
            padding: 3,
            isDefault: true,
          },
        ]);
      });
      return { orgId, userId, wsId, vatSeller, plainSeller, seriesId };
    };
    type Scenario = Awaited<ReturnType<typeof seedScenario>>;

    cleanUp(async () => {
      if (orgIds.length > 0) {
        await deleteOrganizationsForTest(db, orgIds);
      }
      if (userIds.length > 0) {
        await db.delete(user).where(inArray(user.id, userIds));
      }
    });

    const scoped = (scenario: Scenario, connection: GatedTestDb = db) =>
      createScopedDb(
        markRlsDatabase(connection),
        [scenario.wsId],
        scenario.orgId,
        scenario.userId,
      );

    /**
     * A draft with one 100.00 line issued by `seller`: at 21 % VAT, or
     * without VAT from the seller that is not a VAT payer.
     */
    const seedDraft = async (
      scenario: Scenario,
      seller: SafeId<"sellerProfile">,
      documentType: "invoice" | "advance" = "invoice",
      currency = "EUR",
    ) => {
      const id = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id,
        organizationId: scenario.orgId,
        workspaceId: scenario.wsId,
        sellerProfileId: seller,
        documentType,
        invoiceNumber: null,
        invoiceDate: "2026-12-01",
        taxableSupplyDate: "2026-11-30",
        dueDate: "2026-12-15",
        currency,
        ...ISSUABLE_BUYER_PARTICULARS,
      });
      await scoped(scenario)(async (tx) => {
        await tx.insert(invoiceLines).values({
          organizationId: scenario.orgId,
          workspaceId: scenario.wsId,
          invoiceId: id,
          position: 0,
          description: "Legal services",
          quantity: "2",
          unit: "h",
          unitPrice: cents(5000),
          netAmount: cents(10_000),
          source: "manual",
          ...(seller === scenario.plainSeller
            ? {
                vatRateBps: 0,
                vatTreatment: "not_vat_payer" as const,
                vatAmount: cents(0),
                grossAmount: cents(10_000),
              }
            : {
                vatRateBps: 2100,
                vatTreatment: "domestic_vat" as const,
                vatAmount: cents(2100),
                grossAmount: cents(12_100),
              }),
        });
      });
      return id;
    };

    const recorder =
      (events: AuditEvent[]) =>
      async (_tx: unknown, recorded: AuditEvent | AuditEvent[]) => {
        events.push(...(Array.isArray(recorded) ? recorded : [recorded]));
      };

    const context = (
      scenario: Scenario,
      connection: GatedTestDb,
      events: AuditEvent[],
      request: { url: string; method: string; route: string },
    ) => ({
      workspaceId: scenario.wsId,
      safeDb: createSafeDb(
        markRlsDatabase(connection),
        [scenario.wsId],
        scenario.orgId,
        scenario.userId,
      ),
      user: { id: scenario.userId, email: `${scenario.userId}@example.test` },
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: scenario.orgId },
      request: new Request(request.url, { method: request.method }),
      route: request.route,
      recordAuditEvent: recorder(events),
    });

    type TransitionAction = "finalize" | "send" | "void" | "revert_to_draft";
    const transition = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
      action: TransitionAction,
      { connection = db, events = [] as AuditEvent[] } = {},
    ) =>
      await transitionInvoice.handler(
        asTestRaw<Parameters<typeof transitionInvoice.handler>[0]>({
          ...context(scenario, connection, events, {
            url: `https://example.test/v1/invoices/${scenario.wsId}/${invoiceId}/transition`,
            method: "POST",
            route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          }),
          params: { workspaceId: scenario.wsId, invoiceId },
          body: { action },
        }),
      );

    const changeSeller = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
      sellerProfileId: SafeId<"sellerProfile">,
    ) =>
      await updateInvoice.handler(
        asTestRaw<Parameters<typeof updateInvoice.handler>[0]>({
          ...context(scenario, db, [], {
            url: `https://example.test/v1/invoices/${scenario.wsId}/${invoiceId}`,
            method: "PATCH",
            route: "/v1/invoices/:workspaceId/:invoiceId",
          }),
          params: { workspaceId: scenario.wsId, invoiceId },
          body: { sellerProfileId },
        }),
      );

    type DeleteBody = {
      reason?: string;
      confirm?: "deletable-unsent" | "deletable-sent-non-vat";
    };
    const remove = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
      body: DeleteBody,
      { connection = db, events = [] as AuditEvent[] } = {},
    ) =>
      await deleteInvoice.handler(
        asTestRaw<Parameters<typeof deleteInvoice.handler>[0]>({
          ...context(scenario, connection, events, {
            url: `https://example.test/v1/invoices/${scenario.wsId}/${invoiceId}`,
            method: "DELETE",
            route: "/v1/invoices/:workspaceId/:invoiceId",
          }),
          params: { workspaceId: scenario.wsId, invoiceId },
          body,
        }),
      );

    const correct = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
      events: AuditEvent[] = [],
      connection: GatedTestDb = db,
    ) =>
      await createInvoiceCorrection.handler(
        asTestRaw<Parameters<typeof createInvoiceCorrection.handler>[0]>({
          ...context(scenario, connection, events, {
            url: `https://example.test/v1/invoices/${scenario.wsId}/${invoiceId}/corrections`,
            method: "POST",
            route: "/v1/invoices/:workspaceId/:invoiceId/corrections",
          }),
          params: { workspaceId: scenario.wsId, invoiceId },
          body: { creditNoteDate: "2026-12-08" },
        }),
      );

    const removalOf = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
    ) => {
      const read = await readInvoiceById.handler(
        asTestRaw<Parameters<typeof readInvoiceById.handler>[0]>({
          ...context(scenario, db, [], {
            url: `https://example.test/v1/invoices/${scenario.wsId}/${invoiceId}`,
            method: "GET",
            route: "/v1/invoices/:workspaceId/:invoiceId",
          }),
          params: { workspaceId: scenario.wsId, invoiceId },
        }),
      );
      if (!("removal" in read)) {
        return panic(`Expected an invoice detail, got ${JSON.stringify(read)}`);
      }
      return read.removal;
    };

    const numberOf = async (invoiceId: SafeId<"invoice">) =>
      (
        await db.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: { invoiceNumber: true },
        })
      )?.invoiceNumber;

    const counterOf = async (scenario: Scenario) =>
      (
        await scoped(scenario)(
          async (tx) =>
            await tx
              .select({ lastValue: numberSeriesCounters.lastValue })
              .from(numberSeriesCounters)
              .where(eq(numberSeriesCounters.seriesId, scenario.seriesId)),
        )
      ).at(0)?.lastValue ?? 0;

    const allocatedNumbers = async (scenario: Scenario) =>
      (
        await scoped(scenario)(
          async (tx) =>
            await tx
              .select({ number: numberSeriesAllocations.number })
              .from(numberSeriesAllocations)
              .where(eq(numberSeriesAllocations.seriesId, scenario.seriesId)),
        )
      )
        .map((row) => row.number)
        .toSorted();

    const issue = async (
      scenario: Scenario,
      seller: SafeId<"sellerProfile">,
      documentType: "invoice" | "advance" = "invoice",
    ) => {
      const id = await seedDraft(scenario, seller, documentType);
      expect(await transition(scenario, id, "finalize")).toEqual({ id });
      return id;
    };

    test("a never-issued draft deletes without a reason", async () => {
      const scenario = await seedScenario();
      const id = await seedDraft(scenario, scenario.vatSeller);
      expect(await removalOf(scenario, id)).toEqual({
        type: "deletable-draft",
      });
      expect(await remove(scenario, id, {})).toEqual({
        deleted: true,
        removal: "deletable-draft",
        numberRelease: null,
      });
      expect(await numberOf(id)).toBeUndefined();
    });

    test("deleting the last unsent invoice releases its number for the next finalize", async () => {
      const scenario = await seedScenario();
      const first = await issue(scenario, scenario.vatSeller);
      const second = await issue(scenario, scenario.vatSeller);
      expect(await numberOf(second)).toBe("INV-002");
      expect(await removalOf(scenario, second)).toEqual({
        type: "deletable-unsent",
        invoiceNumber: "INV-002",
        numberRelease: "next_reuses",
      });

      const events: AuditEvent[] = [];
      expect(
        await remove(
          scenario,
          second,
          { reason: "Wrong client", confirm: "deletable-unsent" },
          { events },
        ),
      ).toEqual({
        deleted: true,
        removal: "deletable-unsent",
        numberRelease: "next_reuses",
      });
      // Reload: the committed state, read on a fresh connection.
      expect(await numberOf(second)).toBeUndefined();
      expect(await counterOf(scenario)).toBe(1);
      expect(await allocatedNumbers(scenario)).toEqual(["INV-001"]);
      const deleted = events.find(
        (event) =>
          event.action === AUDIT_ACTION.DELETE &&
          event.resourceType === AUDIT_RESOURCE_TYPE.INVOICE,
      );
      expect(deleted?.resourceId).toBe(second);
      expect(deleted?.metadata).toMatchObject({
        removal: "deletable-unsent",
        reason: "Wrong client",
        numberRelease: { type: "next_reuses", lastValue: { old: 2, new: 1 } },
      });
      expect(deleted?.changes).toMatchObject({
        deleted: {
          old: {
            invoiceNumber: "INV-002",
            totalAmount: 12_100,
            vatAmount: 2100,
            status: INVOICE_STATUS.FINALIZED,
          },
        },
      });
      const release = events.find(
        (event) => event.resourceType === AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
      );
      expect(release).toMatchObject({
        action: AUDIT_ACTION.UPDATE,
        resourceId: scenario.seriesId,
        changes: {
          allocatedNumber: { old: "INV-002", new: null },
          lastValue: { old: 2, new: 1 },
        },
        metadata: { invoiceId: second, numberRelease: "next_reuses" },
      });

      const next = await issue(scenario, scenario.vatSeller);
      expect(await numberOf(next)).toBe("INV-002");
      expect(await numberOf(first)).toBe("INV-001");
    });

    test("deleting a number with later ones keeps the counter and leaves a gap", async () => {
      const scenario = await seedScenario();
      const first = await issue(scenario, scenario.plainSeller);
      await issue(scenario, scenario.plainSeller);
      expect(await removalOf(scenario, first)).toEqual({
        type: "deletable-unsent",
        invoiceNumber: "INV-001",
        numberRelease: "gap",
      });
      expect(
        await remove(scenario, first, {
          reason: "Duplicate",
          confirm: "deletable-unsent",
        }),
      ).toEqual({
        deleted: true,
        removal: "deletable-unsent",
        numberRelease: "gap",
      });
      expect(await counterOf(scenario)).toBe(2);
      expect(await allocatedNumbers(scenario)).toEqual(["INV-002"]);
      const next = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(next)).toBe("INV-003");
    });

    const setCounter = async (scenario: Scenario, lastValue: number) =>
      await scoped(scenario)(
        async (tx) =>
          await tx
            .update(numberSeriesCounters)
            .set({ lastValue })
            .where(eq(numberSeriesCounters.seriesId, scenario.seriesId)),
      );
    /** Deletes the invoice; the page's promise and the answer are the same. */
    const releaseOf = async (scenario: Scenario, id: SafeId<"invoice">) => {
      const removal = await removalOf(scenario, id);
      const answer = await remove(scenario, id, {
        reason: "Wrong client",
        confirm: "deletable-unsent",
      });
      if (!("numberRelease" in removal) || !("numberRelease" in answer)) {
        return panic(`Expected a deletion, got ${JSON.stringify(answer)}`);
      }
      expect(answer.numberRelease).toBe(removal.numberRelease);
      return answer.numberRelease;
    };
    const changePattern = async (scenario: Scenario, pattern: string) =>
      await updateNumberSeries.handler(
        asTestRaw<Parameters<typeof updateNumberSeries.handler>[0]>({
          ...context(scenario, db, [], {
            url: `https://example.test/v1/number-series/${scenario.seriesId}`,
            method: "PATCH",
            route: "/v1/number-series/:numberSeriesId",
          }),
          params: { numberSeriesId: scenario.seriesId },
          body: { pattern },
        }),
      );
    const patternOf = async (scenario: Scenario) =>
      (
        await scoped(scenario)(
          async (tx) =>
            await tx.query.numberSeries.findFirst({
              where: { id: { eq: scenario.seriesId } },
              columns: { pattern: true },
            }),
        )
      )?.pattern;
    const previewPattern = async (
      scenario: Scenario,
      pattern: string,
      connection: GatedTestDb = db,
    ) =>
      await previewNumberSeriesDraft.handler(
        asTestRaw<Parameters<typeof previewNumberSeriesDraft.handler>[0]>({
          ...context(scenario, connection, [], {
            url: "https://example.test/v1/number-series/preview",
            method: "GET",
            route: "/v1/number-series/preview",
          }),
          params: {},
          query: {
            numberSeriesId: scenario.seriesId,
            documentType: "invoice",
            pattern,
            padding: 3,
          },
        }),
      );

    test("a template is fixed until every invoice of the series is deleted, and then counts on as previewed", async () => {
      const scenario = await seedScenario();
      const first = await issue(scenario, scenario.plainSeller);
      const second = await issue(scenario, scenario.plainSeller);
      const pattern = "NEW-{SEQ}";
      expect(await releaseOf(scenario, first)).toBe("gap");
      expect(await changePattern(scenario, pattern)).toMatchObject({
        code: 409,
      });
      expect(await patternOf(scenario)).toBe("INV-{SEQ}");
      await releaseOf(scenario, second);
      expect(await allocatedNumbers(scenario)).toEqual([]);
      expect(await counterOf(scenario)).toBe(1);

      const preview = await previewPattern(scenario, pattern);
      expect(preview).toMatchObject({ number: "NEW-002" });
      expect(await changePattern(scenario, pattern)).toEqual({
        id: scenario.seriesId,
      });
      const next = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(next)).toBe("NEW-002");
    });

    test("a number that outlives its invoice keeps the template fixed", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.plainSeller);
      // A number given before numbers named their invoice.
      await scoped(scenario)(
        async (tx) =>
          await tx
            .update(numberSeriesAllocations)
            .set({ invoiceId: null })
            .where(eq(numberSeriesAllocations.seriesId, scenario.seriesId)),
      );
      await releaseOf(scenario, id);
      expect(await numberOf(id)).toBeUndefined();
      expect(await allocatedNumbers(scenario)).toEqual(["INV-001"]);
      expect(await changePattern(scenario, "NEW-{SEQ}")).toMatchObject({
        code: 409,
      });
      expect(await patternOf(scenario)).toBe("INV-{SEQ}");
    });

    test("of two series that gave one number, only the one that gave it to the invoice releases it", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.plainSeller);
      const otherOwner = await seedDraft(scenario, scenario.vatSeller);
      const otherSeries = createSafeId<"numberSeries">();
      const subject = {
        organizationId: scenario.orgId,
        invoiceId: id,
        documentType: "invoice" as const,
        sellerProfileId: scenario.plainSeller,
        invoiceNumber: "INV-001",
      };
      const undone = new Error("undone");
      const inUndoneTransaction = async (
        ownerOfSecond: SafeId<"invoice"> | null,
        ownerOfFirst: SafeId<"invoice"> | null,
      ) => {
        const seen: unknown[] = [];
        const left: unknown[] = [];
        const rejection = await rejectionOf(
          db.transaction(async (outer) => {
            // The key that still keeps a number to one series.
            await outer.execute(
              "ALTER TABLE number_series_allocations DROP CONSTRAINT number_series_allocations_number_pk",
            );
            await createScopedDb(
              markRlsDatabase(outer),
              [scenario.wsId],
              scenario.orgId,
              scenario.userId,
            )(async (tx) => {
              await tx.insert(numberSeries).values({
                id: otherSeries,
                organizationId: scenario.orgId,
                sellerProfileId: scenario.vatSeller,
                documentType: "invoice",
                name: "Second series",
                pattern: "INV-{SEQ}",
                padding: 3,
                isDefault: true,
              });
              await tx.insert(numberSeriesAllocations).values({
                organizationId: scenario.orgId,
                seriesId: otherSeries,
                documentType: "invoice",
                number: "INV-001",
                issuedAt: new Date("2026-12-01T00:00:00Z"),
                invoiceId: ownerOfSecond,
              });
              await tx
                .update(numberSeriesAllocations)
                .set({ invoiceId: ownerOfFirst })
                .where(eq(numberSeriesAllocations.seriesId, scenario.seriesId));
              seen.push(await previewNumberRelease(tx, subject));
              seen.push(
                await releaseInvoiceNumber(tx, subject, async () => undefined),
              );
              left.push(
                ...(await tx
                  .select({
                    seriesId: numberSeriesAllocations.seriesId,
                    invoiceId: numberSeriesAllocations.invoiceId,
                  })
                  .from(numberSeriesAllocations)),
              );
            });
            throw undone;
          }),
        );
        expect(rejection).toBe(undone);
        return { seen, left };
      };

      for (const second of [otherOwner, null]) {
        // db-await-in-loop: each case drops the key in a transaction of its own.
        const own = await inUndoneTransaction(second, id);
        expect(own.seen).toMatchObject([
          "next_reuses",
          { type: "next_reuses", seriesId: scenario.seriesId },
        ]);
        expect(own.left).toEqual([
          { seriesId: otherSeries, invoiceId: second },
        ]);
      }

      for (const [second, first] of [
        [null, null],
        [otherOwner, null],
        [null, otherOwner],
      ] as const) {
        // db-await-in-loop: each case drops the key in a transaction of its own.
        const unknown = await inUndoneTransaction(second, first);
        expect(unknown.seen).toEqual(["manual", { type: "manual" }]);
        expect(unknown.left).toHaveLength(2);
      }
      expect(await releaseOf(scenario, id)).toBe("next_reuses");
    });

    test("a preview reserves nothing: of two that saw one number, the first to issue gets it", async () => {
      const scenario = await seedScenario();
      const first = await seedDraft(scenario, scenario.plainSeller);
      const second = await seedDraft(scenario, scenario.plainSeller);
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const [one, other] = [openClient().db, openClient().db];
        const previews = await Promise.all([
          previewPattern(scenario, "INV-{SEQ}", one),
          previewPattern(scenario, "INV-{SEQ}", other),
        ]);
        expect(previews).toMatchObject([
          { number: "INV-001", availability: "available" },
          { number: "INV-001", availability: "available" },
        ]);
        expect(await allocatedNumbers(scenario)).toEqual([]);
        expect(await counterOf(scenario)).toBe(0);

        expect(
          await transition(scenario, first, "finalize", { connection: one }),
        ).toEqual({ id: first });
        expect(
          await previewPattern(scenario, "INV-{SEQ}", other),
        ).toMatchObject({ number: "INV-002" });
        expect(
          await transition(scenario, second, "finalize", { connection: other }),
        ).toEqual({ id: second });
      });
      expect(await numberOf(first)).toBe("INV-001");
      expect(await numberOf(second)).toBe("INV-002");
    });

    const issuedNumbers = async (scenario: Scenario, count: number) => {
      const numbers = [];
      for (let index = 0; index < count; index += 1) {
        numbers.push(
          // db-await-in-loop: each number depends on the one given before.
          await numberOf(await issue(scenario, scenario.plainSeller)),
        );
      }
      return numbers;
    };

    test("a number another invoice of the seller also has is not promised again", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(id)).toBe("INV-001");
      // An invoice from before the rule, in a matter the member cannot open.
      const hiddenMatter = createSafeId<"workspace">();
      await db.insert(workspaces).values({
        id: hiddenMatter,
        organizationId: scenario.orgId,
        name: "Hidden matter",
        reference: "HID",
      });
      await db.insert(invoices).values({
        id: createSafeId<"invoice">(),
        organizationId: scenario.orgId,
        workspaceId: hiddenMatter,
        sellerProfileId: scenario.plainSeller,
        invoiceNumber: "inv-001",
        numberDuplicate: true,
        invoiceDate: "2026-12-01",
        currency: "EUR",
        status: INVOICE_STATUS.FINALIZED,
        finalizedAt: new Date(testClock.now()),
      });
      expect(await releaseOf(scenario, id)).toBe("still_used");
      expect(await issuedNumbers(scenario, 1)).toEqual(["INV-002"]);
    });

    test("a counter set back below the deleted number still leads to it", async () => {
      const scenario = await seedScenario();
      await issue(scenario, scenario.plainSeller);
      await issue(scenario, scenario.plainSeller);
      const third = await issue(scenario, scenario.plainSeller);
      await setCounter(scenario, 1);
      expect(await releaseOf(scenario, third)).toBe("next_reuses");
      expect(await issuedNumbers(scenario, 2)).toEqual(["INV-003", "INV-004"]);
    });

    test("a number with a free one before it is used later, not next", async () => {
      const scenario = await seedScenario();
      await issue(scenario, scenario.plainSeller);
      const second = await issue(scenario, scenario.plainSeller);
      const third = await issue(scenario, scenario.plainSeller);
      expect(await releaseOf(scenario, second)).toBe("gap");
      await setCounter(scenario, 1);
      expect(await releaseOf(scenario, third)).toBe("later_reuses");
      expect(await issuedNumbers(scenario, 2)).toEqual(["INV-002", "INV-003"]);
    });

    test("the seller's new default series can give the number again", async () => {
      for (const archivedAt of [null, new Date(testClock.now())]) {
        // db-await-in-loop: each case needs an organization of its own.
        const scenario = await seedScenario();
        const id = await issue(scenario, scenario.plainSeller);
        await scoped(scenario)(async (tx) => {
          await tx
            .update(numberSeries)
            .set({ isDefault: false, archivedAt })
            .where(eq(numberSeries.id, scenario.seriesId));
          await tx.insert(numberSeries).values({
            organizationId: scenario.orgId,
            sellerProfileId: scenario.plainSeller,
            documentType: "invoice",
            name: "New invoices",
            pattern: "INV-{SEQ}",
            padding: 3,
            isDefault: true,
          });
        });
        expect(await releaseOf(scenario, id)).toBe("next_reuses");
        expect(await issuedNumbers(scenario, 1)).toEqual(["INV-001"]);
      }
    });

    /** INV-001 of the seller in another matter, not given by the series. */
    const issuedElsewhere = async (
      scenario: Scenario,
      sellerProfileId: SafeId<"sellerProfile">,
    ) => {
      const id = createSafeId<"invoice">();
      const workspaceId = createSafeId<"workspace">();
      await db.insert(workspaces).values({
        id: workspaceId,
        organizationId: scenario.orgId,
        name: "Other matter",
        reference: "OTH",
      });
      await db.insert(invoices).values({
        id,
        organizationId: scenario.orgId,
        workspaceId,
        sellerProfileId,
        invoiceNumber: "INV-001",
        invoiceDate: "2026-12-01",
        currency: "EUR",
        status: INVOICE_STATUS.FINALIZED,
        finalizedAt: new Date(testClock.now()),
      });
      return id;
    };

    test("a number another seller of the series steps over is not promised to the next invoice", async () => {
      const scenario = await seedScenario();
      await issuedElsewhere(scenario, scenario.vatSeller);
      const id = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(id)).toBe("INV-001");
      expect(await releaseOf(scenario, id)).toBe("later_reuses");
      expect(await numberOf(await issue(scenario, scenario.vatSeller))).toBe(
        "INV-002",
      );
    });

    test("a number is not promised while the next invoice of another seller gets an earlier one", async () => {
      const scenario = await seedScenario();
      await issuedElsewhere(scenario, scenario.plainSeller);
      const id = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(id)).toBe("INV-002");
      // The series starts again at 1.
      await scoped(scenario)(
        async (tx) =>
          await tx
            .delete(numberSeriesCounters)
            .where(eq(numberSeriesCounters.seriesId, scenario.seriesId)),
      );
      expect(await releaseOf(scenario, id)).toBe("later_reuses");
      expect(await numberOf(await issue(scenario, scenario.vatSeller))).toBe(
        "INV-001",
      );
    });

    type RemoveWhileHeldOptions = {
      /** Takes the lock the deletion has to wait for. */
      hold: (tx: Transaction) => Promise<void>;
      /** What the holder changes while the deletion waits. */
      change?: (tx: Transaction) => Promise<void>;
    };
    /** Deletes the invoice while another session holds what it needs. */
    const removeWhileHeld = async (
      scenario: Scenario,
      id: SafeId<"invoice">,
      { hold, change }: RemoveWhileHeldOptions,
    ) =>
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const holder = openClient();
        const deleter = openClient();
        const pidOf = async ({ sql }: typeof holder) =>
          (await sql<{ pid: number }[]>`select pg_backend_pid() as pid`).at(0)
            ?.pid ?? panic("The session has no process id");
        const pair = {
          waitingPid: await pidOf(deleter),
          holdingPid: await pidOf(holder),
        };
        const pending: ReturnType<typeof remove>[] = [];
        try {
          await scoped(
            scenario,
            holder.db,
          )(async (tx) => {
            await hold(tx);
            pending.push(
              remove(
                scenario,
                id,
                { reason: "Wrong client", confirm: "deletable-unsent" },
                { connection: deleter.db },
              ),
            );
            await waitForBlockedPid(observer, pair);
            await change?.(tx);
          });
          return await Promise.all(pending);
        } finally {
          await Promise.allSettled(pending);
        }
      });

    test("a deletion waits for an issue that holds the series, and promises by what it left", async () => {
      const scenario = await seedScenario();
      await issue(scenario, scenario.plainSeller);
      const second = await issue(scenario, scenario.plainSeller);
      await issue(scenario, scenario.plainSeller);
      await setCounter(scenario, 1);
      const racing = await seedDraft(scenario, scenario.plainSeller);
      const answers = await removeWhileHeld(scenario, second, {
        hold: async (tx) => {
          const given = await allocateNumber(
            tx,
            scenario.seriesId,
            new Date("2026-12-01T00:00:00Z"),
            { id: racing, sellerProfileId: scenario.plainSeller },
          );
          expect(given.unwrap().number).toBe("INV-004");
        },
      });
      // Read before the wait, the counter would still lead to INV-002.
      expect(answers).toMatchObject([{ numberRelease: "gap" }]);
      expect(await counterOf(scenario)).toBe(4);
    });

    test("a deletion waits for a change of the default series, and promises by the new one", async () => {
      const scenario = await seedScenario();
      const first = await issue(scenario, scenario.plainSeller);
      await issue(scenario, scenario.plainSeller);
      const answers = await removeWhileHeld(scenario, first, {
        hold: async (tx) => {
          await lockNumberSeriesSettings(tx, {
            organizationId: scenario.orgId,
            documentType: "invoice",
          });
        },
        change: async (tx) => {
          await tx.insert(numberSeries).values({
            organizationId: scenario.orgId,
            sellerProfileId: scenario.plainSeller,
            documentType: "invoice",
            name: "New invoices",
            pattern: "INV-{SEQ}",
            padding: 3,
            isDefault: true,
          });
        },
      });
      expect(answers).toMatchObject([{ numberRelease: "next_reuses" }]);
      expect(await issuedNumbers(scenario, 1)).toEqual(["INV-001"]);
    });

    test("a deletion and a switch back to the series of its number do not block each other", async () => {
      const scenario = await seedScenario();
      const first = await issue(scenario, scenario.plainSeller);
      const other = createSafeId<"numberSeries">();
      // A deletion locks its two series in this order, the switch the other way.
      expect(scenario.seriesId < other).toBe(true);
      const setDefault = async (
        tx: Transaction,
        id: SafeId<"numberSeries">,
        isDefault: boolean,
      ) => {
        await tx
          .update(numberSeries)
          .set({ isDefault })
          .where(eq(numberSeries.id, id));
      };
      await scoped(scenario)(async (tx) => {
        await setDefault(tx, scenario.seriesId, false);
        await tx.insert(numberSeries).values({
          id: other,
          organizationId: scenario.orgId,
          documentType: "invoice",
          name: "Other invoices",
          pattern: "OTHER-{SEQ}",
          padding: 3,
          isDefault: true,
        });
      });
      const answers = await removeWhileHeld(scenario, first, {
        hold: async (tx) => {
          await lockNumberSeriesSettings(tx, {
            organizationId: scenario.orgId,
            documentType: "invoice",
          });
          await setDefault(tx, other, false);
        },
        change: async (tx) => {
          await setDefault(tx, scenario.seriesId, true);
        },
      });
      expect(answers).toMatchObject([{ numberRelease: "next_reuses" }]);
    });

    test("a number past the last one a series can count to is not promised", async () => {
      const scenario = await seedScenario();
      const setPattern = async (pattern: string) =>
        await scoped(scenario)(
          async (tx) =>
            await tx
              .update(numberSeries)
              .set({ pattern })
              .where(eq(numberSeries.id, scenario.seriesId)),
        );
      await setPattern("INV-9999999{SEQ}");
      const id = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(id)).toBe("INV-9999999001");
      await setPattern("INV-{SEQ}");
      expect(await releaseOf(scenario, id)).toBe("gap");
    });

    test("a typed number is deleted while the invoice the series gave it to is deleted", async () => {
      const scenario = await seedScenario();
      const typed = await seedDraft(scenario, scenario.vatSeller);
      await db
        .update(invoices)
        .set({ invoiceNumber: "INV-001" })
        .where(eq(invoices.id, typed));
      expect(await transition(scenario, typed, "finalize")).toEqual({
        id: typed,
      });
      const owner = await issuedElsewhere(scenario, scenario.plainSeller);
      const allocation = {
        organizationId: scenario.orgId,
        seriesId: scenario.seriesId,
        documentType: "invoice" as const,
        number: "INV-001",
        issuedAt: new Date("2026-12-01T00:00:00Z"),
        invoiceId: owner,
      };
      await scoped(scenario)(
        async (tx) =>
          await tx.insert(numberSeriesAllocations).values(allocation),
      );
      const answers = await removeWhileHeld(scenario, typed, {
        hold: async (tx) => {
          await lockNumberSeriesSettings(tx, allocation);
        },
        change: async (tx) => {
          await tx
            .delete(numberSeriesAllocations)
            .where(eq(numberSeriesAllocations.invoiceId, owner));
        },
      });
      expect(answers).toMatchObject([
        { deleted: true, numberRelease: "manual" },
      ]);
    });

    test("the last number of an earlier period is not promised to the next invoice", async () => {
      const scenario = await seedScenario();
      await scoped(scenario)(
        async (tx) =>
          await tx
            .update(numberSeries)
            .set({ pattern: "Y{YYYY}-{SEQ}" })
            .where(eq(numberSeries.id, scenario.seriesId)),
      );
      const id = await seedDraft(scenario, scenario.plainSeller);
      await db
        .update(invoices)
        .set({
          invoiceDate: "2001-12-01",
          taxableSupplyDate: "2001-11-30",
          dueDate: "2001-12-15",
        })
        .where(eq(invoices.id, id));
      expect(await transition(scenario, id, "finalize")).toEqual({ id });
      expect(await numberOf(id)).toBe("Y2001-001");
      expect(await releaseOf(scenario, id)).toBe("later_reuses");
    });

    test("the same number typed by hand in another matter never releases the series number", async () => {
      const scenario = await seedScenario();
      const owner = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(owner)).toBe("INV-001");
      const otherMatter = createSafeId<"workspace">();
      await db.insert(workspaces).values({
        id: otherMatter,
        organizationId: scenario.orgId,
        name: "Other matter",
        reference: "OTH",
      });
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId: otherMatter,
        userId: scenario.userId,
      });
      const other = { ...scenario, wsId: otherMatter };
      const typed = await seedDraft(other, scenario.plainSeller);
      await db
        .update(invoices)
        .set({
          invoiceNumber: "INV-001",
          numberDuplicate: true,
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date(testClock.now()),
        })
        .where(eq(invoices.id, typed));
      expect(await removalOf(other, typed)).toEqual({
        type: "deletable-unsent",
        invoiceNumber: "INV-001",
        numberRelease: "still_used",
      });
      expect(
        await remove(other, typed, {
          reason: "Typed the wrong number",
          confirm: "deletable-unsent",
        }),
      ).toEqual({
        deleted: true,
        removal: "deletable-unsent",
        numberRelease: "still_used",
      });
      expect(await allocatedNumbers(scenario)).toEqual(["INV-001"]);
      expect(await counterOf(scenario)).toBe(1);
      expect(await numberOf(owner)).toBe("INV-001");
      const next = await issue(scenario, scenario.plainSeller);
      expect(await numberOf(next)).toBe("INV-002");
    });

    test("an invoice issued without a recorded issue time is not deleted as a draft", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.vatSeller);
      await transition(scenario, id, "send");
      await db
        .update(invoices)
        .set({ finalizedAt: null })
        .where(eq(invoices.id, id));
      expect(await removalOf(scenario, id)).toEqual({ type: "correct-only" });
      expect(await remove(scenario, id, {})).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });
      expect(await numberOf(id)).toBe("INV-001");
    });

    test("an invoice with a negative line is not corrected automatically", async () => {
      const scenario = await seedScenario();
      const id = await seedDraft(scenario, scenario.vatSeller);
      await scoped(scenario)(async (tx) => {
        await tx.insert(invoiceLines).values({
          organizationId: scenario.orgId,
          workspaceId: scenario.wsId,
          invoiceId: id,
          position: 1,
          description: "Discount",
          quantity: "1",
          unit: null,
          unitPrice: cents(2000),
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
          netAmount: cents(-2000),
          vatAmount: cents(-420),
          grossAmount: cents(-2420),
          source: "manual",
        });
      });
      expect(await transition(scenario, id, "finalize")).toEqual({ id });
      await transition(scenario, id, "send");
      expect(await removalOf(scenario, id)).toMatchObject({
        type: "blocked",
        reason: "negative_lines",
      });
      expect(await correct(scenario, id)).toMatchObject({
        code: 409,
        response: { code: "invoice_removal_blocked" },
      });
    });

    test("an issued invoice needs the confirmed removal and a reason", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.vatSeller);
      expect(await remove(scenario, id, {})).toMatchObject({
        code: 409,
        response: { code: "invoice_removal_changed" },
      });
      expect(
        await remove(scenario, id, {
          reason: "x",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_removal_changed" },
      });
      expect(
        await remove(scenario, id, {
          reason: "  ",
          confirm: "deletable-unsent",
        }),
      ).toMatchObject({
        code: 422,
        response: { code: "invoice_removal_reason_required" },
      });
      expect(await numberOf(id)).toBe("INV-001");
      expect(await allocatedNumbers(scenario)).toEqual(["INV-001"]);
    });

    test("a reverted draft of an issued invoice is still deleted as issued", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.vatSeller);
      expect(await transition(scenario, id, "revert_to_draft")).toEqual({ id });
      expect(await removalOf(scenario, id)).toEqual({
        type: "deletable-unsent",
        invoiceNumber: "INV-001",
        numberRelease: "next_reuses",
      });
      expect(
        await remove(scenario, id, {
          reason: "Started over",
          confirm: "deletable-unsent",
        }),
      ).toMatchObject({ deleted: true, numberRelease: "next_reuses" });
      expect(await counterOf(scenario)).toBe(0);
      expect(await numberOf(await issue(scenario, scenario.vatSeller))).toBe(
        "INV-001",
      );
    });

    test("a sent invoice of a seller that is not a VAT payer deletes once its payments are voided", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.plainSeller);
      expect(await transition(scenario, id, "send")).toEqual({ id });
      const paymentId = createSafeId<"invoicePayment">();
      await scoped(scenario)(async (tx) => {
        await tx.insert(invoicePayments).values({
          id: paymentId,
          organizationId: scenario.orgId,
          invoiceId: id,
          amount: cents(100),
          paidOn: "2026-12-05",
          method: "bank_transfer",
          origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
          recordedBy: scenario.userId,
        });
      });
      expect(await removalOf(scenario, id)).toMatchObject({
        type: "blocked",
        reason: "active_payments",
      });
      expect(
        await remove(scenario, id, {
          reason: "Sent in error",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_removal_blocked" },
      });

      await scoped(scenario)(async (tx) => {
        await tx
          .update(invoicePayments)
          .set({
            voidedAt: new Date(testClock.now()),
            voidedBy: scenario.userId,
          })
          .where(eq(invoicePayments.id, paymentId));
      });
      expect(await removalOf(scenario, id)).toEqual({
        type: "deletable-sent-non-vat",
        invoiceNumber: "INV-001",
        numberRelease: "next_reuses",
      });
      expect(
        await remove(scenario, id, {
          reason: "Sent in error",
          confirm: "deletable-unsent",
        }),
      ).toMatchObject({ response: { code: "invoice_removal_changed" } });
      const events: AuditEvent[] = [];
      expect(
        await remove(
          scenario,
          id,
          { reason: "Sent in error", confirm: "deletable-sent-non-vat" },
          { events },
        ),
      ).toEqual({
        deleted: true,
        removal: "deletable-sent-non-vat",
        numberRelease: "next_reuses",
      });
      expect(await numberOf(id)).toBeUndefined();
      expect(
        await db
          .select({ id: invoicePayments.id })
          .from(invoicePayments)
          .where(eq(invoicePayments.id, paymentId)),
      ).toEqual([]);
      expect(
        events.find((event) => event.action === AUDIT_ACTION.DELETE)?.metadata,
      ).toMatchObject({
        removal: "deletable-sent-non-vat",
        reason: "Sent in error",
      });
    });

    test("a VAT payer's sent invoice is refused delete and corrected by a credit note and a linked draft", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.vatSeller);
      expect(await transition(scenario, id, "send")).toEqual({ id });
      expect(await removalOf(scenario, id)).toEqual({ type: "correct-only" });
      expect(
        await remove(scenario, id, {
          reason: "Wrong rate",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });

      const events: AuditEvent[] = [];
      const corrected = await correct(scenario, id, events);
      if (!("creditNoteId" in corrected)) {
        panic(`Expected a correction, got ${JSON.stringify(corrected)}`);
      }
      const rows = await db
        .select({
          id: invoices.id,
          status: invoices.status,
          documentType: invoices.documentType,
          originalInvoiceId: invoices.originalInvoiceId,
          correctsInvoiceId: invoices.correctsInvoiceId,
          sellerProfileId: invoices.sellerProfileId,
          buyerName: invoices.buyerName,
          buyerCity: invoices.buyerCity,
          invoiceDate: invoices.invoiceDate,
          taxableSupplyDate: invoices.taxableSupplyDate,
          dueDate: invoices.dueDate,
          totalAmount: invoices.totalAmount,
          invoiceNumber: invoices.invoiceNumber,
        })
        .from(invoices)
        .where(
          inArray(invoices.id, [
            corrected.creditNoteId,
            corrected.replacementInvoiceId,
          ]),
        );
      const credit = rows.find((row) => row.id === corrected.creditNoteId);
      const replacement = rows.find(
        (row) => row.id === corrected.replacementInvoiceId,
      );
      expect(credit).toMatchObject({
        status: INVOICE_STATUS.DRAFT,
        documentType: "credit_note",
        originalInvoiceId: id,
        sellerProfileId: scenario.vatSeller,
        buyerName: ISSUABLE_BUYER_PARTICULARS.buyerName,
        buyerCity: ISSUABLE_BUYER_PARTICULARS.buyerCity,
        invoiceDate: "2026-12-08",
        taxableSupplyDate: "2026-12-08",
        totalAmount: -12_100,
      });
      expect(replacement).toMatchObject({
        status: INVOICE_STATUS.DRAFT,
        documentType: "invoice",
        originalInvoiceId: null,
        correctsInvoiceId: id,
        sellerProfileId: scenario.vatSeller,
        buyerName: ISSUABLE_BUYER_PARTICULARS.buyerName,
        buyerCity: ISSUABLE_BUYER_PARTICULARS.buyerCity,
        invoiceDate: "2026-12-01",
        taxableSupplyDate: "2026-11-30",
        dueDate: "2026-12-15",
        totalAmount: 12_100,
        invoiceNumber: null,
      });
      const replacementLines = await scoped(scenario)(
        async (tx) =>
          await tx
            .select({
              description: invoiceLines.description,
              quantity: invoiceLines.quantity,
              unitPrice: invoiceLines.unitPrice,
              netAmount: invoiceLines.netAmount,
              vatRateBps: invoiceLines.vatRateBps,
              source: invoiceLines.source,
            })
            .from(invoiceLines)
            .where(eq(invoiceLines.invoiceId, corrected.replacementInvoiceId)),
      );
      expect(replacementLines).toEqual([
        {
          description: "Legal services",
          quantity: "2.0000",
          unitPrice: cents(5000),
          netAmount: cents(10_000),
          vatRateBps: 2100,
          source: "manual",
        },
      ]);
      expect(
        events.some(
          (event) =>
            event.resourceId === id &&
            event.changes !== undefined &&
            event.changes !== null &&
            "correctedBy" in event.changes,
        ),
      ).toBe(true);
      expect(
        events.find(
          (event) =>
            event.action === AUDIT_ACTION.CREATE &&
            event.resourceId === corrected.replacementInvoiceId,
        )?.metadata,
      ).toMatchObject({ correctsInvoiceId: id });

      // The draft credit note now holds the original; a second correction
      // and any delete are refused until it is dealt with.
      expect(await removalOf(scenario, id)).toMatchObject({
        type: "blocked",
        reason: "draft_credit_note",
      });
      expect(await correct(scenario, id)).toMatchObject({
        code: 409,
        response: { code: "invoice_removal_blocked" },
      });
      expect(
        await transition(scenario, corrected.creditNoteId, "finalize"),
      ).toMatchObject({ id: corrected.creditNoteId });
      expect(await removalOf(scenario, id)).toMatchObject({
        type: "blocked",
        reason: "issued_credit_note",
      });
      // The replacement is an ordinary draft: it finalizes with the next number.
      expect(
        await transition(scenario, corrected.replacementInvoiceId, "finalize"),
      ).toEqual({ id: corrected.replacementInvoiceId });
      expect(await numberOf(corrected.replacementInvoiceId)).toBe("INV-002");
    });

    const recordSend = async (
      scenario: Scenario,
      invoiceId: SafeId<"invoice">,
      deliveryStatus:
        "pending" | "partial" | "failed" | "withdrawn_in_transport",
    ) => {
      const sendId = createSafeId<"invoiceSend">();
      const recipients = ["client@example.test", "office@example.test"];
      await scoped(scenario)(async (tx) => {
        // A send is recorded pending before any email leaves, then completed.
        await tx.insert(invoiceSends).values({
          id: sendId,
          organizationId: scenario.orgId,
          invoiceId,
          sentByUserId: scenario.userId,
          recipients,
          language: "en",
          replyTo: `${scenario.userId}@example.test`,
          tokenHash: hashInvoiceLinkToken(createInvoiceLinkToken()),
          deliveryStatus: "pending",
        });
        switch (deliveryStatus) {
          case "pending":
            break;
          case "partial":
            await tx
              .update(invoiceSends)
              .set({
                deliveryStatus,
                failedRecipients: ["office@example.test"],
              })
              .where(eq(invoiceSends.id, sendId));
            break;
          case "failed":
            // A failed send's link is revoked in the write that records it.
            await tx
              .update(invoiceSends)
              .set({
                deliveryStatus,
                failedRecipients: recipients,
                revokedAt: new Date(testClock.now()),
              })
              .where(eq(invoiceSends.id, sendId));
            break;
          case "withdrawn_in_transport":
            // The link was revoked while the provider accepted the email:
            // completion records `failed` with only the refused recipients,
            // here none (`recordDelivery` in sends/create.ts).
            await tx
              .update(invoiceSends)
              .set({
                deliveryStatus: "failed",
                failedRecipients: [],
                revokedAt: new Date(testClock.now()),
              })
              .where(eq(invoiceSends.id, sendId));
            break;
          default:
            deliveryStatus satisfies never;
        }
      });
    };

    test("an email every recipient refused is no delivery; a pending or partial one is", async () => {
      const scenario = await seedScenario();
      const refused = await issue(scenario, scenario.vatSeller);
      await recordSend(scenario, refused, "failed");
      expect(await removalOf(scenario, refused)).toEqual({
        type: "deletable-unsent",
        invoiceNumber: "INV-001",
        numberRelease: "next_reuses",
      });

      // A pending send may have left before its outcome was recorded.
      const pending = await issue(scenario, scenario.vatSeller);
      await recordSend(scenario, pending, "failed");
      await recordSend(scenario, pending, "pending");
      expect(await removalOf(scenario, pending)).toEqual({
        type: "correct-only",
      });
      expect(
        await remove(scenario, pending, {
          reason: "Not sent yet",
          confirm: "deletable-unsent",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });
      expect(await numberOf(pending)).toBe("INV-002");

      const partial = await issue(scenario, scenario.vatSeller);
      await recordSend(scenario, partial, "partial");
      expect(await removalOf(scenario, partial)).toEqual({
        type: "correct-only",
      });

      // Recorded failed, yet the provider accepted the email before the
      // link was withdrawn: the client may have it.
      const withdrawn = await issue(scenario, scenario.vatSeller);
      await recordSend(scenario, withdrawn, "withdrawn_in_transport");
      expect(await removalOf(scenario, withdrawn)).toEqual({
        type: "correct-only",
      });
      expect(
        await remove(scenario, withdrawn, {
          reason: "Link withdrawn",
          confirm: "deletable-unsent",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });
      expect(await numberOf(withdrawn)).toBe("INV-004");
    });

    const issuedSellerVatPayerOf = async (invoiceId: SafeId<"invoice">) =>
      (
        await db.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: { issuedSellerVatPayer: true },
        })
      )?.issuedSellerVatPayer;

    test("a delivered invoice is withdrawn as a non-VAT payer's by its seller's status at issue, confirmed by its lines", async () => {
      const scenario = await seedScenario();
      const vatInvoice = await issue(scenario, scenario.vatSeller);
      expect(await transition(scenario, vatInvoice, "send")).toEqual({
        id: vatInvoice,
      });
      const plainInvoice = await issue(scenario, scenario.plainSeller);
      expect(await transition(scenario, plainInvoice, "send")).toEqual({
        id: plainInvoice,
      });
      expect(await removalOf(scenario, plainInvoice)).toEqual({
        type: "deletable-sent-non-vat",
        invoiceNumber: "INV-002",
        numberRelease: "next_reuses",
      });
      // A VAT payer billing every line as not a VAT payer still issues a tax
      // document.
      const mislabelled = await seedDraft(scenario, scenario.vatSeller);
      await scoped(scenario)(async (tx) => {
        await tx
          .update(invoiceLines)
          .set({
            vatRateBps: 0,
            vatTreatment: "not_vat_payer",
            vatAmount: cents(0),
            grossAmount: cents(10_000),
          })
          .where(eq(invoiceLines.invoiceId, mislabelled));
      });
      expect(await transition(scenario, mislabelled, "finalize")).toEqual({
        id: mislabelled,
      });
      expect(await transition(scenario, mislabelled, "send")).toEqual({
        id: mislabelled,
      });
      expect(await removalOf(scenario, mislabelled)).toEqual({
        type: "correct-only",
      });
      // Issued, not yet sent: reverted and issued again after the change below.
      const reissued = await issue(scenario, scenario.plainSeller);
      expect(await issuedSellerVatPayerOf(vatInvoice)).toBe(true);
      expect(await issuedSellerVatPayerOf(mislabelled)).toBe(true);
      expect(await issuedSellerVatPayerOf(plainInvoice)).toBe(false);
      expect(await issuedSellerVatPayerOf(reissued)).toBe(false);
      // Both sellers change their VAT registration after delivery.
      await scoped(scenario)(async (tx) => {
        await tx
          .update(sellerProfiles)
          .set({ vatPayer: false })
          .where(eq(sellerProfiles.id, scenario.vatSeller));
        await tx
          .update(sellerProfiles)
          .set({ vatPayer: true, vatId: "DE987654321" })
          .where(eq(sellerProfiles.id, scenario.plainSeller));
      });
      // A VAT payer at issue stays one, whatever its lines and its current
      // profile say.
      for (const id of [vatInvoice, mislabelled]) {
        expect(await removalOf(scenario, id)).toEqual({ type: "correct-only" });
        expect(
          await remove(scenario, id, {
            reason: "Deregistered",
            confirm: "deletable-sent-non-vat",
          }),
        ).toMatchObject({
          code: 409,
          response: { code: "invoice_correction_required" },
        });
      }
      expect(await numberOf(vatInvoice)).toBe("INV-001");
      expect(await numberOf(mislabelled)).toBe("INV-003");
      // A non-payer at issue stays one after its seller registers for VAT.
      expect(await removalOf(scenario, plainInvoice)).toMatchObject({
        type: "deletable-sent-non-vat",
        invoiceNumber: "INV-002",
      });
      expect(
        await remove(scenario, plainInvoice, {
          reason: "Sent in error",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({ deleted: true, removal: "deletable-sent-non-vat" });
      expect(await numberOf(plainInvoice)).toBeUndefined();
      // Issued as a non-payer's, reverted, and issued again after its seller
      // registered: the document the client receives is a VAT payer's.
      expect(await transition(scenario, reissued, "revert_to_draft")).toEqual({
        id: reissued,
      });
      expect(await transition(scenario, reissued, "finalize")).toEqual({
        id: reissued,
      });
      expect(await issuedSellerVatPayerOf(reissued)).toBe(true);
      expect(await transition(scenario, reissued, "send")).toEqual({
        id: reissued,
      });
      expect(await removalOf(scenario, reissued)).toEqual({
        type: "correct-only",
      });
      expect(
        await remove(scenario, reissued, {
          reason: "Registered for VAT",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });
    });

    test("an issue withdrawn by a revert during its send keeps the VAT status it was issued under", async () => {
      const scenario = await seedScenario();
      // A VAT payer billing every line as not a VAT payer.
      const id = await seedDraft(scenario, scenario.vatSeller);
      await scoped(scenario)(async (tx) => {
        await tx
          .update(invoiceLines)
          .set({
            vatRateBps: 0,
            vatTreatment: "not_vat_payer",
            vatAmount: cents(0),
            grossAmount: cents(10_000),
          })
          .where(eq(invoiceLines.invoiceId, id));
      });
      expect(await transition(scenario, id, "finalize")).toEqual({ id });
      // The email may already be with the client when the revert withdraws it.
      await recordSend(scenario, id, "pending");
      expect(await transition(scenario, id, "revert_to_draft")).toEqual({ id });
      await scoped(scenario)(async (tx) => {
        await tx
          .update(sellerProfiles)
          .set({ vatPayer: false })
          .where(eq(sellerProfiles.id, scenario.vatSeller));
      });
      expect(await transition(scenario, id, "finalize")).toEqual({ id });
      expect(await issuedSellerVatPayerOf(id)).toBe(true);
      expect(await removalOf(scenario, id)).toEqual({ type: "correct-only" });
      expect(
        await remove(scenario, id, {
          reason: "Deregistered",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });
    });

    test("an issued invoice reverted to draft keeps its seller", async () => {
      const scenario = await seedScenario();
      // A draft never issued still takes another seller.
      const draft = await seedDraft(scenario, scenario.plainSeller);
      expect(await changeSeller(scenario, draft, scenario.vatSeller)).toEqual({
        id: draft,
      });
      const id = await issue(scenario, scenario.plainSeller);
      expect(await issuedSellerVatPayerOf(id)).toBe(false);
      expect(await transition(scenario, id, "revert_to_draft")).toEqual({ id });
      expect(
        await changeSeller(scenario, id, scenario.vatSeller),
      ).toMatchObject({
        code: 409,
        response: {
          code: "invoice_issued_identity_locked",
          message:
            "Document type, original invoice, seller, and assigned number cannot be cleared or changed after finalize",
        },
      });
      expect(
        (
          await db.query.invoices.findFirst({
            where: { id: { eq: id } },
            columns: { sellerProfileId: true },
          })
        )?.sellerProfileId,
      ).toBe(scenario.plainSeller);
      expect(await transition(scenario, id, "finalize")).toEqual({ id });
      expect(await transition(scenario, id, "send")).toEqual({ id });
      expect(await removalOf(scenario, id)).toMatchObject({
        type: "deletable-sent-non-vat",
      });
    });

    test("a delivered invoice issued before the seller's status was recorded counts as a VAT payer's", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.plainSeller);
      expect(await transition(scenario, id, "send")).toEqual({ id });
      // Invoices issued before the status was recorded hold none.
      await scoped(scenario)(async (tx) => {
        await tx
          .update(invoices)
          .set({ issuedSellerVatPayer: null })
          .where(eq(invoices.id, id));
      });
      expect(await removalOf(scenario, id)).toEqual({ type: "correct-only" });
      expect(
        await remove(scenario, id, {
          reason: "Sent in error",
          confirm: "deletable-sent-non-vat",
        }),
      ).toMatchObject({
        code: 409,
        response: { code: "invoice_correction_required" },
      });
      expect(await numberOf(id)).toBe("INV-001");
    });

    test("a VAT invoice in a foreign currency is not corrected into a credit note that cannot be issued", async () => {
      const scenario = await seedScenario();
      const czechSeller = createSafeId<"sellerProfile">();
      await scoped(scenario)(async (tx) => {
        await tx.insert(sellerProfiles).values({
          id: czechSeller,
          organizationId: scenario.orgId,
          legalName: "Czech VAT payer",
          ...ISSUABLE_SELLER_PARTICULARS,
          country: "CZ",
          defaultCurrency: "CZK",
          vatPayer: true,
          vatId: "CZ12345678",
        });
      });
      // Issued and delivered as stored rows: issuing in EUR needs the
      // official exchange rate, which this suite does not fetch.
      const delivered = async (currency: string, invoiceNumber: string) => {
        const id = await seedDraft(scenario, czechSeller, "invoice", currency);
        await db
          .update(invoices)
          .set({
            invoiceNumber,
            status: INVOICE_STATUS.SENT,
            finalizedAt: new Date(testClock.now()),
            sentAt: new Date(testClock.now()),
          })
          .where(eq(invoices.id, id));
        return id;
      };
      const inEuro = await delivered("EUR", "CZ-001");
      expect(await removalOf(scenario, inEuro)).toMatchObject({
        type: "blocked",
        reason: "foreign_currency_credit_note",
      });
      expect(await correct(scenario, inEuro)).toMatchObject({
        code: 409,
        response: { code: "invoice_removal_blocked" },
      });
      expect(
        await db
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.originalInvoiceId, inEuro)),
      ).toEqual([]);

      const inCrowns = await delivered("CZK", "CZ-002");
      expect(await removalOf(scenario, inCrowns)).toEqual({
        type: "correct-only",
      });
    });

    test("a correction retried after deleting only its draft credit note keeps the one replacement", async () => {
      const scenario = await seedScenario();
      const id = await issue(scenario, scenario.vatSeller);
      expect(await transition(scenario, id, "send")).toEqual({ id });
      const first = await correct(scenario, id);
      if (!("creditNoteId" in first)) {
        panic(`Expected a correction, got ${JSON.stringify(first)}`);
      }
      expect(await remove(scenario, first.creditNoteId, {})).toMatchObject({
        deleted: true,
        removal: "deletable-draft",
      });
      expect(await removalOf(scenario, id)).toEqual({ type: "correct-only" });

      const events: AuditEvent[] = [];
      const retried = await correct(scenario, id, events);
      if (!("creditNoteId" in retried)) {
        panic(`Expected a correction, got ${JSON.stringify(retried)}`);
      }
      expect(retried.replacementInvoiceId).toBe(first.replacementInvoiceId);
      expect(retried.creditNoteId).not.toBe(first.creditNoteId);
      expect(
        await db
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.correctsInvoiceId, id)),
      ).toEqual([{ id: first.replacementInvoiceId }]);
      expect(
        events.some(
          (event) =>
            event.action === AUDIT_ACTION.CREATE &&
            event.resourceId === first.replacementInvoiceId,
        ),
      ).toBe(false);
      expect(await removalOf(scenario, id)).toMatchObject({
        type: "blocked",
        reason: "draft_credit_note",
      });
    });

    /** A delivered invoice that bills one recorded entry. */
    const seedDeliveredWork = async () => {
      const scenario = await seedScenario();
      const original = await seedDraft(scenario, scenario.vatSeller);
      const entry = createSafeId<"timeEntry">();
      await db.insert(timeEntries).values({
        id: entry,
        organizationId: scenario.orgId,
        workspaceId: scenario.wsId,
        userId: scenario.userId,
        dateWorked: "2026-11-30",
        timezoneId: "UTC",
        durationMinutes: 120,
        billedMinutes: 120,
        rateAtEntry: cents(5000),
        currency: "EUR",
        narrative: "Legal services",
        status: BILLING_STATUS.BILLED,
        invoiceId: original,
      });
      await db
        .update(invoiceLines)
        .set({ source: INVOICE_LINE_SOURCE.TIME_ENTRY, timeEntryId: entry })
        .where(eq(invoiceLines.invoiceId, original));
      for (const action of ["finalize", "send"] as const) {
        // db-await-in-loop: an invoice is issued before it is sent.
        expect(await transition(scenario, original, action)).toEqual({
          id: original,
        });
      }
      const placeOfWork = async () => ({
        entry: await db.query.timeEntries.findFirst({
          where: { id: { eq: entry } },
          columns: { status: true, invoiceId: true },
        }),
        released:
          (
            await db.query.invoiceLines.findFirst({
              where: { invoiceId: { eq: original } },
              columns: { releasedAt: true },
            })
          )?.releasedAt instanceof Date,
      });
      return { scenario, original, placeOfWork };
    };

    /** The same invoice, corrected: a draft credit note and replacement. */
    const seedCorrectedWork = async () => {
      const { scenario, original, placeOfWork } = await seedDeliveredWork();
      const correction = await correct(scenario, original);
      if (!("creditNoteId" in correction)) {
        return panic(
          `Expected a correction, got ${JSON.stringify(correction)}`,
        );
      }
      const creditNoteStatus = async () =>
        (
          await db.query.invoices.findFirst({
            where: { id: { eq: correction.creditNoteId } },
            columns: { status: true },
          })
        )?.status;
      return {
        ...correction,
        scenario,
        original,
        placeOfWork,
        creditNoteStatus,
      };
    };

    const FREED = {
      entry: { status: BILLING_STATUS.APPROVED, invoiceId: null },
      released: true,
    };
    const RACES = 4;

    test("voiding the credit note while the replacement is deleted frees the work only if the credit note stands", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        await Promise.all(
          Array.from({ length: RACES }, async () => {
            const work = await seedCorrectedWork();
            const { scenario, original, creditNoteId } = work;
            expect(
              await transition(scenario, creditNoteId, "finalize"),
            ).toEqual({ id: creditNoteId });
            const [deleted, voided] = await Promise.all([
              remove(
                scenario,
                work.replacementInvoiceId,
                {},
                { connection: openClient().db },
              ),
              transition(scenario, creditNoteId, "void", {
                connection: openClient().db,
              }),
            ]);
            expect(deleted).toMatchObject({ deleted: true });
            if ((await work.creditNoteStatus()) === INVOICE_STATUS.VOID) {
              expect(voided).toEqual({ id: creditNoteId });
              expect(await work.placeOfWork()).toEqual({
                entry: { status: BILLING_STATUS.BILLED, invoiceId: original },
                released: false,
              });
              return;
            }
            expect(voided).toMatchObject({
              code: 409,
              response: { code: "credit_note_released_work" },
            });
            expect(await work.placeOfWork()).toEqual(FREED);
          }),
        );
      });
    });

    const issuedState = async (invoiceId: SafeId<"invoice">) =>
      (
        await db.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: { status: true },
        })
      )?.status;

    test("a replacement waits for a credit note that is being issued", async () => {
      const work = await seedCorrectedWork();
      const { scenario, creditNoteId, replacementInvoiceId } = work;
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const holder = openClient();
        const issuer = openClient();
        const pidOf = async (client: typeof holder) =>
          (
            await client.sql<{ pid: number }[]>`select pg_backend_pid() as pid`
          ).at(0)?.pid ?? panic("The session has no process id");
        const pair = {
          waitingPid: await pidOf(issuer),
          holdingPid: await pidOf(holder),
        };
        const pending: Promise<unknown>[] = [];
        try {
          await holder.db.transaction(async (tx) => {
            await tx
              .update(invoices)
              .set({
                status: INVOICE_STATUS.FINALIZED,
                invoiceNumber: `CN-${creditNoteId}`,
                finalizedAt: new Date(testClock.now()),
              })
              .where(eq(invoices.id, creditNoteId));
            pending.push(
              transition(scenario, replacementInvoiceId, "finalize", {
                connection: issuer.db,
              }),
            );
            await waitForBlockedPid(observer, pair);
          });
          expect(await Promise.all(pending)).toEqual([
            { id: replacementInvoiceId },
          ]);
        } finally {
          await Promise.allSettled(pending);
        }
      });
      expect(await issuedState(replacementInvoiceId)).toBe(
        INVOICE_STATUS.FINALIZED,
      );
    });

    test("issuing the replacement while its credit note is voided lets only one through", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        await Promise.all(
          Array.from({ length: RACES }, async () => {
            const work = await seedCorrectedWork();
            const { scenario, creditNoteId, replacementInvoiceId } = work;
            expect(
              await transition(scenario, creditNoteId, "finalize"),
            ).toEqual({ id: creditNoteId });
            const [voided, replaced] = await Promise.all([
              transition(scenario, creditNoteId, "void", {
                connection: openClient().db,
              }),
              transition(scenario, replacementInvoiceId, "finalize", {
                connection: openClient().db,
              }),
            ]);
            if ((await work.creditNoteStatus()) === INVOICE_STATUS.VOID) {
              expect(voided).toEqual({ id: creditNoteId });
              expect(replaced).toMatchObject({
                code: 409,
                response: { code: "correction_credit_note_first" },
              });
              expect(await issuedState(replacementInvoiceId)).toBe(
                INVOICE_STATUS.DRAFT,
              );
              return;
            }
            expect(voided).toMatchObject({
              code: 409,
              response: { code: "credit_note_replacement_issued" },
            });
            expect(replaced).toEqual({ id: replacementInvoiceId });
          }),
        );
      });
    });

    test("issuing the credit note while the replacement is deleted frees the work in either order", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        await Promise.all(
          Array.from({ length: RACES }, async () => {
            const work = await seedCorrectedWork();
            const { scenario, creditNoteId } = work;
            const [deleted, issued] = await Promise.all([
              remove(
                scenario,
                work.replacementInvoiceId,
                {},
                { connection: openClient().db },
              ),
              transition(scenario, creditNoteId, "finalize", {
                connection: openClient().db,
              }),
            ]);
            expect(deleted).toMatchObject({ deleted: true });
            expect(issued).toEqual({ id: creditNoteId });
            expect(await work.placeOfWork()).toEqual(FREED);
          }),
        );
      });
    });

    test.each([
      { action: "void", first: "correct" },
      { action: "void", first: "take back" },
      { action: "revert_to_draft", first: "correct" },
      { action: "revert_to_draft", first: "take back" },
    ] as const)(
      "correcting an invoice against $action, started with $first: one of them is refused",
      async ({ action, first }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          await Promise.all(
            Array.from({ length: RACES }, async () => {
              const { scenario, original, placeOfWork } =
                await seedDeliveredWork();
              if (action === "revert_to_draft") {
                // Delivered, yet in the status an invoice is reverted from.
                await db
                  .update(invoices)
                  .set({ status: INVOICE_STATUS.FINALIZED })
                  .where(eq(invoices.id, original));
              }
              const startCorrection = async () =>
                await correct(scenario, original, [], openClient().db);
              const startTakingBack = async () =>
                await transition(scenario, original, action, {
                  connection: openClient().db,
                });
              const correctFirst = async () => {
                const correcting = startCorrection();
                const takingBack = startTakingBack();
                return [await correcting, await takingBack] as const;
              };
              const takeBackFirst = async () => {
                const takingBack = startTakingBack();
                const correcting = startCorrection();
                return [await correcting, await takingBack] as const;
              };
              const [corrected, takenBack] =
                first === "correct"
                  ? await correctFirst()
                  : await takeBackFirst();
              if ("creditNoteId" in corrected) {
                expect(takenBack).toMatchObject({
                  code: 409,
                  response: { code: "invoice_replacement_live" },
                });
              } else {
                expect(corrected).toMatchObject({ code: 409 });
                expect(takenBack).toEqual({ id: original });
              }
              expect(await placeOfWork()).toEqual(
                "creditNoteId" in corrected || action === "revert_to_draft"
                  ? {
                      entry: {
                        status: BILLING_STATUS.BILLED,
                        invoiceId: original,
                      },
                      released: false,
                    }
                  : FREED,
              );
            }),
          );
        });
      },
    );

    test("an advance deducted by a final invoice is blocked", async () => {
      const scenario = await seedScenario();
      const advance = await issue(scenario, scenario.plainSeller, "advance");
      const finalInvoice = await seedDraft(scenario, scenario.plainSeller);
      await scoped(scenario)(async (tx) => {
        await tx.insert(invoicePayments).values({
          organizationId: scenario.orgId,
          invoiceId: advance,
          amount: cents(1210),
          paidOn: "2026-12-02",
          method: "bank_transfer",
          origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
          recordedBy: scenario.userId,
        });
        await tx.insert(invoiceAdvanceDeductions).values({
          organizationId: scenario.orgId,
          invoiceId: finalInvoice,
          advanceInvoiceId: advance,
          advanceNumber: "ADV-001",
          advanceIssueDate: "2026-12-01",
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
          netAmount: cents(1000),
          vatAmount: cents(210),
          grossAmount: cents(1210),
        });
      });
      expect(await removalOf(scenario, advance)).toMatchObject({
        type: "blocked",
        reason: "advance_deducted",
      });
      expect(
        await remove(scenario, advance, {
          reason: "x",
          confirm: "deletable-unsent",
        }),
      ).toMatchObject({ response: { code: "invoice_removal_blocked" } });
      expect(await numberOf(advance)).toBe("ADV-001");
    });

    test("concurrent finalizes and deletes of the last number never reuse a live number", async () => {
      await assertProperty(
        "concurrent finalizes and deletes of the last number never reuse a live number",
        fc.property(
          fc.array(fc.constantFrom("finalize", "delete-last", "delete-any"), {
            minLength: 3,
            maxLength: 8,
          }),
          fc.integer({ min: 2, max: 4 }),
          async (operations, parallel) => {
            const scenario = await seedScenario();
            const live: SafeId<"invoice">[] = [];
            await withGatedTestClients(databaseUrl, async ({ openClient }) => {
              for (const operation of operations) {
                if (operation === "finalize") {
                  const drafts = await Promise.all(
                    Array.from(
                      { length: parallel },
                      async () => await seedDraft(scenario, scenario.vatSeller),
                    ),
                  );
                  // db-await-in-loop: each generated step runs its finalizes concurrently, then checks the invariant.
                  const outcomes = await Promise.all(
                    drafts.map(
                      async (draft) =>
                        await transition(scenario, draft, "finalize", {
                          connection: openClient().db,
                        }),
                    ),
                  );
                  expect(outcomes).toEqual(
                    drafts.map((draft) => ({ id: draft })),
                  );
                  live.push(...drafts);
                } else if (live.length > 0) {
                  const numbers = (await Promise.all(live.map(numberOf))).map(
                    (number) => number ?? panic("Live invoice lost its number"),
                  );
                  const index =
                    operation === "delete-last"
                      ? numbers.indexOf(
                          numbers.toSorted(compareCodeUnit).at(-1) ??
                            panic("Live invoices hold numbers"),
                        )
                      : 0;
                  const target = live.splice(index, 1).at(0);
                  const racing = await seedDraft(scenario, scenario.vatSeller);
                  if (target !== undefined) {
                    // db-await-in-loop: the delete races a finalize in the same series.
                    const [deleted, finalized] = await Promise.all([
                      remove(
                        scenario,
                        target,
                        { reason: "Generated", confirm: "deletable-unsent" },
                        { connection: openClient().db },
                      ),
                      transition(scenario, racing, "finalize", {
                        connection: openClient().db,
                      }),
                    ]);
                    expect(deleted).toMatchObject({ deleted: true });
                    expect(finalized).toEqual({ id: racing });
                    live.push(racing);
                  }
                }
                // db-await-in-loop: the invariant must hold after every generated step.
                const liveNumbers = (await Promise.all(live.map(numberOf)))
                  .map(
                    (number) => number ?? panic("Live invoice lost its number"),
                  )
                  .toSorted();
                expect(new Set(liveNumbers).size).toBe(liveNumbers.length);
                expect(await allocatedNumbers(scenario)).toEqual(liveNumbers);
                const counter = await counterOf(scenario);
                const highest = liveNumbers.at(-1);
                expect(counter).toBeGreaterThanOrEqual(
                  highest === undefined ? 0 : Number(highest.slice(4)),
                );
              }
            });
          },
        ),
        { numRuns: 6 },
      );
    });
  });
}
