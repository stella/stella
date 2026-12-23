import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  BILLING_STATUS,
  entities,
  expenses,
  featureEnrolments,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { unwrapStatus } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import updateExpense from "./update";

const databaseUrl = process.env["DATABASE_URL"];
const CREATED_AT = new Date("2026-01-01T00:00:00Z");
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("expense approval and the matter lead (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  type Clients = Parameters<Parameters<typeof withGatedTestClients>[1]>[0];

  /** A draft expense in a matter the acting member leads. */
  const withLedMatter = async (
    { openClient }: Clients,
    run: (matter: {
      setup: ReturnType<Clients["openClient"]>;
      workspaceId: ReturnType<typeof createSafeId<"workspace">>;
      expenseId: ReturnType<typeof createSafeId<"expense">>;
      approve: (options?: {
        beforeCommit: () => Promise<void>;
      }) => Promise<unknown>;
      approvalPid: number;
    }) => Promise<void>,
  ) => {
    const setup = openClient();
    const approval = openClient();
    const organizationId = mintAuthProviderId<"organization">();
    const leadId = mintAuthProviderId<"user">();
    const workspaceId = createSafeId<"workspace">();
    const matterId = createSafeId<"entity">();
    const expenseId = createSafeId<"expense">();
    const [session] = await approval.sql<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
    if (!session) {
      throw new Error("Approval session is missing");
    }
    try {
      await setup.db.insert(user).values({
        id: leadId,
        name: "Matter lead",
        email: `${leadId}@billing.test`,
        emailVerified: true,
      });
      await setup.db.insert(organization).values({
        id: organizationId,
        name: "Billing",
        slug: organizationId,
        createdAt: CREATED_AT,
      });
      await setup.db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId: leadId,
        role: "member",
        createdAt: CREATED_AT,
      });
      await setup.db.insert(featureEnrolments).values({
        organizationId,
        userId: leadId,
        featureId: "time-billing",
      });
      await setup.db.insert(workspaces).values({
        id: workspaceId,
        organizationId,
        name: "Billing",
        reference: workspaceId,
        leadUserId: leadId,
      });
      await setup.db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId: leadId,
      });
      await setup.db.insert(entities).values({
        id: matterId,
        workspaceId,
        name: "Work item",
        kind: "document",
      });
      await setup.db.insert(expenses).values({
        id: expenseId,
        organizationId,
        workspaceId,
        matterId,
        dateIncurred: "2026-10-01",
        amount: cents(1000),
        currency: "USD",
        category: "filing_fee",
        description: "Filing",
        status: BILLING_STATUS.DRAFT,
      });
      await run({
        setup,
        workspaceId,
        expenseId,
        approvalPid: session.pid,
        approve: async (options) =>
          unwrapStatus(
            await updateExpense.handler(
              asTestRaw<Parameters<typeof updateExpense.handler>[0]>({
                workspaceId,
                user: { id: leadId },
                session: { activeOrganizationId: organizationId },
                memberRole: sessionMemberRole("member"),
                request: new Request("https://example.test/billing"),
                route: "/v1/expenses/:workspaceId" satisfies ApiRoutePath,
                recordAuditEvent: async () => {
                  await options?.beforeCommit();
                },
                safeDb: createSafeDb(
                  markRlsDatabase(approval.db),
                  [workspaceId],
                  organizationId,
                  leadId,
                ),
                body: { id: expenseId, status: BILLING_STATUS.APPROVED },
              }),
            ),
          ),
      });
    } finally {
      await setup.db.delete(expenses).where(eq(expenses.id, expenseId));
      await setup.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      await deleteOrganizationsForTest(setup.db, [organizationId]);
      await setup.db.delete(user).where(eq(user.id, leadId));
    }
  };

  describe("expense approval and the matter lead (postgres)", () => {
    test("an approval waits for a lead change in progress and follows its outcome", async () => {
      await withGatedTestClients(databaseUrl, async (clients) => {
        await withLedMatter(
          clients,
          async ({ setup, workspaceId, expenseId, approve, approvalPid }) => {
            const change = clients.openClient();
            const changed = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const changing = change.db.transaction(async (tx) => {
              await tx
                .update(workspaces)
                .set({ leadUserId: null })
                .where(eq(workspaces.id, workspaceId));
              changed.resolve(undefined);
              await release.promise;
            });
            let approving: Promise<unknown> | undefined;
            try {
              await Promise.race([changed.promise, changing]);
              approving = approve();
              await waitForExternalState({
                description: "the approval waits on the lead change",
                read: async () =>
                  (
                    await setup.sql<
                      { blocked: boolean }[]
                    >`SELECT cardinality(pg_blocking_pids(${approvalPid})) > 0 AS blocked`
                  ).at(0)?.blocked === true,
              });
              release.resolve(undefined);
              await changing;
              expect(await approving).toMatchObject({
                code: 403,
                value: { code: "permission_denied" },
              });
              const stored = await setup.db.query.expenses.findFirst({
                where: { id: { eq: expenseId } },
              });
              expect(stored?.status).toBe(BILLING_STATUS.DRAFT);
            } finally {
              release.resolve(undefined);
              await Promise.allSettled([changing, approving]);
            }
          },
        );
      });
    }, 30_000); // timeout: two sessions on separate clients, one waiting on the other's commit

    test("a lead change waits for an approval in progress", async () => {
      await withGatedTestClients(databaseUrl, async (clients) => {
        await withLedMatter(
          clients,
          async ({ setup, workspaceId, expenseId, approve }) => {
            const change = clients.openClient();
            const [session] = await change.sql<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            if (!session) {
              throw new Error("Lead change session is missing");
            }
            const decided = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const approving = approve({
              beforeCommit: async () => {
                decided.resolve(undefined);
                await release.promise;
              },
            });
            let changing: Promise<unknown> | undefined;
            try {
              await Promise.race([
                decided.promise,
                approving.then(() => {
                  throw new Error("Approval finished before the barrier");
                }),
              ]);
              changing = change.db.transaction(
                async (tx) =>
                  await tx
                    .update(workspaces)
                    .set({ leadUserId: null })
                    .where(eq(workspaces.id, workspaceId)),
              );
              await waitForExternalState({
                description: "the lead change waits on the approval",
                read: async () =>
                  (
                    await setup.sql<
                      { blocked: boolean }[]
                    >`SELECT cardinality(pg_blocking_pids(${session.pid})) > 0 AS blocked`
                  ).at(0)?.blocked === true,
              });
              release.resolve(undefined);
              expect(await approving).toEqual({
                code: undefined,
                value: { id: expenseId },
              });
              await changing;
            } finally {
              release.resolve(undefined);
              await Promise.allSettled([approving, changing]);
            }
          },
        );
      });
    }, 30_000); // timeout: two sessions on separate clients, one waiting on the other's commit
  });
}
