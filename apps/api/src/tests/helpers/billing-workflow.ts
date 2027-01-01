import { and, eq, inArray, isNull } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  featureEnrolments,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  organizationSettings,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createSafeDb,
  createScopedDb,
  markRlsDatabase,
  type TransactionOf,
} from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteMatterBillingRecords } from "@/api/tests/helpers/matter-billing-cleanup";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

const organizationResources = {
  "organization-settings/billing-drafts": [
    AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
  ],
  "number-series": [AUDIT_RESOURCE_TYPE.NUMBER_SERIES],
  "vat-rates": [AUDIT_RESOURCE_TYPE.VAT_RATE],
  "seller-profiles": [AUDIT_RESOURCE_TYPE.SELLER_PROFILE],
  "firm-billing-codes": [AUDIT_RESOURCE_TYPE.BILLING_CODE],
  "rate-cards": [
    AUDIT_RESOURCE_TYPE.RATE_TABLE,
    AUDIT_RESOURCE_TYPE.RATE_ENTRY,
  ],
  "saved-time-narratives": [AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE],
};

const resources = {
  ...organizationResources,
  "billing-codes": [AUDIT_RESOURCE_TYPE.BILLING_CODE],
  rates: [
    AUDIT_RESOURCE_TYPE.RATE_TABLE,
    AUDIT_RESOURCE_TYPE.RATE_ENTRY,
    AUDIT_RESOURCE_TYPE.WORKSPACE,
  ],
  expenses: [AUDIT_RESOURCE_TYPE.EXPENSE],
  invoices: [
    AUDIT_RESOURCE_TYPE.INVOICE,
    AUDIT_RESOURCE_TYPE.TIME_ENTRY,
    AUDIT_RESOURCE_TYPE.EXPENSE,
  ],
  "time-entries": [AUDIT_RESOURCE_TYPE.TIME_ENTRY],
  "time-timers": [AUDIT_RESOURCE_TYPE.TIME_TIMER],
};

const makeScope = () => ({
  organizationId: mintAuthProviderId<"organization">(),
  workspaceId: createSafeId<"workspace">(),
  actors: {
    admin: mintAuthProviderId<"user">(),
    owner: mintAuthProviderId<"user">(),
    member: mintAuthProviderId<"user">(),
    intern: mintAuthProviderId<"user">(),
  },
});

type Scope = ReturnType<typeof makeScope>;

const seed = async (
  db: GatedTestDb,
  { organizationId, workspaceId, actors }: Scope,
) => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  const userIds = Object.values(actors);
  await db.insert(user).values(
    userIds.map((id) => ({
      id,
      name: "Timekeeper",
      email: `${id}@example.test`,
      emailVerified: true,
    })),
  );
  await db.insert(organization).values({
    id: organizationId,
    name: "Time billing",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values(
    Object.entries(actors).map(([role, userId]) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role,
      createdAt,
    })),
  );
  await db.insert(featureEnrolments).values(
    userIds.map((userId) => ({
      organizationId,
      userId,
      featureId: "time-billing" as const,
    })),
  );
  await db.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    timeMinimumUnitMinutes: 6,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease review",
    reference: workspaceId,
  });
  await db
    .insert(workspaceMembers)
    .values(userIds.map((userId) => ({ workspaceId, userId })));
};

const workflow = (
  db: GatedTestDb,
  { organizationId, workspaceId, actors }: Scope,
  resource: keyof typeof resources,
) => {
  const database = markRlsDatabase(db);
  const organizationScoped = Object.hasOwn(organizationResources, resource);
  const scope = organizationScoped ? [] : [workspaceId];
  const context = (
    method: "GET" | "PATCH" | "DELETE" | "POST" | "PUT",
    role: keyof typeof actors,
    suffix:
      | ""
      | "/batch"
      | "/arrangement"
      | "/first"
      | "/suggestions"
      | {
          sellerProfileId: SafeId<"sellerProfile">;
          child?: "/logo" | "/default";
        }
      | {
          sellerProfileId: SafeId<"sellerProfile">;
          settlementAccountId: SafeId<"settlementAccount">;
          child?: "/default" | "/archive";
        }
      | { numberSeriesId: SafeId<"numberSeries">; child?: "/default" }
      | { vatRateId: SafeId<"vatRate"> }
      | { rateTableId: SafeId<"rateTable"> }
      | { personalId: SafeId<"timeTimer"> | SafeId<"savedTimeNarrative"> }
      | { organizationPath: "/approve" | "/approval-queue/return" | "/start" }
      | {
          timerId: SafeId<"timeTimer">;
          action: "confirm" | "pause" | "resume" | "stop";
        }
      | {
          invoiceId: SafeId<"invoice">;
          child?: { path: string; route: string };
        } = "",
  ) => {
    const userId = actors[role];
    const target = () => {
      const prefix = organizationScoped ? "" : `/${workspaceId}`;
      const pattern = organizationScoped ? "" : "/:workspaceId";
      if (typeof suffix === "string") {
        return {
          path: `${prefix}${suffix}`,
          route: `${pattern}${suffix}`,
        };
      }
      if ("sellerProfileId" in suffix) {
        if ("settlementAccountId" in suffix) {
          return {
            path: `/${suffix.sellerProfileId}/accounts/${suffix.settlementAccountId}${suffix.child ?? ""}`,
            route: `/:sellerProfileId/accounts/:settlementAccountId${suffix.child ?? ""}`,
          };
        }
        return {
          path: `/${suffix.sellerProfileId}${suffix.child ?? ""}`,
          route: `/:sellerProfileId${suffix.child ?? ""}`,
        };
      }
      if ("numberSeriesId" in suffix) {
        return {
          path: `/${suffix.numberSeriesId}${suffix.child ?? ""}`,
          route: `/:numberSeriesId${suffix.child ?? ""}`,
        };
      }
      if ("vatRateId" in suffix) {
        return {
          path: `/${suffix.vatRateId}`,
          route: "/:vatRateId",
        };
      }
      if ("rateTableId" in suffix) {
        return {
          path: `${prefix}/${suffix.rateTableId}/entries`,
          route: `${pattern}/:rateTableId/entries`,
        };
      }
      if ("organizationPath" in suffix) {
        return {
          path: suffix.organizationPath,
          route: suffix.organizationPath,
        };
      }
      if ("timerId" in suffix) {
        const admin = suffix.action === "stop" ? "/admin" : "";
        return {
          path: `${admin}/${suffix.timerId}/${suffix.action}`,
          route: `${admin}/:id/${suffix.action}`,
        };
      }
      if ("personalId" in suffix) {
        return { path: `/${suffix.personalId}`, route: "/:id" };
      }
      return {
        path: `/${workspaceId}/${suffix.invoiceId}${suffix.child?.path ?? ""}`,
        route: `/:workspaceId/:invoiceId${suffix.child?.route ?? ""}`,
      };
    };
    const { path, route } = target();
    const request = new Request(`https://example.test/v1/${resource}${path}`, {
      method,
    });
    return {
      workspaceId,
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      featureAccessSnapshot: enrolledTimeBillingSnapshot({
        organizationId,
        userId,
      }),
      request,
      route: `/v1/${resource}${route}`,
      safeDb: createSafeDb(database, scope, organizationId, userId),
      scopedDb: createScopedDb(database, scope, organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId: organizationScoped ? null : workspaceId,
        userId,
        request,
        server: null,
      }),
    };
  };

  // Independent readback also covers adjacent matter rows for organization writes.
  const scopedRead = createScopedDb(
    database,
    [workspaceId],
    organizationId,
    actors.owner,
  );
  const readEvents = async (tx: TransactionOf<GatedTestDb>) =>
    await tx
      .select({
        action: auditLogs.action,
        resourceId: auditLogs.resourceId,
        userId: auditLogs.userId,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          organizationScoped
            ? isNull(auditLogs.workspaceId)
            : eq(auditLogs.workspaceId, workspaceId),
          inArray(auditLogs.resourceType, resources[resource]),
        ),
      );
  return {
    db,
    organizationId,
    workspaceId,
    userId: actors.owner,
    memberId: actors.member,
    context,
    scopedRead,
    readEvents,
  };
};

export type BillingWorkflow = ReturnType<typeof workflow>;

export const withBillingWorkflow = async (
  databaseUrl: string,
  resource: keyof typeof resources,
  run: (
    fixture: BillingWorkflow,
    /** `own` answers on a connection of its own, for two writes at once. */
    contextFor: (
      resource: keyof typeof resources,
      connection?: "shared" | "own",
    ) => BillingWorkflow["context"],
  ) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const scope = makeScope();
    try {
      await seed(db, scope);
      await run(
        workflow(db, scope, resource),
        (target, connection = "shared") =>
          workflow(connection === "own" ? openClient().db : db, scope, target)
            .context,
      );
    } finally {
      await deleteMatterBillingRecords(db, {
        workspaceIds: [scope.workspaceId],
      });
      await deleteOrganizationsForTest(db, [scope.organizationId]);
      await db
        .delete(user)
        .where(inArray(user.id, Object.values(scope.actors)));
    }
  });

export const withClientBilling = async (
  databaseUrl: string,
  run: (fixture: BillingWorkflow) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "invoices", async (fixture) => {
    try {
      await run(fixture);
    } finally {
      // Client drafts have no single owning matter.
      await deleteMatterBillingRecords(fixture.db, {
        organizationIds: [fixture.organizationId],
      });
    }
  });
