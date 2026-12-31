import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { cents } from "@stll/money";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import {
  contacts,
  featureEnrolments,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  requestIdempotencyReceipts,
  sellerProfiles,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  createSafeDb,
  createScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import createClientInvoice from "@/api/handlers/client-invoices/create";
import createInvoice from "@/api/handlers/invoices/create";
import readInvoiceById from "@/api/handlers/invoices/get";
import createInvoiceLine from "@/api/handlers/invoices/lines/create";
import deleteInvoiceLine from "@/api/handlers/invoices/lines/delete";
import { createInvoicePdfExport } from "@/api/handlers/invoices/pdf/export";
import transitionInvoice from "@/api/handlers/invoices/transition";
import { HttpStatusResponse } from "@/api/http/status";
import {
  createDraftInvoice,
  createInvoiceInput,
} from "@/api/lib/billing/invoice-create-operation";
import { loadInvoiceExport } from "@/api/lib/billing/invoice-export-records";
import {
  insertInvoiceLines,
  lockDraftInvoiceForLines,
  manualLineDraft,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
import {
  invoiceInMatter,
  invoiceMatterShare,
} from "@/api/lib/billing/invoice-scope";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockInvoiceInStatus,
  withInvoiceMatterLocks,
} from "@/api/lib/db/aggregate-lock";
import type { AcquiredInvoiceMatterLocks } from "@/api/lib/db/aggregate-lock";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { fingerprintRequest } from "@/api/lib/idempotency/request-receipts";
import { LIMITS } from "@/api/lib/limits";
import {
  authorizedMemberRole,
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { BILLING_TOOL_SET } from "@/api/mcp/billing-tools";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
  type TestHandlerContextOverrides,
} from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
} from "@/api/tests/helpers/issuing-seller";
import { deleteMatterBillingRecords } from "@/api/tests/helpers/matter-billing-cleanup";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";
import { clientInvoicePrefillScalingScenario } from "@/api/tests/read-scaling/client-invoice-prefill";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";

const expectSqlState = async (
  operation: PromiseLike<unknown>,
  sqlState: string,
) => {
  const result = await Result.tryPromise(async () => await operation);
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(getPgErrorCode(result.error)).toBe(sqlState);
  }
};

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgres) {
  describe.skip("client invoice constraints and visibility (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("client invoice constraints and visibility (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const orgIds: SafeId<"organization">[] = [];
    const userIds: SafeId<"user">[] = [];

    cleanUp(async () => {
      if (orgIds.length > 0) {
        await deleteMatterBillingRecords(db, { organizationIds: orgIds });
        await db
          .delete(workspaces)
          .where(inArray(workspaces.organizationId, orgIds));
        await deleteOrganizationsForTest(db, orgIds);
      }
      if (userIds.length > 0) {
        await db.delete(user).where(inArray(user.id, userIds));
      }
    });

    const scoped = (
      { orgId }: { orgId: SafeId<"organization"> },
      userId: SafeId<"user">,
    ) =>
      createMembershipScopedDb(markRlsDatabase(db), {
        organizationId: orgId,
        userId,
        serverValidatedWorkspaceIds: [],
      });

    type LineOptions = {
      organizationId: SafeId<"organization">;
      workspaceId: SafeId<"workspace">;
      invoiceId: SafeId<"invoice">;
      position?: number;
    };
    const lineValues = ({
      organizationId,
      workspaceId,
      invoiceId,
      position = 0,
    }: LineOptions) => ({
      id: createSafeId<"invoiceLine">(),
      organizationId,
      workspaceId,
      invoiceId,
      position,
      description: "Legal services",
      quantity: "1.0000",
      unit: "h",
      unitPrice: cents(100),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat" as const,
      netAmount: cents(100),
      vatAmount: cents(21),
      grossAmount: cents(121),
      source: "manual" as const,
    });
    // invoice_lines forces row security on its owner, so valid lines are
    // written by the organization owner through the application role.
    const insertLine = async ({
      ownerId,
      ...options
    }: LineOptions & { ownerId: SafeId<"user"> }) => {
      const values = lineValues(options);
      await scoped(
        { orgId: options.organizationId },
        ownerId,
      )(async (tx) => {
        await tx.insert(invoiceLines).values(values);
      });
      return values.id;
    };
    // The client guard runs before row security checks, so it rejects even a
    // root write before the policy is consulted.
    const insertRootLine = async (options: LineOptions) => {
      await db.insert(invoiceLines).values(lineValues(options));
    };

    const seedScenario = async () => {
      const orgId = mintAuthProviderId<"organization">();
      const clientId = createSafeId<"contact">();
      const otherClientId = createSafeId<"contact">();
      const firstMatterId = createSafeId<"workspace">();
      const secondMatterId = createSafeId<"workspace">();
      const otherClientMatterId = createSafeId<"workspace">();
      const invoiceId = createSafeId<"invoice">();
      const actors = {
        partial: mintAuthProviderId<"user">(),
        full: mintAuthProviderId<"user">(),
        owner: mintAuthProviderId<"user">(),
        admin: mintAuthProviderId<"user">(),
      };
      orgIds.push(orgId);
      userIds.push(...Object.values(actors));
      await db.insert(user).values(
        Object.values(actors).map((id) => ({
          id,
          name: "Invoice visibility",
          email: `${id}@example.test`,
          emailVerified: true,
        })),
      );
      await db.insert(organization).values({
        id: orgId,
        name: "Invoice visibility",
        slug: orgId,
        createdAt: new Date(),
      });
      await recordNewOrganizationAccessState(db, {
        organizationId: orgId,
        now: new Date(),
      });
      await db.insert(member).values(
        Object.entries(actors).map(([kind, userId]) => ({
          id: mintAuthProviderIdValue(),
          organizationId: orgId,
          userId,
          role: kind === "owner" || kind === "admin" ? kind : "member",
          billingAccess: kind === "full" || kind === "partial",
          createdAt: new Date(),
        })),
      );
      await db.insert(featureEnrolments).values(
        Object.values(actors).map((userId) => ({
          organizationId: orgId,
          userId,
          featureId: "time-billing" as const,
        })),
      );
      await insertOwnerContacts(
        db,
        [clientId, otherClientId].map((id) => ({
          id,
          organizationId: orgId,
          type: "organization" as const,
          displayName: "Invoice client",
        })),
      );
      await db.insert(workspaces).values(
        [
          { id: firstMatterId, clientId },
          { id: secondMatterId, clientId },
          { id: otherClientMatterId, clientId: otherClientId },
        ].map(({ id, clientId: matterClientId }) => ({
          id,
          clientId: matterClientId,
          organizationId: orgId,
          name: "Invoice matter",
          reference: id,
        })),
      );
      await db.insert(workspaceMembers).values(
        [
          { workspaceId: firstMatterId, userId: actors.partial },
          { workspaceId: firstMatterId, userId: actors.full },
          { workspaceId: secondMatterId, userId: actors.full },
        ].map((value) => ({ id: createSafeId<"workspaceMember">(), ...value })),
      );
      await db.insert(invoices).values({
        id: invoiceId,
        organizationId: orgId,
        clientId,
        workspaceId: null,
        invoiceDate: "2026-10-15",
        currency: "EUR",
      });
      const firstLineId = await insertLine({
        organizationId: orgId,
        workspaceId: firstMatterId,
        invoiceId,
        ownerId: actors.owner,
      });
      const secondLineId = await insertLine({
        organizationId: orgId,
        workspaceId: secondMatterId,
        invoiceId,
        position: 1,
        ownerId: actors.owner,
      });
      return {
        orgId,
        clientId,
        otherClientId,
        firstMatterId,
        secondMatterId,
        otherClientMatterId,
        invoiceId,
        firstLineId,
        secondLineId,
        actors,
      };
    };
    type InvoiceEditScope = {
      tx: Transaction;
      scenario: Awaited<ReturnType<typeof seedScenario>>;
      invoiceId: SafeId<"invoice">;
      workspaceId: SafeId<"workspace">;
    };
    const acquireInvoiceEdit = async ({
      tx,
      scenario,
      invoiceId,
      workspaceId,
    }: InvoiceEditScope) => {
      const guarded = await guardRunningTimeEntries({
        tx,
        organizationId: scenario.orgId,
        workspaceId,
        actorUserId: scenario.actors.owner,
        selection: { type: "invoice", invoiceId, runningCheck: "additional" },
      });
      if (guarded.isErr()) {
        throw guarded.error;
      }
      return guarded.value;
    };
    const appendManualLine = async ({
      tx,
      scenario,
      invoiceId,
      workspaceId,
      matterLocks,
    }: InvoiceEditScope & { matterLocks: AcquiredInvoiceMatterLocks }) => {
      const scope = { invoiceId, organizationId: scenario.orgId, workspaceId };
      const recordAuditEvent = async () => {};
      const invoice = await lockDraftInvoiceForLines(
        tx,
        { ...scope, matterLocks },
        recordAuditEvent,
      );
      if (invoice.isErr()) {
        throw invoice.error;
      }
      if (invoice.value === undefined) {
        throw new HandlerError({
          status: 409,
          message: "Invoice matters changed; reload and try again",
        });
      }
      const draft = manualLineDraft({
        description: "Concurrent addition",
        quantity: "1",
        unit: null,
        unitPrice: cents(100),
        vatRateBps: 2100,
        vatTreatment: "domestic_vat",
        exemptionReason: null,
      });
      if (draft.isErr()) {
        throw draft.error;
      }
      const inserted = await insertInvoiceLines(tx, scope, [draft.value], {
        recordAuditEvent,
      });
      if (inserted.isErr()) {
        throw inserted.error;
      }
      const totals = await recalculateInvoiceTotals(
        tx,
        scope,
        recordAuditEvent,
      );
      if (totals.isErr()) {
        throw totals.error;
      }
    };

    const prefillContext = (
      scenario: Awaited<ReturnType<typeof seedScenario>>,
      userId: SafeId<"user"> = scenario.actors.owner,
    ) =>
      createTestHandlerContext<
        Parameters<
          typeof clientInvoicePrefillScalingScenario.definition.handler
        >[0]
      >({
        safeDb: createMembershipSafeDb(markRlsDatabase(db), {
          organizationId: scenario.orgId,
          userId,
          serverValidatedWorkspaceIds: [],
        }),
        scopedDb: NO_DB,
        audit: NO_AUDIT,
        session: { activeOrganizationId: scenario.orgId },
        user: { id: userId },
        params: { clientId: scenario.clientId },
        query: {},
        request: new Request(
          `https://example.test/v1/client-invoices/${scenario.clientId}/prefill`,
        ),
        route: "/v1/client-invoices/:clientId/prefill",
      });

    test("client invoice replay follows current matter membership", async () => {
      const scenario = await seedScenario();
      const userId = scenario.actors.full;
      const organizationId = scenario.orgId;
      const body = {
        invoiceDate: "2026-10-15",
        currency: "EUR",
        matters: [scenario.firstMatterId, scenario.secondMatterId].map(
          (workspaceId) => ({
            workspaceId,
            timeEntryIds: [createSafeId<"timeEntry">()],
            expenseIds: [],
          }),
        ),
      };
      const params = { clientId: scenario.clientId };
      const route = "/v1/client-invoices/:clientId";
      const key = createSafeId<"requestIdempotencyReceipt">();
      const response = { id: scenario.invoiceId };
      await scoped(
        scenario,
        userId,
      )(
        async (tx) =>
          await tx.insert(requestIdempotencyReceipts).values({
            id: createSafeId<"requestIdempotencyReceipt">(),
            organizationId,
            userId,
            idempotencyKey: key,
            route,
            requestFingerprint: fingerprintRequest({
              method: "PUT",
              route,
              body,
              params,
              query: {},
            }),
            state: "completed",
            claimedAt: new Date(),
            completedAt: new Date(),
            responseCode: 200,
            responseBody: response,
          }),
      );

      const invoke = async () =>
        await createClientInvoice.handler(
          createTestHandlerContext<
            Parameters<typeof createClientInvoice.handler>[0]
          >({
            audit: NO_AUDIT,
            scopedDb: scoped(scenario, userId),
            safeDb: createMembershipSafeDb(markRlsDatabase(db), {
              organizationId,
              userId,
              serverValidatedWorkspaceIds: [],
            }),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("member", true),
            featureAccessSnapshot: enrolledTimeBillingSnapshot({
              organizationId,
              userId,
            }),
            params,
            body,
            query: {},
            route,
            request: new Request(
              `https://example.test/v1/client-invoices/${params.clientId}`,
              { method: "PUT", headers: { "Idempotency-Key": key } },
            ),
          }),
        );
      const available = await invoke();
      expect(available).toBeInstanceOf(Response);
      if (!(available instanceof Response)) {
        panic("Expected stored invoice response");
      }
      expect(available.headers.get("Idempotency-Replayed")).toBe("true");
      expect(await available.json()).toEqual(response);
      await db
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.userId, userId),
            eq(workspaceMembers.workspaceId, scenario.secondMatterId),
          ),
        );
      const unavailable = await invoke();
      expect(unavailable).toBeInstanceOf(HttpStatusResponse);
      if (!(unavailable instanceof HttpStatusResponse)) {
        panic("Expected current matter access refusal");
      }
      expect(unavailable.code).toBe(404);
      expect(unavailable.response).toMatchObject({
        message: "Some client matters were not found or are inaccessible",
      });
    });

    test.each(["exempt", "not_vat_payer"] as const)(
      "finalization checks a Polish %s basis in every client-invoice matter",
      async (vatTreatment) => {
        const scenario = await seedScenario();
        const sellerProfileId = createSafeId<"sellerProfile">();
        await scoped(
          scenario,
          scenario.actors.owner,
        )(async (tx) => {
          await tx.insert(sellerProfiles).values({
            id: sellerProfileId,
            organizationId: scenario.orgId,
            legalName: "Invoice seller",
            ...ISSUABLE_SELLER_PARTICULARS,
            country: "PL",
            vatPayer: vatTreatment !== "not_vat_payer",
            vatId: "PL3607739190",
            defaultCurrency: "PLN",
          });
        });
        await db
          .update(invoices)
          .set({
            sellerProfileId,
            invoiceNumber: `PL-${scenario.invoiceId}`,
            currency: "PLN",
            ...ISSUABLE_BUYER_PARTICULARS,
            taxableSupplyDate: "2026-06-23",
          })
          .where(eq(invoices.id, scenario.invoiceId));
        const scope = scoped(scenario, scenario.actors.full);
        await scope(async (tx) => {
          await tx
            .update(invoiceLines)
            .set({
              vatTreatment,
              vatRateBps: 0,
              vatAmount: cents(0),
              grossAmount: cents(100),
              exemptionReason: "Statutory exemption basis",
            })
            .where(eq(invoiceLines.invoiceId, scenario.invoiceId));
          await tx
            .update(invoiceLines)
            .set({ exemptionReason: null })
            .where(eq(invoiceLines.id, scenario.secondLineId));
        });
        const events: unknown[] = [];
        const matterIds = [scenario.firstMatterId, scenario.secondMatterId];
        const context = createTestHandlerContext<
          Parameters<typeof transitionInvoice.handler>[0]
        >({
          safeDb: createMembershipSafeDb(markRlsDatabase(db), {
            organizationId: scenario.orgId,
            userId: scenario.actors.full,
            serverValidatedWorkspaceIds: [],
          }),
          scopedDb: scope,
          audit: async (_tx, event) => {
            events.push(event);
          },
          memberRole: sessionMemberRole("member", true),
          session: { activeOrganizationId: scenario.orgId },
          user: { id: scenario.actors.full },
          workspaceId: scenario.firstMatterId,
          params: {
            workspaceId: scenario.firstMatterId,
            invoiceId: scenario.invoiceId,
          },
          body: { action: "finalize" },
          getActiveWorkspaceIds: async () => matterIds,
          getAccessibleWorkspaces: async () =>
            matterIds.map((id) => ({ id, status: "active" })),
          getWorkspaceAccess: async (id: SafeId<"workspace">) =>
            matterIds.includes(id) ? { id, status: "active" } : null,
          pinServerValidatedWorkspaceId: (id: SafeId<"workspace">) =>
            matterIds.includes(id),
        });
        expect(await transitionInvoice.handler(context)).toMatchObject({
          code: 409,
          response: {
            code: "invoice_exemption_reason_missing",
            issues: [
              expect.objectContaining({ path: "invoice.exemptionReason" }),
            ],
          },
        });
        expect(events).toEqual([]);
        expect(
          await scope(
            async (tx) =>
              await tx.query.invoices.findFirst({
                where: { id: { eq: scenario.invoiceId } },
                columns: { status: true, finalizedAt: true },
              }),
          ),
        ).toEqual({ status: INVOICE_STATUS.DRAFT, finalizedAt: null });
        await scope(async (tx) => {
          await tx
            .update(invoiceLines)
            .set({ exemptionReason: "Statutory exemption basis" })
            .where(eq(invoiceLines.id, scenario.secondLineId));
        });
        expect(await transitionInvoice.handler(context)).toEqual({
          id: scenario.invoiceId,
        });
        expect(
          await scope(
            async (tx) =>
              await tx.query.invoices.findFirst({
                where: { id: { eq: scenario.invoiceId } },
                columns: { status: true, totalAmount: true },
              }),
          ),
        ).toEqual({
          status: INVOICE_STATUS.FINALIZED,
          totalAmount: cents(200),
        });
      },
    );

    const matterInvoiceRequest = (
      scenario: Awaited<ReturnType<typeof seedScenario>>,
      userId: SafeId<"user">,
      memberRole: ReturnType<typeof sessionMemberRole>,
    ) => {
      const organizationId = scenario.orgId;
      const workspaceId = scenario.firstMatterId;
      const key = createSafeId<"requestIdempotencyReceipt">();
      const audited: unknown[] = [];
      const invoke = async (
        requestBody: Parameters<typeof createInvoice.handler>[0]["body"],
      ) =>
        await createInvoice.handler(
          createTestHandlerContext<Parameters<typeof createInvoice.handler>[0]>(
            {
              audit: async (_tx, event) => {
                audited.push(event);
              },
              scopedDb: scoped(scenario, userId),
              safeDb: createMembershipSafeDb(markRlsDatabase(db), {
                organizationId,
                userId,
                serverValidatedWorkspaceIds: [],
              }),
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              memberRole,
              featureAccessSnapshot: enrolledTimeBillingSnapshot({
                organizationId,
                userId,
              }),
              workspaceId,
              params: { workspaceId },
              body: requestBody,
              query: {},
              route: "/v1/invoices/:workspaceId",
              set: { headers: {} },
              request: new Request(
                `https://example.test/v1/invoices/${workspaceId}`,
                { method: "PUT", headers: { "Idempotency-Key": key } },
              ),
            },
          ),
        );
      return { invoke, audited };
    };

    test("a matter invoice create replays its first draft for a repeated key and refuses another body under it", async () => {
      const scenario = await seedScenario();
      const organizationId = scenario.orgId;
      const workspaceId = scenario.firstMatterId;
      const body = {
        invoiceDate: "2026-10-16",
        currency: "EUR",
        timeEntryIds: [],
      } satisfies Parameters<typeof createInvoice.handler>[0]["body"];
      const { invoke, audited } = matterInvoiceRequest(
        scenario,
        scenario.actors.full,
        sessionMemberRole("member", true),
      );
      const matterDrafts = async () =>
        await db.query.invoices.findMany({
          where: {
            organizationId: { eq: organizationId },
            workspaceId: { eq: workspaceId },
          },
          columns: { id: true },
        });

      const first = await invoke(body);
      if (first instanceof Response || !("id" in first)) {
        panic("Expected the first create to return its draft", {
          result: first,
        });
      }
      const auditedByCreate = audited.length;
      expect(auditedByCreate).toBeGreaterThan(0);
      // The response was lost; the composer retries with the same key.
      const replayed = await invoke(body);
      if (!(replayed instanceof Response)) {
        panic("Expected the retry to replay the first draft", {
          result: replayed,
        });
      }
      expect(replayed.headers.get("Idempotency-Replayed")).toBe("true");
      expect(await replayed.json()).toMatchObject({ id: first.id });
      expect(await matterDrafts()).toEqual([{ id: first.id }]);
      expect(audited).toHaveLength(auditedByCreate);

      const changed = await invoke({ ...body, invoiceDate: "2026-10-17" });
      if (!(changed instanceof HttpStatusResponse)) {
        panic("Expected a changed body under the same key to be refused", {
          result: changed,
        });
      }
      expect(changed.code).toBe(422);
      expect(await matterDrafts()).toEqual([{ id: first.id }]);
      expect(audited).toHaveLength(auditedByCreate);
    });

    test("client prefill keeps its selected matters and query cost as other client matters grow", async () => {
      const scenario = await seedScenario();
      const unrelatedMatters = Array.from({ length: 199 }, () => {
        const id = createSafeId<"workspace">();
        return {
          id,
          organizationId: scenario.orgId,
          clientId: scenario.otherClientId,
          name: "Unrelated client matter",
          reference: id,
        };
      });
      // The fixture already has one other-client matter: these populations
      // contain exactly 10 and 200, while the requested client keeps two.
      await db.insert(workspaces).values(unrelatedMatters.slice(0, 9));
      // Admission stores its feature snapshot on the request context. Each
      // measured request starts cold instead of inheriting an earlier read.
      const at10 = await clientInvoicePrefillScalingScenario.measure(
        prefillContext(scenario),
      );
      await db.insert(workspaces).values(unrelatedMatters.slice(9));
      const at200 = await clientInvoicePrefillScalingScenario.measure(
        prefillContext(scenario),
      );
      const expectedMatters = [scenario.firstMatterId, scenario.secondMatterId];
      for (const measurement of [at10, at200]) {
        expect(measurement.rows).toBe(2);
        expect(measurement.matterIds).toEqual(
          expect.arrayContaining(expectedMatters),
        );
        expect(measurement.statements).toBeGreaterThan(0);
        expect(measurement.transactionRoundTrips).toBeGreaterThan(0);
      }
      expect(readScalingViolations({ small: at10, large: at200 })).toEqual([]);
    });

    test("selected matter growth shares source queries and refuses per-matter overflow", async () => {
      const scenario = await seedScenario();
      const entryValues = [scenario.firstMatterId, scenario.secondMatterId].map(
        (workspaceId) => ({
          id: createSafeId<"timeEntry">(),
          organizationId: scenario.orgId,
          workspaceId,
          userId: scenario.actors.owner,
          dateWorked: "2026-09-10",
          timezoneId: "UTC",
          durationMinutes: 60,
          billedMinutes: 60,
          rateAtEntry: cents(100),
          currency: "EUR",
          status: "approved" as const,
          narrative: "Selected work",
        }),
      );
      await db.insert(timeEntries).values(entryValues);
      const context = prefillContext(scenario);
      await db
        .update(workspaces)
        .set({ status: "archived" })
        .where(eq(workspaces.id, scenario.secondMatterId));
      const atOne = await clientInvoicePrefillScalingScenario.measure(
        prefillContext(scenario),
      );
      await db
        .update(workspaces)
        .set({ status: "active" })
        .where(eq(workspaces.id, scenario.secondMatterId));
      const atTwo = await clientInvoicePrefillScalingScenario.measure(
        prefillContext(scenario),
      );
      const additional = Array.from(
        { length: LIMITS.clientInvoiceMatters - 2 },
        () => {
          const id = createSafeId<"workspace">();
          return {
            id,
            organizationId: scenario.orgId,
            clientId: scenario.clientId,
            name: "Selected matter",
            reference: id,
          };
        },
      );
      await db.insert(workspaces).values(additional);
      const atLimit = await clientInvoicePrefillScalingScenario.measure(
        prefillContext(scenario),
      );
      expect([atOne.rows, atTwo.rows, atLimit.rows]).toEqual([
        1,
        2,
        LIMITS.clientInvoiceMatters,
      ]);
      expect(atOne.statements).toBeGreaterThan(0);
      expect(atTwo.statements).toBe(atOne.statements);
      expect(atLimit.statements).toBe(atOne.statements);
      expect(atLimit.transactionRoundTrips).toBe(atOne.transactionRoundTrips);
      const selected =
        await clientInvoicePrefillScalingScenario.definition.handler(context);
      if (selected instanceof HttpStatusResponse) {
        panic("Selected client invoice prefill must succeed");
      }
      for (const entry of entryValues) {
        expect(
          selected.matters.find(
            ({ workspaceId }) => workspaceId === entry.workspaceId,
          ),
        ).toMatchObject({
          workspaceId: entry.workspaceId,
          prefill: {
            taxableSupplyDate: entry.dateWorked,
            timeEntries: [
              {
                id: entry.id,
                rateAtEntry: entry.rateAtEntry,
                timekeeperName: "Invoice visibility",
              },
            ],
            expenses: [],
          },
        });
      }
      // Overflow on the final selected matter must not become an empty or
      // truncated successful group after earlier matters have been loaded.
      const last =
        additional.at(-1) ?? panic("Selected-matter limit fixture is empty");
      const sourceEntry =
        entryValues.at(0) ?? panic("Selected source fixture is empty");
      await db.insert(timeEntries).values(
        Array.from({ length: LIMITS.invoiceSourceItemsPerKind + 1 }, () => ({
          ...sourceEntry,
          id: createSafeId<"timeEntry">(),
          workspaceId: last.id,
        })),
      );
      expect(
        await clientInvoicePrefillScalingScenario.definition.handler(context),
      ).toMatchObject({
        code: 409,
        response: { code: "too_many_unbilled_items" },
      });
    });

    test("organization deletion cascades through contacts, matters and client-linked invoices", async () => {
      const scenario = await seedScenario();
      // A contact cannot disappear while its invoice remains; an organization
      // deletion removes both in one statement, regardless of cascade order.
      await expectSqlState(
        withOwnerOrganizationScope(
          db,
          scenario.orgId,
          async (tx) =>
            await tx.delete(contacts).where(eq(contacts.id, scenario.clientId)),
        ),
        "23001",
      );
      await deleteOrganizationsForTest(db, [scenario.orgId]);
      expect(
        await db
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, scenario.orgId)),
      ).toEqual([]);
      expect(
        await withOwnerOrganizationScope(
          db,
          scenario.orgId,
          async (tx) =>
            await tx
              .select({ id: contacts.id })
              .from(contacts)
              .where(eq(contacts.organizationId, scenario.orgId)),
        ),
      ).toEqual([]);
      expect(
        await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.organizationId, scenario.orgId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.organizationId, scenario.orgId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: invoiceLines.id })
          .from(invoiceLines)
          .where(eq(invoiceLines.organizationId, scenario.orgId)),
      ).toEqual([]);
    });

    test("opposite client-invoice additions acquire their complete matter union first", async () => {
      const scenario = await seedScenario();
      await scoped(
        scenario,
        scenario.actors.owner,
      )(
        async (tx) =>
          await tx
            .delete(invoiceLines)
            .where(eq(invoiceLines.id, scenario.secondLineId)),
      );
      const otherInvoiceId = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id: otherInvoiceId,
        organizationId: scenario.orgId,
        clientId: scenario.clientId,
        workspaceId: null,
        invoiceDate: "2026-10-15",
        currency: "EUR",
      });
      await insertLine({
        organizationId: scenario.orgId,
        workspaceId: scenario.secondMatterId,
        invoiceId: otherInvoiceId,
        ownerId: scenario.actors.owner,
      });
      let aLocks: AcquiredInvoiceMatterLocks | undefined;
      let bLocks: AcquiredInvoiceMatterLocks | undefined;
      const owner = scoped(scenario, scenario.actors.owner);
      await withInterleaving({
        databaseUrl,
        a: {
          transaction: owner,
          steps: [
            {
              name: "guard",
              run: async (tx) => {
                aLocks = await acquireInvoiceEdit({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.secondMatterId,
                });
              },
            },
            {
              name: "append",
              run: async (tx) =>
                await appendManualLine({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.secondMatterId,
                  matterLocks:
                    aLocks ?? panic("Missing first invoice lock plan"),
                }),
            },
          ],
        },
        b: {
          transaction: owner,
          steps: [
            {
              name: "guard",
              run: async (tx) => {
                bLocks = await acquireInvoiceEdit({
                  tx,
                  scenario,
                  invoiceId: otherInvoiceId,
                  workspaceId: scenario.firstMatterId,
                });
              },
            },
            {
              name: "append",
              run: async (tx) =>
                await appendManualLine({
                  tx,
                  scenario,
                  invoiceId: otherInvoiceId,
                  workspaceId: scenario.firstMatterId,
                  matterLocks:
                    bLocks ?? panic("Missing second invoice lock plan"),
                }),
            },
          ],
        },
        schedules: [
          [
            "a.guard",
            "b.guard",
            "a.append",
            "a.commit",
            "b.append",
            "b.commit",
          ],
        ],
        reset: async () => {},
        readState: async () =>
          await owner(
            async (tx) =>
              await tx
                .select({
                  invoiceId: invoiceLines.invoiceId,
                  workspaceId: invoiceLines.workspaceId,
                })
                .from(invoiceLines)
                .where(
                  inArray(invoiceLines.invoiceId, [
                    scenario.invoiceId,
                    otherInvoiceId,
                  ]),
                ),
          ),
        invariant: ({ outcomes, blocked, state }) => {
          expect(blocked).toContain("b.guard");
          expect(outcomes.a.status).toBe("committed");
          expect(outcomes.b.status).toBe("committed");
          for (const invoiceId of [scenario.invoiceId, otherInvoiceId]) {
            expect(
              state
                .filter((line) => line.invoiceId === invoiceId)
                .map((line) => line.workspaceId)
                .toSorted(),
            ).toEqual(
              [scenario.firstMatterId, scenario.secondMatterId].toSorted(),
            );
          }
        },
      });
    });

    test("the running guard refuses expanded participation while its first matter acquisition waits", async () => {
      const scenario = await seedScenario();
      await scoped(
        scenario,
        scenario.actors.owner,
      )(
        async (tx) =>
          await tx
            .delete(invoiceLines)
            .where(eq(invoiceLines.id, scenario.secondLineId)),
      );
      const thirdMatterId = createSafeId<"workspace">();
      await db.insert(workspaces).values({
        id: thirdMatterId,
        organizationId: scenario.orgId,
        clientId: scenario.clientId,
        name: "Concurrent destination",
        reference: thirdMatterId,
      });
      let bLocks: AcquiredInvoiceMatterLocks | undefined;
      const owner = scoped(scenario, scenario.actors.owner);
      await withInterleaving({
        databaseUrl,
        a: {
          transaction: owner,
          steps: [
            {
              name: "guard",
              run: async (tx) => {
                await acquireInvoiceEdit({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: thirdMatterId,
                });
              },
            },
          ],
        },
        b: {
          transaction: owner,
          steps: [
            {
              name: "guard",
              run: async (tx) => {
                bLocks = await acquireInvoiceEdit({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.secondMatterId,
                });
              },
            },
            {
              name: "append",
              run: async (tx) =>
                await appendManualLine({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.secondMatterId,
                  matterLocks: bLocks ?? panic("Missing writer lock plan"),
                }),
            },
          ],
        },
        schedules: [["b.guard", "a.guard", "b.append", "b.commit", "a.commit"]],
        reset: async () => {},
        readState: async () =>
          await owner(
            async (tx) =>
              await tx
                .select({ workspaceId: invoiceLines.workspaceId })
                .from(invoiceLines)
                .where(eq(invoiceLines.invoiceId, scenario.invoiceId)),
          ),
        invariant: ({ outcomes, blocked, state }) => {
          expect(blocked).toContain("a.guard");
          expect(outcomes.a.status).toBe("app-error");
          if (outcomes.a.status === "app-error") {
            expect(resolveHandlerError(outcomes.a.error)).toMatchObject({
              status: 409,
              code: "invoice_participation_changed",
            });
          }
          expect(outcomes.b.status).toBe("committed");
          expect(state.map((line) => line.workspaceId).toSorted()).toEqual(
            [scenario.firstMatterId, scenario.secondMatterId].toSorted(),
          );
        },
      });
    });

    test("an empty invoice's acquired plan rejects later expansion before any added matter lock", async () => {
      const scenario = await seedScenario();
      await scoped(
        scenario,
        scenario.actors.owner,
      )(
        async (tx) =>
          await tx
            .delete(invoiceLines)
            .where(eq(invoiceLines.invoiceId, scenario.invoiceId)),
      );
      let aLocks: AcquiredInvoiceMatterLocks | undefined;
      const owner = scoped(scenario, scenario.actors.owner);
      await withInterleaving({
        databaseUrl,
        a: {
          transaction: owner,
          steps: [
            {
              name: "guard",
              run: async (tx) => {
                aLocks = await acquireInvoiceEdit({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.firstMatterId,
                });
              },
            },
            {
              name: "append",
              run: async (tx) =>
                await appendManualLine({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.firstMatterId,
                  matterLocks:
                    aLocks ?? panic("Missing empty-invoice lock plan"),
                }),
            },
          ],
        },
        b: {
          transaction: owner,
          steps: [
            {
              name: "append",
              run: async (tx) => {
                const matterLocks = await acquireInvoiceEdit({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.secondMatterId,
                });
                await appendManualLine({
                  tx,
                  scenario,
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.secondMatterId,
                  matterLocks,
                });
              },
            },
          ],
        },
        schedules: [
          ["a.guard", "b.append", "b.commit", "a.append", "a.commit"],
        ],
        reset: async () => {},
        readState: async () =>
          await owner(
            async (tx) =>
              await tx
                .select({ workspaceId: invoiceLines.workspaceId })
                .from(invoiceLines)
                .where(eq(invoiceLines.invoiceId, scenario.invoiceId)),
          ),
        invariant: ({ outcomes, blocked, state }) => {
          expect(outcomes.a.status).toBe("app-error");
          if (outcomes.a.status === "app-error") {
            expect(resolveHandlerError(outcomes.a.error)?.status).toBe(409);
          }
          expect(outcomes.b.status).toBe("committed");
          expect(blocked).not.toContain("a.append");
          expect(state).toEqual([{ workspaceId: scenario.secondMatterId }]);
        },
      });
    });

    test("a newly participating matter invalidates a lock set acquired from an older snapshot", async () => {
      const scenario = await seedScenario();
      const thirdMatterId = createSafeId<"workspace">();
      await db.insert(workspaces).values({
        id: thirdMatterId,
        organizationId: scenario.orgId,
        clientId: scenario.clientId,
        name: "New participating matter",
        reference: thirdMatterId,
      });
      const owner = scoped(scenario, scenario.actors.owner);
      await withInterleaving({
        databaseUrl,
        a: {
          transaction: owner,
          steps: [
            {
              name: "edit",
              run: async (tx) => {
                const invoice = await lockInvoiceInStatus(tx, {
                  invoiceId: scenario.invoiceId,
                  workspaceId: scenario.firstMatterId,
                  status: "draft",
                  matterLocks: { type: "acquire" },
                });
                if (invoice === undefined) {
                  throw new HandlerError({
                    status: 409,
                    message: "Invoice changed; reload and try again",
                  });
                }
                await tx
                  .update(invoices)
                  .set({ notes: "Edited from a stale matter snapshot" })
                  .where(eq(invoices.id, scenario.invoiceId));
              },
            },
          ],
        },
        b: {
          transaction: owner,
          steps: [
            {
              name: "lock",
              run: async (tx) => {
                await withInvoiceMatterLocks(tx, [
                  scenario.firstMatterId,
                  scenario.secondMatterId,
                  thirdMatterId,
                ]);
              },
            },
            {
              name: "attach",
              run: async (tx) => {
                await tx.insert(invoiceLines).values(
                  lineValues({
                    organizationId: scenario.orgId,
                    workspaceId: thirdMatterId,
                    invoiceId: scenario.invoiceId,
                    position: 2,
                  }),
                );
              },
            },
          ],
        },
        schedules: [["b.lock", "a.edit", "b.attach", "b.commit", "a.commit"]],
        reset: async () => {},
        readState: async () =>
          await owner(async (tx) => ({
            invoice: await tx.query.invoices.findFirst({
              where: { id: { eq: scenario.invoiceId } },
              columns: { notes: true },
            }),
            lines: await tx.query.invoiceLines.findMany({
              where: { invoiceId: { eq: scenario.invoiceId } },
              columns: { workspaceId: true },
            }),
          })),
        invariant: ({ outcomes, blocked, state }) => {
          expect(blocked).toContain("a.edit");
          expect(outcomes.a.status).toBe("app-error");
          if (outcomes.a.status === "app-error") {
            expect(resolveHandlerError(outcomes.a.error)?.status).toBe(409);
          }
          expect(outcomes.b.status).toBe("committed");
          expect(state.invoice?.notes).toBeNull();
          expect(
            state.lines.map(({ workspaceId }) => workspaceId).toSorted(),
          ).toEqual(
            [
              scenario.firstMatterId,
              scenario.secondMatterId,
              thirdMatterId,
            ].toSorted(),
          );
        },
      });
    });

    test("an invoice and every line require access to every included matter, with owner and admin overrides", async () => {
      const scenario = await seedScenario();
      const {
        invoiceId,
        firstMatterId,
        secondMatterId,
        firstLineId,
        secondLineId,
        actors,
      } = scenario;
      for (const [kind, actor] of Object.entries(actors)) {
        const result = await scoped(
          scenario,
          actor,
        )(async (tx) => ({
          matters: await tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(inArray(workspaces.id, [firstMatterId, secondMatterId])),
          invoices: await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(eq(invoices.id, invoiceId)),
          lines: await tx
            .select({ id: invoiceLines.id })
            .from(invoiceLines)
            .where(eq(invoiceLines.invoiceId, invoiceId)),
          updated: await tx
            .update(invoices)
            .set({ notes: "Draft edit" })
            .where(eq(invoices.id, invoiceId))
            .returning({ id: invoices.id }),
          updatedLines: await tx
            .update(invoiceLines)
            .set({ description: "Draft edit" })
            .where(eq(invoiceLines.invoiceId, invoiceId))
            .returning({ id: invoiceLines.id }),
        }));
        expect(result.matters.map(({ id }) => id).toSorted()).toEqual(
          (kind === "partial"
            ? [firstMatterId]
            : [firstMatterId, secondMatterId]
          ).toSorted(),
        );
        expect(result.invoices).toEqual(
          kind === "partial" ? [] : [{ id: invoiceId }],
        );
        expect(result.lines.map(({ id }) => id).toSorted()).toEqual(
          kind === "partial" ? [] : [firstLineId, secondLineId].toSorted(),
        );
        expect(result.updated).toEqual(
          kind === "partial" ? [] : [{ id: invoiceId }],
        );
        expect(result.updatedLines.map(({ id }) => id).toSorted()).toEqual(
          kind === "partial" ? [] : [firstLineId, secondLineId].toSorted(),
        );
      }
    });

    test("revoking one matter hides the whole invoice and all lines immediately", async () => {
      const scenario = await seedScenario();
      const scope = scoped(scenario, scenario.actors.full);
      expect(
        await scope(
          async (tx) =>
            await tx
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, scenario.invoiceId)),
        ),
      ).toEqual([{ id: scenario.invoiceId }]);
      await db
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.userId, scenario.actors.full));
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId: scenario.firstMatterId,
        userId: scenario.actors.full,
      });
      expect(
        await scope(async (tx) => ({
          invoices: await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(eq(invoices.id, scenario.invoiceId)),
          lines: await tx
            .select({ id: invoiceLines.id })
            .from(invoiceLines)
            .where(eq(invoiceLines.invoiceId, scenario.invoiceId)),
        })),
      ).toEqual({ invoices: [], lines: [] });
    });

    // timeout: seeds a matter to its 10 000-invoice limit, and every quota read counts across all of them.
    test(
      "members create client credit drafts only while authorized for their whole original",
      async () => {
        const scenario = await seedScenario();
        const foreign = await seedScenario();
        await db
          .update(invoices)
          .set({
            status: INVOICE_STATUS.FINALIZED,
            finalizedAt: new Date("2026-10-15T12:00:00Z"),
            invoiceNumber: "CLIENT-ORIGINAL",
            netAmount: cents(200),
            vatAmount: cents(42),
            totalAmount: cents(242),
          })
          .where(eq(invoices.id, scenario.invoiceId));
        const readQuota = async () =>
          await scoped(
            scenario,
            scenario.actors.full,
          )(
            async (tx) =>
              await tx
                .select({
                  first: sql<string>`public.stella_matter_invoice_count(${scenario.firstMatterId})::text`,
                  second: sql<string>`public.stella_matter_invoice_count(${scenario.secondMatterId})::text`,
                })
                .from(sql`(SELECT 1) quota`),
          );
        expect(await readQuota()).toEqual([{ first: "1", second: "1" }]);
        const memberRole = sessionMemberRole("member", true);
        expect(
          hasMemberPermission(memberRole, { invoice: ["create", "update"] }),
        ).toBe(true);
        const auditEvents: unknown[] = [];
        const contextFor = async (
          target: typeof scenario,
          actor: SafeId<"user">,
        ) => {
          const scopedDb = scoped(target, actor);
          const visible = await scopedDb(
            async (tx) =>
              await tx
                .select({ id: workspaces.id })
                .from(workspaces)
                .where(
                  inArray(workspaces.id, [
                    target.firstMatterId,
                    target.secondMatterId,
                  ]),
                ),
          );
          return {
            safeDb: createMembershipSafeDb(markRlsDatabase(db), {
              organizationId: target.orgId,
              userId: actor,
              serverValidatedWorkspaceIds: [],
            }),
            scopedDb,
            audit: async (_tx: unknown, event: unknown) => {
              auditEvents.push(event);
            },
            memberRole,
            session: { activeOrganizationId: target.orgId },
            user: { id: actor },
            workspaceId: target.firstMatterId,
            getActiveWorkspaceIds: async () => visible.map(({ id }) => id),
            getAccessibleWorkspaces: async () =>
              visible.map(({ id }) => ({ id, status: "active" as const })),
            getWorkspaceAccess: async (id: SafeId<"workspace">) =>
              visible.some((matter) => matter.id === id)
                ? { id, status: "active" as const }
                : null,
            pinServerValidatedWorkspaceId: (id: SafeId<"workspace">) =>
              visible.some((matter) => matter.id === id),
          };
        };
        const body = {
          documentType: "credit_note",
          originalInvoiceId: scenario.invoiceId,
          invoiceDate: "2026-10-16",
          currency: "EUR",
          timeEntryIds: [],
        } satisfies Parameters<typeof createInvoice.handler>[0]["body"];
        const fullContext = await contextFor(scenario, scenario.actors.full);
        const created = await createInvoice.handler(
          createTestHandlerContext<Parameters<typeof createInvoice.handler>[0]>(
            {
              ...fullContext,
              body,
            },
          ),
        );
        if (!("id" in created)) {
          panic("Expected authorized client credit draft", { result: created });
        }
        expect(
          await scoped(
            scenario,
            scenario.actors.full,
          )(
            async (tx) =>
              await tx.query.invoices.findFirst({
                where: { id: { eq: created.id } },
                columns: {
                  workspaceId: true,
                  clientId: true,
                  originalInvoiceId: true,
                  documentType: true,
                },
              }),
          ),
        ).toEqual({
          workspaceId: null,
          clientId: scenario.clientId,
          originalInvoiceId: scenario.invoiceId,
          documentType: "credit_note",
        });
        const lines = await scoped(
          scenario,
          scenario.actors.full,
        )(
          async (tx) =>
            await tx.query.invoiceLines.findMany({
              where: { invoiceId: { eq: created.id } },
            }),
        );
        expect(lines).toEqual([]);
        expect(await readQuota()).toEqual([{ first: "2", second: "2" }]);
        expect(auditEvents.length).toBeGreaterThan(0);
        await db.execute(sql`INSERT INTO invoices
        (id, organization_id, workspace_id, client_id, invoice_date, currency, status)
        SELECT gen_random_uuid(), ${scenario.orgId}, ${scenario.secondMatterId}::uuid,
          ${scenario.clientId}::uuid, '2026-10-16'::date, 'EUR', 'draft'
        FROM generate_series(1, ${LIMITS.invoicesPerWorkspace - 2})`);
        // Without statistics the planner takes the table for a few rows and
        // scans all of it for each counted, checked or deleted invoice.
        await db.execute(sql`ANALYZE invoices`);
        expect(await readQuota()).toEqual([
          { first: "2", second: String(LIMITS.invoicesPerWorkspace) },
        ]);
        const creditsBeforeQuotaRefusal = await db.query.invoices.findMany({
          where: {
            organizationId: { eq: scenario.orgId },
            originalInvoiceId: { eq: scenario.invoiceId },
          },
          columns: { id: true },
          orderBy: { id: "asc" },
        });
        const auditCountBeforeQuotaRefusal = auditEvents.length;
        expect(
          await createInvoice.handler(
            createTestHandlerContext<
              Parameters<typeof createInvoice.handler>[0]
            >({ ...fullContext, body }),
          ),
        ).toMatchObject({
          code: 400,
          response: {
            message: "Invoice limit reached for a participating matter",
          },
        });
        expect(
          await db.query.invoices.findMany({
            where: {
              organizationId: { eq: scenario.orgId },
              originalInvoiceId: { eq: scenario.invoiceId },
            },
            columns: { id: true },
            orderBy: { id: "asc" },
          }),
        ).toEqual(creditsBeforeQuotaRefusal);
        expect(auditEvents).toHaveLength(auditCountBeforeQuotaRefusal);
        expect(await readQuota()).toEqual([
          { first: "2", second: String(LIMITS.invoicesPerWorkspace) },
        ]);
        await db
          .delete(invoices)
          .where(
            and(
              eq(invoices.organizationId, scenario.orgId),
              eq(invoices.workspaceId, scenario.secondMatterId),
            ),
          );
        expect(await readQuota()).toEqual([{ first: "2", second: "2" }]);
        const beforeRefusals = await db.query.invoices.findMany({
          where: { organizationId: { eq: scenario.orgId } },
          columns: { id: true },
          orderBy: { id: "asc" },
        });
        expect(
          await scoped(
            scenario,
            scenario.actors.partial,
          )(async (tx) => ({
            quota: await tx
              .select({
                count: sql<string>`public.stella_matter_invoice_count(${scenario.firstMatterId})::text`,
              })
              .from(sql`(SELECT 1) quota`),
            invoices: await tx.query.invoices.findMany({
              where: { id: { in: [scenario.invoiceId, created.id] } },
              columns: { id: true },
            }),
          })),
        ).toEqual({ quota: [{ count: "2" }], invoices: [] });
        await expectSqlState(
          scoped(
            scenario,
            scenario.actors.partial,
          )(
            async (tx) =>
              await tx
                .select({
                  count: sql<string>`public.stella_matter_invoice_count(${scenario.secondMatterId})::text`,
                })
                .from(sql`(SELECT 1) quota`),
          ),
          "42501",
        );
        const partialContext = await contextFor(
          scenario,
          scenario.actors.partial,
        );
        for (const context of [
          partialContext,
          await contextFor(foreign, foreign.actors.full),
        ]) {
          expect(
            await createInvoice.handler(
              createTestHandlerContext<
                Parameters<typeof createInvoice.handler>[0]
              >({ ...context, body }),
            ),
          ).toMatchObject({
            code: 422,
            response: { message: "Original invoice not found in this matter" },
          });
        }
        expect(
          await db.query.invoices.findMany({
            where: { organizationId: { eq: scenario.orgId } },
            columns: { id: true },
            orderBy: { id: "asc" },
          }),
        ).toEqual(beforeRefusals);
        await expectSqlState(
          scoped(
            scenario,
            scenario.actors.partial,
          )(
            async (tx) =>
              await tx.insert(invoices).values({
                organizationId: scenario.orgId,
                workspaceId: null,
                clientId: scenario.clientId,
                documentType: "credit_note",
                originalInvoiceId: scenario.invoiceId,
                invoiceDate: "2026-10-16",
                currency: "EUR",
              }),
          ),
          "42501",
        );
        await expectSqlState(
          scoped(
            scenario,
            scenario.actors.full,
          )(
            async (tx) =>
              await tx.insert(invoices).values({
                organizationId: scenario.orgId,
                workspaceId: null,
                clientId: scenario.clientId,
                invoiceDate: "2026-10-16",
                currency: "EUR",
              }),
          ),
          "42501",
        );
        const line = await createInvoiceLine.handler(
          createTestHandlerContext<
            Parameters<typeof createInvoiceLine.handler>[0]
          >({
            ...fullContext,
            params: {
              workspaceId: scenario.firstMatterId,
              invoiceId: created.id,
            },
            body: {
              source: {
                type: "manual",
                description: "Correction",
                quantity: "1",
                unitPriceMinor: 100,
              },
              vatRateBps: 2100,
              vatTreatment: "domestic_vat",
            },
          }),
        );
        expect(line).toHaveProperty("id");
        expect(await readQuota()).toEqual([{ first: "2", second: "2" }]);
        await db
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.userId, scenario.actors.full),
              eq(workspaceMembers.workspaceId, scenario.secondMatterId),
            ),
          );
        expect(
          await scoped(
            scenario,
            scenario.actors.full,
          )(async (tx) => ({
            invoices: await tx.query.invoices.findMany({
              where: { id: { eq: created.id } },
              columns: { id: true },
            }),
            lines: await tx.query.invoiceLines.findMany({
              where: { invoiceId: { eq: created.id } },
              columns: { id: true },
            }),
          })),
        ).toEqual({ invoices: [], lines: [] });
      },
      { timeout: 120_000 },
    );

    test("a client invoice with no lines left is visible and writable only to owners and admins", async () => {
      const scenario = await seedScenario();
      const deleted = await scoped(
        scenario,
        scenario.actors.owner,
      )(
        async (tx) =>
          await tx
            .delete(invoiceLines)
            .where(eq(invoiceLines.invoiceId, scenario.invoiceId))
            .returning({ id: invoiceLines.id }),
      );
      expect(deleted.map(({ id }) => id).toSorted()).toEqual(
        [scenario.firstLineId, scenario.secondLineId].toSorted(),
      );
      for (const [kind, actor] of Object.entries(scenario.actors)) {
        const result = await scoped(
          scenario,
          actor,
        )(async (tx) => ({
          invoices: await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(eq(invoices.id, scenario.invoiceId)),
          updated: await tx
            .update(invoices)
            .set({ notes: "Draft edit" })
            .where(eq(invoices.id, scenario.invoiceId))
            .returning({ id: invoices.id }),
        }));
        const expected =
          kind === "owner" || kind === "admin"
            ? [{ id: scenario.invoiceId }]
            : [];
        expect(result).toEqual({ invoices: expected, updated: expected });
      }
    });

    test("a single-matter invoice is addressable only through its own matter", async () => {
      const scenario = await seedScenario();
      const invoiceId = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id: invoiceId,
        organizationId: scenario.orgId,
        workspaceId: scenario.firstMatterId,
        invoiceDate: "2026-10-15",
        currency: "EUR",
      });
      const addressedThrough = async (workspaceId: SafeId<"workspace">) =>
        await db
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(
              eq(invoices.id, invoiceId),
              invoiceInMatter(invoices, workspaceId),
            ),
          );
      expect(await addressedThrough(scenario.firstMatterId)).toEqual([
        { id: invoiceId },
      ]);
      expect(await addressedThrough(scenario.secondMatterId)).toEqual([]);
      expect(
        await db
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(
              eq(invoices.id, scenario.invoiceId),
              invoiceInMatter(invoices, scenario.secondMatterId),
            ),
          ),
      ).toEqual([{ id: scenario.invoiceId }]);
    });

    test("a matter's share is a single-matter invoice's stored total and a client invoice's lines there", async () => {
      const scenario = await seedScenario();
      const legacyId = createSafeId<"invoice">();
      // One stored line; an entry attached before lines existed carries the
      // rest of the stored total.
      await db.insert(invoices).values({
        id: legacyId,
        organizationId: scenario.orgId,
        workspaceId: scenario.firstMatterId,
        invoiceDate: "2026-10-15",
        currency: "EUR",
        totalAmount: cents(363),
      });
      await insertLine({
        organizationId: scenario.orgId,
        workspaceId: scenario.firstMatterId,
        invoiceId: legacyId,
        ownerId: scenario.actors.owner,
      });
      const shareOf = async (
        invoiceId: SafeId<"invoice">,
        workspaceId: SafeId<"workspace">,
      ) =>
        // Through the application role: invoice_lines forces row security,
        // so only a scoped read sees a client invoice's lines.
        await scoped(
          { orgId: scenario.orgId },
          scenario.actors.owner,
        )(
          async (tx) =>
            (
              await tx
                .select({ share: invoiceMatterShare(invoices, workspaceId) })
                .from(invoices)
                .where(eq(invoices.id, invoiceId))
            ).at(0)?.share,
        );
      expect(await shareOf(legacyId, scenario.firstMatterId)).toBe(363);
      expect(await shareOf(legacyId, scenario.secondMatterId)).toBe(0);
      expect(await shareOf(scenario.invoiceId, scenario.firstMatterId)).toBe(
        121,
      );
      expect(await shareOf(scenario.invoiceId, scenario.secondMatterId)).toBe(
        121,
      );
      expect(
        await shareOf(scenario.invoiceId, scenario.otherClientMatterId),
      ).toBe(0);
    });

    test("line constraints reject a different client and cross-tenant invoice or matter even on a root write", async () => {
      const scenario = await seedScenario();
      const foreign = await seedScenario();
      for (const options of [
        {
          organizationId: scenario.orgId,
          workspaceId: scenario.otherClientMatterId,
          invoiceId: scenario.invoiceId,
        },
        {
          organizationId: scenario.orgId,
          workspaceId: foreign.firstMatterId,
          invoiceId: scenario.invoiceId,
        },
        {
          organizationId: foreign.orgId,
          workspaceId: foreign.firstMatterId,
          invoiceId: scenario.invoiceId,
        },
      ]) {
        await expectSqlState(insertRootLine(options), "23514");
      }
      expect(
        await scoped(
          foreign,
          foreign.actors.owner,
        )(async (tx) => ({
          invoices: await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(eq(invoices.id, scenario.invoiceId)),
          lines: await tx
            .select({ id: invoiceLines.id })
            .from(invoiceLines)
            .where(eq(invoiceLines.invoiceId, scenario.invoiceId)),
        })),
      ).toEqual({ invoices: [], lines: [] });
    });

    test.each(["derived", "explicit"] as const)(
      "invoice creation serializes with matter client changes (%s client)",
      async (clientSource) => {
        for (const first of ["invoice", "matter"] as const) {
          const scenario = await seedScenario();
          const invoiceId = createSafeId<"invoice">();
          await withInterleaving({
            databaseUrl,
            a: {
              steps: [
                {
                  name: "insert",
                  run: async (tx) => {
                    await tx.insert(invoices).values({
                      id: invoiceId,
                      organizationId: scenario.orgId,
                      workspaceId: scenario.otherClientMatterId,
                      ...(clientSource === "explicit"
                        ? { clientId: scenario.otherClientId }
                        : {}),
                      invoiceDate: "2026-10-15",
                      currency: "EUR",
                    });
                  },
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "reassign",
                  run: async (tx) => {
                    await tx
                      .update(workspaces)
                      .set({ clientId: scenario.clientId })
                      .where(eq(workspaces.id, scenario.otherClientMatterId));
                  },
                },
              ],
            },
            schedules: [
              first === "invoice"
                ? ["a.insert", "b.reassign", "a.commit", "b.commit"]
                : ["b.reassign", "a.insert", "b.commit", "a.commit"],
            ],
            reset: async () => {},
            readState: async () => ({
              matter: await db.query.workspaces.findFirst({
                where: { id: { eq: scenario.otherClientMatterId } },
                columns: { clientId: true },
              }),
              invoice: await db.query.invoices.findFirst({
                where: { id: { eq: invoiceId } },
                columns: { clientId: true },
              }),
            }),
            invariant: ({ outcomes, blocked, state }) => {
              if (first === "invoice") {
                expect(blocked).toContain("b.reassign");
                expect(outcomes.a.status).toBe("committed");
                expect(outcomes.b.status).toBe("app-error");
                if (outcomes.b.status === "app-error") {
                  expect(getPgErrorCode(outcomes.b.error)).toBe("23514");
                }
                expect(state.matter).toEqual({
                  clientId: scenario.otherClientId,
                });
                expect(state.invoice).toEqual({
                  clientId: scenario.otherClientId,
                });
                return;
              }
              expect(blocked).toContain("a.insert");
              expect(outcomes.b.status).toBe("committed");
              expect(state.matter).toEqual({ clientId: scenario.clientId });
              if (clientSource === "explicit") {
                expect(outcomes.a.status).toBe("app-error");
                if (outcomes.a.status === "app-error") {
                  expect(getPgErrorCode(outcomes.a.error)).toBe("23514");
                }
                expect(state.invoice).toBeUndefined();
                return;
              }
              expect(outcomes.a.status).toBe("committed");
              expect(state.invoice).toEqual({ clientId: scenario.clientId });
            },
          });
        }
      },
    );

    test.each(["draft", "finalized"] as const)(
      "a matter with a line-free %s invoice retains its client",
      async (status) => {
        const scenario = await seedScenario();
        const invoiceId = createSafeId<"invoice">();
        await db.insert(invoices).values({
          id: invoiceId,
          organizationId: scenario.orgId,
          workspaceId: scenario.otherClientMatterId,
          invoiceDate: "2026-10-15",
          currency: "EUR",
          status,
        });
        for (const clientId of [scenario.clientId, null]) {
          await expectSqlState(
            db
              .update(workspaces)
              .set({ clientId })
              .where(eq(workspaces.id, scenario.otherClientMatterId)),
            "23514",
          );
        }
        expect(
          await db.query.workspaces.findFirst({
            where: { id: { eq: scenario.otherClientMatterId } },
            columns: { clientId: true },
          }),
        ).toEqual({ clientId: scenario.otherClientId });
        expect(
          await db.query.invoices.findFirst({
            where: { id: { eq: invoiceId } },
            columns: { clientId: true },
          }),
        ).toEqual({ clientId: scenario.otherClientId });
      },
    );

    test("a member removing the final client-invoice line gets a deliberate refusal without a partial mutation", async () => {
      const scenario = await seedScenario();
      await scoped(
        scenario,
        scenario.actors.owner,
      )(async (tx) => {
        await tx
          .delete(invoiceLines)
          .where(eq(invoiceLines.id, scenario.secondLineId));
      });
      const userId = scenario.actors.full;
      const memberRole = sessionMemberRole("member", true);
      expect(hasMemberPermission(memberRole, { invoice: ["update"] })).toBe(
        true,
      );
      const safeDb = createMembershipSafeDb(markRlsDatabase(db), {
        organizationId: scenario.orgId,
        userId,
        serverValidatedWorkspaceIds: [],
      });
      const auditEvents: unknown[] = [];
      const result = await deleteInvoiceLine.handler(
        createTestHandlerContext<
          Parameters<typeof deleteInvoiceLine.handler>[0]
        >({
          safeDb,
          scopedDb: scoped(scenario, userId),
          audit: async (_tx, event) => {
            auditEvents.push(event);
          },
          memberRole,
          session: { activeOrganizationId: scenario.orgId },
          user: { id: userId },
          workspaceId: scenario.firstMatterId,
          params: {
            invoiceId: scenario.invoiceId,
            lineId: scenario.firstLineId,
            workspaceId: scenario.firstMatterId,
          },
        }),
      );
      expect(result).toMatchObject({
        code: 409,
        response: {
          message: "Removing these lines would make the invoice inaccessible",
        },
      });
      expect(auditEvents).toEqual([]);
      expect(
        await scoped(
          scenario,
          userId,
        )(async (tx) => ({
          lines: await tx.query.invoiceLines.findMany({
            where: { invoiceId: { eq: scenario.invoiceId } },
            columns: { id: true },
          }),
          invoice: await tx.query.invoices.findFirst({
            where: { id: { eq: scenario.invoiceId } },
            columns: { totalAmount: true },
          }),
        })),
      ).toEqual({
        lines: [{ id: scenario.firstLineId }],
        invoice: { totalAmount: cents(0) },
      });
    });

    test("competing amount credits cannot overdraw one line of a client invoice", async () => {
      const scenario = await seedScenario();
      await db
        .update(invoices)
        .set({
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date("2026-10-15T12:00:00Z"),
          invoiceNumber: "ORIGINAL",
          netAmount: cents(200),
          vatAmount: cents(42),
          totalAmount: cents(242),
        })
        .where(eq(invoices.id, scenario.invoiceId));

      // Both credits together fit the invoice, but not its first 100-cent line.
      const owner = scoped(scenario, scenario.actors.owner);
      const credit = async (tx: Transaction) => {
        const created = await createDraftInvoice(tx, {
          actorUserId: scenario.actors.owner,
          memberRole: sessionMemberRole("owner"),
          organizationId: scenario.orgId,
          workspaceId: scenario.firstMatterId,
          recordAuditEvent: async () => {},
          body: createInvoiceInput({
            documentType: "credit_note",
            originalInvoiceId: scenario.invoiceId,
            invoiceDate: "2026-10-16",
            currency: "EUR",
            timeEntryIds: [],
            creditLines: [
              {
                type: "amount",
                lineId: scenario.firstLineId,
                netAmountMinor: 60,
              },
            ],
          }),
        });
        if (created.isErr()) {
          throw created.error;
        }
      };
      await withInterleaving({
        databaseUrl,
        a: { transaction: owner, steps: [{ name: "credit", run: credit }] },
        b: { transaction: owner, steps: [{ name: "credit", run: credit }] },
        schedules: [["a.credit", "b.credit", "a.commit", "b.commit"]],
        reset: async () => {},
        readState: async () =>
          await owner(
            async (tx) =>
              await tx
                .select({
                  status: invoices.status,
                  amountCreditedLineId: invoiceLines.amountCreditedLineId,
                  netAmount: invoiceLines.netAmount,
                })
                .from(invoices)
                .leftJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
                .where(eq(invoices.originalInvoiceId, scenario.invoiceId)),
          ),
        invariant: ({ outcomes, blocked, sessions, state }) => {
          expect(sessions.a.pid).not.toBe(sessions.b.pid);
          expect(blocked).toContain("b.credit");
          expect(outcomes.a.status).toBe("committed");
          expect(outcomes.b.status).toBe("app-error");
          if (outcomes.b.status === "app-error") {
            expect(resolveHandlerError(outcomes.b.error)).toMatchObject({
              status: 409,
              code: "invoice_line_not_creditable",
            });
          }
          expect(state).toEqual([
            {
              status: INVOICE_STATUS.DRAFT,
              amountCreditedLineId: scenario.firstLineId,
              netAmount: cents(-60),
            },
          ]);
        },
      });
    });

    test("credit notes credit only their original's matters, so every caller counts every credit", async () => {
      const scenario = await seedScenario();
      await db
        .update(invoices)
        .set({
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date("2026-10-15T12:00:00Z"),
          invoiceNumber: "CREDIT-ORIGINAL",
          netAmount: cents(200),
          vatAmount: cents(42),
          totalAmount: cents(242),
        })
        .where(eq(invoices.id, scenario.invoiceId));
      // A third matter of the same client that the original does not bill and
      // the member cannot access.
      const thirdMatterId = createSafeId<"workspace">();
      await db.insert(workspaces).values({
        id: thirdMatterId,
        organizationId: scenario.orgId,
        clientId: scenario.clientId,
        name: "Invoice matter",
        reference: thirdMatterId,
      });
      const [ownerCredit, memberCredit] = [
        createSafeId<"invoice">(),
        createSafeId<"invoice">(),
      ];
      await db.insert(invoices).values(
        [ownerCredit, memberCredit].map((id) => ({
          id,
          organizationId: scenario.orgId,
          workspaceId: null,
          clientId: scenario.clientId,
          documentType: "credit_note" as const,
          originalInvoiceId: scenario.invoiceId,
          invoiceDate: "2026-10-16",
          currency: "EUR",
        })),
      );
      const addCreditLine = async ({
        actor,
        role,
        invoiceId,
        workspaceId,
        unitPriceMinor,
      }: {
        actor: SafeId<"user">;
        role: "owner" | "member";
        invoiceId: SafeId<"invoice">;
        workspaceId: SafeId<"workspace">;
        unitPriceMinor: number;
      }) => {
        const scopedDb = scoped(scenario, actor);
        const visible = (
          await scopedDb(
            async (tx) =>
              await tx
                .select({ id: workspaces.id })
                .from(workspaces)
                .where(eq(workspaces.organizationId, scenario.orgId)),
          )
        ).map(({ id }) => id);
        return await createInvoiceLine.handler(
          createTestHandlerContext<
            Parameters<typeof createInvoiceLine.handler>[0]
          >({
            safeDb: createMembershipSafeDb(markRlsDatabase(db), {
              organizationId: scenario.orgId,
              userId: actor,
              serverValidatedWorkspaceIds: [],
            }),
            scopedDb,
            audit: async () => {},
            memberRole: sessionMemberRole(role, true),
            session: { activeOrganizationId: scenario.orgId },
            user: { id: actor },
            workspaceId,
            getActiveWorkspaceIds: async () => visible,
            getAccessibleWorkspaces: async () =>
              visible.map((id) => ({ id, status: "active" as const })),
            getWorkspaceAccess: async (id: SafeId<"workspace">) =>
              visible.includes(id) ? { id, status: "active" as const } : null,
            pinServerValidatedWorkspaceId: (id: SafeId<"workspace">) =>
              visible.includes(id),
            params: { workspaceId, invoiceId },
            body: {
              source: {
                type: "manual",
                description: "Correction",
                quantity: "1",
                unitPriceMinor,
              },
              vatRateBps: 2100,
              vatTreatment: "domestic_vat",
            },
          }),
        );
      };
      const linesOf = async (invoiceId: SafeId<"invoice">) =>
        await db
          .select({ workspaceId: invoiceLines.workspaceId })
          .from(invoiceLines)
          .where(eq(invoiceLines.invoiceId, invoiceId));

      // Even an owner cannot credit a matter the original never billed: a
      // member authorized for the original's matters could not see that
      // credit note, and would credit past the original.
      expect(
        await addCreditLine({
          actor: scenario.actors.owner,
          role: "owner",
          invoiceId: ownerCredit,
          workspaceId: thirdMatterId,
          unitPriceMinor: 100,
        }),
      ).toMatchObject({
        code: 422,
        response: {
          message:
            "A credit note can only credit matters its original invoice bills",
        },
      });
      expect(await linesOf(ownerCredit)).toEqual([]);
      expect(
        await addCreditLine({
          actor: scenario.actors.owner,
          role: "owner",
          invoiceId: ownerCredit,
          workspaceId: scenario.firstMatterId,
          unitPriceMinor: 100,
        }),
      ).toHaveProperty("id");

      // The member sees the owner's 121 credit: 121 + 242 exceeds 242, while
      // 121 + 121 fills the original exactly.
      expect(
        await addCreditLine({
          actor: scenario.actors.full,
          role: "member",
          invoiceId: memberCredit,
          workspaceId: scenario.secondMatterId,
          unitPriceMinor: 200,
        }),
      ).toMatchObject({
        code: 422,
        response: {
          message: "Credit notes together cannot exceed their original invoice",
        },
      });
      expect(await linesOf(memberCredit)).toEqual([]);
      expect(
        await addCreditLine({
          actor: scenario.actors.full,
          role: "member",
          invoiceId: memberCredit,
          workspaceId: scenario.secondMatterId,
          unitPriceMinor: 100,
        }),
      ).toHaveProperty("id");
    });

    test("MCP invoice reads retain the credential matter allowlist for owners and admins", async () => {
      const scenario = await seedScenario();
      const singleMatterInvoiceId = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id: singleMatterInvoiceId,
        organizationId: scenario.orgId,
        workspaceId: scenario.secondMatterId,
        invoiceDate: "2026-10-15",
        currency: "EUR",
      });
      const creditInvoiceId = createSafeId<"invoice">();
      await db
        .update(invoices)
        .set({
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date("2026-10-15T12:00:00Z"),
        })
        .where(eq(invoices.id, scenario.invoiceId));
      await db.insert(invoices).values({
        id: creditInvoiceId,
        organizationId: scenario.orgId,
        workspaceId: null,
        clientId: scenario.clientId,
        documentType: "credit_note",
        originalInvoiceId: scenario.invoiceId,
        invoiceDate: "2026-10-16",
        currency: "EUR",
      });
      const contextFor = (
        actor: "owner" | "admin",
        accessibleWorkspaceIds: SafeId<"workspace">[],
      ) => {
        const userId = scenario.actors[actor];
        return authorizedMcpContextForTest(
          buildMcpContextFromChat({
            organizationId: scenario.orgId,
            userId,
            userEmail: "invoice-reader@example.test",
            memberRole: sessionMemberRole(actor, true),
            featureAccessSnapshot: enrolledTimeBillingSnapshot({
              organizationId: scenario.orgId,
              userId,
            }),
            safeDb: createMembershipSafeDb(markRlsDatabase(db), {
              organizationId: scenario.orgId,
              userId,
              serverValidatedWorkspaceIds: [],
            }),
            scopedDb: scoped(scenario, userId),
            toolWorkspaceIds: resolveToolWorkspaceIds({
              accessibleWorkspaceIds,
              pinnedIds: [],
            }),
            workspaceStatusById: new Map(
              accessibleWorkspaceIds.map((id) => [id, "active" as const]),
            ),
          }),
        );
      };
      for (const actor of ["owner", "admin"] as const) {
        const partial = contextFor(actor, [scenario.firstMatterId]);
        const complete = contextFor(actor, [
          scenario.firstMatterId,
          scenario.secondMatterId,
        ]);
        const unrelated = contextFor(actor, [scenario.otherClientMatterId]);
        for (const context of [partial, unrelated, contextFor(actor, [])]) {
          expect(
            await mcpToolHandler(
              BILLING_TOOL_SET,
              "list_invoices",
            )({
              args: { ids: [singleMatterInvoiceId], detail: "full" },
              context,
            }),
          ).toMatchObject({ status: "error", error: { code: "not_found" } });
          expect(
            await mcpToolHandler(
              BILLING_TOOL_SET,
              "list_invoices",
            )({
              args: { ids: [scenario.invoiceId], detail: "full" },
              context,
            }),
          ).toMatchObject({ status: "error", error: { code: "not_found" } });
          for (const args of [
            { ids: [creditInvoiceId], detail: "full" as const },
            {
              ids: [creditInvoiceId],
              detail: "full" as const,
              matter_id: scenario.firstMatterId,
            },
          ]) {
            expect(
              await mcpToolHandler(
                BILLING_TOOL_SET,
                "list_invoices",
              )({ args, context }),
            ).toMatchObject({ status: "error", error: { code: "not_found" } });
          }
        }
        expect(
          await mcpToolHandler(
            BILLING_TOOL_SET,
            "list_invoices",
          )({
            args: {
              ids: [scenario.invoiceId],
              detail: "full",
              matter_id: scenario.firstMatterId,
            },
            context: partial,
          }),
        ).toMatchObject({ status: "error", error: { code: "not_found" } });
        expect(
          await mcpToolHandler(
            BILLING_TOOL_SET,
            "list_invoices",
          )({
            args: { matter_id: scenario.firstMatterId },
            context: partial,
          }),
        ).toMatchObject({ egress: "structured", payload: { invoices: [] } });
        expect(
          await mcpToolHandler(
            BILLING_TOOL_SET,
            "list_invoices",
          )({
            args: { ids: [singleMatterInvoiceId], detail: "full" },
            context: complete,
          }),
        ).toMatchObject({
          egress: "structured",
          payload: {
            invoices: [
              {
                detail: {
                  id: singleMatterInvoiceId,
                  workspaceId: scenario.secondMatterId,
                },
              },
            ],
          },
        });
        for (const args of [
          { ids: [scenario.invoiceId], detail: "full" as const },
          {
            ids: [scenario.invoiceId],
            detail: "full" as const,
            matter_id: scenario.firstMatterId,
          },
        ]) {
          expect(
            await mcpToolHandler(
              BILLING_TOOL_SET,
              "list_invoices",
            )({
              args,
              context: complete,
            }),
          ).toMatchObject({
            egress: "structured",
            payload: {
              invoices: [
                {
                  detail: {
                    id: scenario.invoiceId,
                    lines: expect.arrayContaining([
                      expect.objectContaining({
                        workspaceId: scenario.firstMatterId,
                      }),
                      expect.objectContaining({
                        workspaceId: scenario.secondMatterId,
                      }),
                    ]),
                  },
                },
              ],
            },
          });
        }
        for (const args of [
          { ids: [creditInvoiceId], detail: "full" as const },
          {
            ids: [creditInvoiceId],
            detail: "full" as const,
            matter_id: scenario.firstMatterId,
          },
        ]) {
          expect(
            await mcpToolHandler(
              BILLING_TOOL_SET,
              "list_invoices",
            )({
              args,
              context: complete,
            }),
          ).toMatchObject({
            egress: "structured",
            payload: {
              invoices: [
                {
                  detail: {
                    id: creditInvoiceId,
                    originalInvoiceId: scenario.invoiceId,
                    lines: [],
                  },
                },
              ],
            },
          });
        }
        expect(
          await mcpToolHandler(
            BILLING_TOOL_SET,
            "list_invoices",
          )({
            args: { matter_id: scenario.firstMatterId },
            context: complete,
          }),
        ).toMatchObject({
          egress: "structured",
          payload: {
            // Matter lists retain actual line attribution; the empty credit
            // remains addressable by ID through its authorized original.
            invoices: [expect.objectContaining({ id: scenario.invoiceId })],
          },
        });
      }
    });

    test("a credential's explicit matter set binds owners and admins on every invoice read", async () => {
      const scenario = await seedScenario();
      // Issued, so the accounting export includes it.
      await db
        .update(invoices)
        .set({
          status: INVOICE_STATUS.FINALIZED,
          finalizedAt: new Date("2026-10-15T12:00:00Z"),
        })
        .where(eq(invoices.id, scenario.invoiceId));
      const params = {
        workspaceId: scenario.firstMatterId,
        invoiceId: scenario.invoiceId,
      };
      // An MCP credential restricted to some matters carries exactly that set
      // into RLS explicit mode; the REST handlers it invokes read through it.
      const readThrough = async (
        actor: "owner" | "admin",
        matterIds: SafeId<"workspace">[],
      ) => {
        const userId = scenario.actors[actor];
        const safeDb = createSafeDb(
          markRlsDatabase(db),
          matterIds,
          scenario.orgId,
          userId,
        );
        const scopedDb = createScopedDb(
          markRlsDatabase(db),
          matterIds,
          scenario.orgId,
          userId,
        );
        const contextOverrides: TestHandlerContextOverrides = {
          safeDb,
          scopedDb,
          audit: async () => {},
          memberRole: sessionMemberRole(actor, true),
          session: { activeOrganizationId: scenario.orgId },
          user: { id: userId },
          workspaceId: scenario.firstMatterId,
          params,
          getActiveWorkspaceIds: async () => matterIds,
          getAccessibleWorkspaces: async () =>
            matterIds.map((id) => ({ id, status: "active" })),
          getWorkspaceAccess: async (id: SafeId<"workspace">) =>
            matterIds.includes(id) ? { id, status: "active" } : null,
          pinServerValidatedWorkspaceId: (id: SafeId<"workspace">) =>
            matterIds.includes(id),
        };
        const renderedMatters: string[][] = [];
        const pdfExport = createInvoicePdfExport(
          async () => panic("This test stops the export before storing it"),
          async ({ invoice }) => {
            renderedMatters.push(
              invoice.invoice.lines.map((line) => line.workspaceId),
            );
            return Result.ok({
              status: "rejected" as const,
              reason: "timeout" as const,
              diagnostics: [],
            });
          },
        );
        return {
          row: await scopedDb(
            async (tx) =>
              await tx.query.invoices.findFirst({
                where: { id: { eq: scenario.invoiceId } },
                columns: { id: true },
              }),
          ),
          detail: await readInvoiceById.handler(
            createTestHandlerContext<
              Parameters<typeof readInvoiceById.handler>[0]
            >(contextOverrides),
          ),
          pdf: await pdfExport.handler(
            createTestHandlerContext<Parameters<typeof pdfExport.handler>[0]>({
              ...contextOverrides,
              query: {},
            }),
          ),
          renderedMatters,
          accounting: await scopedDb(async (tx) =>
            (
              await loadInvoiceExport(tx, {
                organizationId: scenario.orgId,
                workspaceId: scenario.firstMatterId,
                invoiceIds: [scenario.invoiceId],
              })
            ).invoices.map((invoice) => invoice.id),
          ),
          mcp: await mcpToolHandler(
            BILLING_TOOL_SET,
            "list_invoices",
          )({
            args: { ids: [scenario.invoiceId], detail: "full" },
            context: authorizedMcpContextForTest(
              buildMcpContextFromChat({
                organizationId: scenario.orgId,
                userId,
                userEmail: "invoice-reader@example.test",
                memberRole: sessionMemberRole(actor, true),
                featureAccessSnapshot: enrolledTimeBillingSnapshot({
                  organizationId: scenario.orgId,
                  userId,
                }),
                safeDb,
                scopedDb,
                toolWorkspaceIds: resolveToolWorkspaceIds({
                  accessibleWorkspaceIds: matterIds,
                  pinnedIds: [],
                }),
                workspaceStatusById: new Map(
                  matterIds.map((id) => [id, "active" as const]),
                ),
              }),
            ),
          }),
        };
      };
      for (const actor of ["owner", "admin"] as const) {
        // The invoice also bills the second matter, so a credential limited
        // to the first one reads it through no path, not even partially.
        const restricted = await readThrough(actor, [scenario.firstMatterId]);
        expect(restricted.row).toBeUndefined();
        expect(restricted.detail).toMatchObject({ code: 404 });
        expect(restricted.pdf).toMatchObject({ code: 404 });
        expect(restricted.renderedMatters).toEqual([]);
        expect(restricted.accounting).toEqual([]);
        expect(restricted.mcp).toMatchObject({
          status: "error",
          error: { code: "not_found" },
        });

        const complete = await readThrough(actor, [
          scenario.firstMatterId,
          scenario.secondMatterId,
        ]);
        expect(complete.row).toEqual({ id: scenario.invoiceId });
        expect(complete.detail).toMatchObject({
          id: scenario.invoiceId,
          lines: [
            { workspaceId: scenario.firstMatterId },
            { workspaceId: scenario.secondMatterId },
          ],
        });
        expect(complete.renderedMatters).toEqual([
          [scenario.firstMatterId, scenario.secondMatterId],
        ]);
        expect(complete.accounting).toEqual([scenario.invoiceId]);
        expect(complete.mcp).toMatchObject({
          egress: "structured",
          payload: { invoices: [{ detail: { id: scenario.invoiceId } }] },
        });
      }

      // An empty client invoice is reachable under a matter set only through
      // a matter of its own client.
      const emptyId = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id: emptyId,
        organizationId: scenario.orgId,
        workspaceId: null,
        clientId: scenario.clientId,
        invoiceDate: "2026-10-15",
        currency: "EUR",
      });
      const emptyThrough = async (matterIds: SafeId<"workspace">[]) =>
        await createScopedDb(
          markRlsDatabase(db),
          matterIds,
          scenario.orgId,
          scenario.actors.owner,
        )(
          async (tx) =>
            await tx.query.invoices.findFirst({
              where: { id: { eq: emptyId } },
              columns: { id: true },
            }),
        );
      expect(
        await emptyThrough([scenario.otherClientMatterId]),
      ).toBeUndefined();
      expect(await emptyThrough([scenario.firstMatterId])).toEqual({
        id: emptyId,
      });
    });

    test("MCP detail retains empty client invoices through an authorized matter of their client", async () => {
      const scenario = await seedScenario();
      await scoped(
        scenario,
        scenario.actors.owner,
      )(async (tx) => {
        await tx
          .delete(invoiceLines)
          .where(eq(invoiceLines.invoiceId, scenario.invoiceId));
      });
      for (const actor of ["owner", "admin", "full", "partial"] as const) {
        const userId = scenario.actors[actor];
        const memberRole = sessionMemberRole(
          actor === "owner" || actor === "admin" ? actor : "member",
          true,
        );
        const accessibleWorkspaceIds = [scenario.firstMatterId];
        if (actor !== "partial") {
          accessibleWorkspaceIds.push(scenario.secondMatterId);
        }
        if (actor === "owner" || actor === "admin") {
          accessibleWorkspaceIds.push(scenario.otherClientMatterId);
        }
        const context = authorizedMcpContextForTest(
          buildMcpContextFromChat({
            organizationId: scenario.orgId,
            userId,
            userEmail: "invoice-reader@example.test",
            memberRole,
            featureAccessSnapshot: enrolledTimeBillingSnapshot({
              organizationId: scenario.orgId,
              userId,
            }),
            safeDb: createMembershipSafeDb(markRlsDatabase(db), {
              organizationId: scenario.orgId,
              userId,
              serverValidatedWorkspaceIds: [],
            }),
            scopedDb: scoped(scenario, userId),
            toolWorkspaceIds: resolveToolWorkspaceIds({
              accessibleWorkspaceIds,
              pinnedIds: [],
            }),
            workspaceStatusById: new Map(
              accessibleWorkspaceIds.map((id) => [id, "active" as const]),
            ),
          }),
        );
        expect(
          await mcpToolHandler(
            BILLING_TOOL_SET,
            "list_invoices",
          )({
            args: { ids: [scenario.invoiceId], detail: "full" },
            context,
          }),
        ).toMatchObject({ status: "error", error: { code: "not_found" } });
        const result = await mcpToolHandler(
          BILLING_TOOL_SET,
          "list_invoices",
        )({
          args: {
            ids: [scenario.invoiceId],
            detail: "full",
            matter_id: scenario.firstMatterId,
          },
          context,
        });
        if (actor === "owner" || actor === "admin") {
          expect(result).toMatchObject({
            egress: "structured",
            payload: {
              invoices: [
                {
                  detail: {
                    id: scenario.invoiceId,
                    workspaceId: scenario.firstMatterId,
                    lines: [],
                  },
                },
              ],
            },
          });
        } else {
          expect(result).toMatchObject({
            status: "error",
            error: { code: "not_found" },
          });
        }
        const wrongClient = await mcpToolHandler(
          BILLING_TOOL_SET,
          "list_invoices",
        )({
          args: {
            ids: [scenario.invoiceId],
            detail: "full",
            matter_id: scenario.otherClientMatterId,
          },
          context,
        });
        expect(wrongClient).toMatchObject({
          status: "error",
          error: { code: "not_found" },
        });
      }
    });

    test("an invoiced matter and its invoice cannot move to a different client", async () => {
      const scenario = await seedScenario();
      await expectSqlState(
        db
          .update(workspaces)
          .set({ clientId: scenario.otherClientId })
          .where(eq(workspaces.id, scenario.firstMatterId)),
        "23514",
      );
      await expectSqlState(
        db
          .update(workspaces)
          .set({ clientId: null })
          .where(eq(workspaces.id, scenario.firstMatterId)),
        "23514",
      );
      await expectSqlState(
        db
          .update(invoices)
          .set({ clientId: scenario.otherClientId })
          .where(eq(invoices.id, scenario.invoiceId)),
        "23514",
      );
      await expectSqlState(
        scoped(
          scenario,
          scenario.actors.owner,
        )(
          async (tx) =>
            await tx
              .update(invoiceLines)
              .set({ workspaceId: scenario.otherClientMatterId })
              .where(eq(invoiceLines.id, scenario.firstLineId)),
        ),
        "23514",
      );
    });

    test("invoice scope and client tenant constraints reject unowned drafts", async () => {
      const scenario = await seedScenario();
      const foreign = await seedScenario();
      await expectSqlState(
        db.insert(invoices).values({
          id: createSafeId<"invoice">(),
          organizationId: scenario.orgId,
          invoiceDate: "2026-10-15",
          currency: "EUR",
        }),
        "23514",
      );
      await expectSqlState(
        db.insert(invoices).values({
          id: createSafeId<"invoice">(),
          organizationId: scenario.orgId,
          clientId: foreign.clientId,
          invoiceDate: "2026-10-15",
          currency: "EUR",
        }),
        "23503",
      );
    });

    test("a single-matter draft derives its client and rejects another matter of the same client", async () => {
      const scenario = await seedScenario();
      const invoiceId = createSafeId<"invoice">();
      await db.insert(invoices).values({
        id: invoiceId,
        organizationId: scenario.orgId,
        workspaceId: scenario.firstMatterId,
        invoiceDate: "2026-10-15",
        currency: "EUR",
      });
      expect(
        await db
          .select({ clientId: invoices.clientId })
          .from(invoices)
          .where(eq(invoices.id, invoiceId)),
      ).toEqual([{ clientId: scenario.clientId }]);
      await insertLine({
        organizationId: scenario.orgId,
        workspaceId: scenario.firstMatterId,
        invoiceId,
        ownerId: scenario.actors.owner,
      });
      await expectSqlState(
        insertRootLine({
          organizationId: scenario.orgId,
          workspaceId: scenario.secondMatterId,
          invoiceId,
        }),
        "23514",
      );
      expect(
        await scoped(
          scenario,
          scenario.actors.partial,
        )(
          async (tx) =>
            await tx
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, invoiceId)),
        ),
      ).toEqual([{ id: invoiceId }]);
    });

    const seedSharedCharges = async () => {
      const scenario = await seedScenario();
      const firstEntryId = createSafeId<"timeEntry">();
      for (const [workspaceId, lineId, netAmount] of [
        [scenario.firstMatterId, scenario.firstLineId, cents(100)],
        [scenario.secondMatterId, scenario.secondLineId, cents(900)],
      ] as const) {
        const timeEntryId =
          workspaceId === scenario.firstMatterId
            ? firstEntryId
            : createSafeId<"timeEntry">();
        await db.insert(timeEntries).values({
          id: timeEntryId,
          organizationId: scenario.orgId,
          workspaceId,
          userId: scenario.actors.full,
          dateWorked: "2026-10-15",
          timezoneId: "Europe/Prague",
          durationMinutes: 60,
          billedMinutes: 60,
          rateAtEntry: netAmount,
          currency: "EUR",
          narrative: "Legal services",
          invoiceId: scenario.invoiceId,
          invoiceAttachment: "charged",
        });
        const updated = await scoped(
          scenario,
          scenario.actors.owner,
        )(
          async (tx) =>
            await tx
              .update(invoiceLines)
              .set({
                source: "time_entry",
                timeEntryId,
                netAmount,
                vatAmount: cents(0),
                grossAmount: netAmount,
                vatRateBps: 0,
              })
              .where(eq(invoiceLines.id, lineId))
              .returning({ id: invoiceLines.id }),
        );
        expect(updated).toEqual([{ id: lineId }]);
      }
      return { scenario, firstEntryId };
    };

    test("the link for already billed time follows access to the whole client invoice", async () => {
      const { scenario, firstEntryId } = await seedSharedCharges();
      const workspaceId = scenario.firstMatterId;
      const billingMember = sessionMemberRole("member", true);
      const createOnly = authorizedMemberRole({
        role: "member",
        billingAccess: true,
        credential: {
          type: "attenuated",
          permissions: { invoice: ["create"], workspace: ["read"] },
        },
      });
      const { full, partial } = scenario.actors;
      for (const [actorUserId, memberRole, canOpen] of [
        [full, billingMember, true],
        [partial, billingMember, false],
        [full, createOnly, false],
      ] as const) {
        const { invoke, audited } = matterInvoiceRequest(
          scenario,
          actorUserId,
          memberRole,
        );
        const result = await invoke({
          invoiceDate: "2026-10-16",
          currency: "EUR",
          timeEntryIds: [firstEntryId],
        });
        if (!(result instanceof HttpStatusResponse)) {
          panic("Expected a refusal for time on a client invoice");
        }
        expect(result.code).toBe(409);
        expect(result.response).toEqual({
          code: "time_entry_invoiced",
          message:
            "One of the selected time entries is already on another invoice.",
          hint: "Reload the available work and select what is still billable.",
          ...(canOpen && {
            existingInvoice: { workspaceId, invoiceId: scenario.invoiceId },
          }),
        });
        expect(audited).toEqual([]);
      }
    });

    test("hidden shared invoices still reserve only the authorized matter's charges and quota", async () => {
      const { scenario } = await seedSharedCharges();
      const scope = scoped(scenario, scenario.actors.partial);
      const result = await scope(async (tx) => ({
        invoices: await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.id, scenario.invoiceId)),
        lines: await tx
          .select({ id: invoiceLines.id })
          .from(invoiceLines)
          .where(eq(invoiceLines.invoiceId, scenario.invoiceId)),
        charges: await tx
          .select({
            amount: sql<string>`amount::text`,
            mismatches: sql<string>`mismatches::text`,
          })
          .from(
            sql`public.stella_matter_reserved_charges(${scenario.firstMatterId}, 'EUR', NULL)`,
          ),
        quota: await tx
          .select({
            count: sql<string>`public.stella_matter_invoice_count(${scenario.firstMatterId})::text`,
          })
          .from(sql`(SELECT 1) quota`),
        excluded: await tx
          .select({ amount: sql<string>`amount::text` })
          .from(
            sql`public.stella_matter_reserved_charges(${scenario.firstMatterId}, 'EUR', ${scenario.invoiceId})`,
          ),
        mismatchedCurrency: await tx
          .select({
            amount: sql<string>`amount::text`,
            mismatches: sql<string>`mismatches::text`,
          })
          .from(
            sql`public.stella_matter_reserved_charges(${scenario.firstMatterId}, 'USD', NULL)`,
          ),
      }));
      expect(result).toEqual({
        invoices: [],
        lines: [],
        charges: [{ amount: "100", mismatches: "0" }],
        quota: [{ count: "1" }],
        excluded: [{ amount: "0" }],
        mismatchedCurrency: [{ amount: "0", mismatches: "1" }],
      });
      // Both functions authorize independently; knowing a matter ID is insufficient.
      for (const matterId of [
        scenario.secondMatterId,
        (await seedScenario()).firstMatterId,
      ]) {
        await expectSqlState(
          scope(
            async (tx) =>
              await tx
                .select({ amount: sql<string>`amount::text` })
                .from(
                  sql`public.stella_matter_reserved_charges(${matterId}, 'EUR', NULL)`,
                ),
          ),
          "42501",
        );
        await expectSqlState(
          scope(
            async (tx) =>
              await tx
                .select({
                  count: sql<string>`public.stella_matter_invoice_count(${matterId})::text`,
                })
                .from(sql`(SELECT 1) quota`),
          ),
          "42501",
        );
      }
    });
  });
}
