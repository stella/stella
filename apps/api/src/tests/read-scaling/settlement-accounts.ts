import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { sellerProfiles, settlementAccounts } from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import listSettlementAccounts from "@/api/handlers/seller-profiles/accounts/list";
import { HttpStatusResponse } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

const PAGE_SIZE = 5;

/** Seeds `size` active settlement accounts on one seller profile so the first page stays fixed. */
export const seedSettlementAccountScaling = async (
  db: GatedTestDb,
  size: number,
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const sellerProfileId = createSafeId<"sellerProfile">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Settlement account scaling organization",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(user).values({
    id: userId,
    name: "Settlement account scaling actor",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  const featureAccessSnapshot = enrolledTimeBillingSnapshot({
    organizationId,
    userId,
  });
  const safeDb = createMembershipSafeDb(markRlsDatabase(db), {
    organizationId,
    serverValidatedWorkspaceIds: [],
    userId,
    featureAccessSnapshot,
  });
  (
    await safeDb(async (tx) => {
      await tx.insert(sellerProfiles).values({
        id: sellerProfileId,
        organizationId,
        legalName: "Settlement Scaling Law Office",
        defaultCurrency: "EUR",
        isDefault: true,
      });
      await tx.insert(settlementAccounts).values(
        Array.from({ length: size }, (_, index) => ({
          id: createSafeId<"settlementAccount">(),
          organizationId,
          sellerProfileId,
          label: `Account ${String(index + 1).padStart(4, "0")}`,
          currency: "EUR",
          scheme: "iban" as const,
          iban: "DE89370400440532013000",
          isDefault: index === 0,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
          updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
        })),
      );
    })
  ).unwrap();
  const request = new Request("https://example.test/settlement-accounts");
  return {
    sellerProfileId,
    context: {
      user: { id: userId, email: `${userId}@example.test` },
      session: { activeOrganizationId: organizationId },
      featureAccessSnapshot,
      safeDb,
      scopedDb: NO_DB,
      audit: createAuditRecorder({
        organizationId,
        workspaceId: null,
        userId,
        request,
        server: null,
      }),
      request,
    },
    cleanup: async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

type SettlementAccountScalingFixture = Awaited<
  ReturnType<typeof seedSettlementAccountScaling>
>;

export const settlementAccountScalingScenarios = [
  {
    name: "settlement account list",
    type: "read",
    expectedRows: PAGE_SIZE,
    definition: listSettlementAccounts,
    measure: async (fixture: SettlementAccountScalingFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listSettlementAccounts.handler(
          createTestHandlerContext<
            Parameters<typeof listSettlementAccounts.handler>[0]
          >({
            ...fixture.context,
            params: {
              sellerProfileId: fixture.sellerProfileId,
            },
            route: "/v1/seller-profiles/:sellerProfileId/accounts",
            query: { limit: PAGE_SIZE },
          }),
        );
        if (response instanceof HttpStatusResponse) {
          return panic(
            "Settlement account list scaling requires a successful response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.items.length,
        };
      }),
  },
] as const;
