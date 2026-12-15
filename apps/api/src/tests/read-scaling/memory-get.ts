import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  aiMemories,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import getMemory from "@/api/handlers/memories/get";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const seedMemoryGetScaling = async (db: GatedTestDb, size: number) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const createdAt = new Date("2020-01-01T00:00:00Z");

  await db.insert(organization).values({
    id: organizationId,
    name: "Memory get scaling fixture",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values({
    id: userId,
    name: "Memory reader",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt,
  });

  const memoryIds = Array.from({ length: size }, () =>
    createSafeId<"aiMemory">(),
  );
  await db.insert(aiMemories).values(
    memoryIds.map((id, index) => ({
      id,
      organizationId,
      scope: "user" as const,
      userId,
      workspaceId: null,
      kind: "instruction" as const,
      content: `Use numbered paragraphs (${index})`,
      source: "user" as const,
      dedupKey: sha256Hex(id),
      createdBy: userId,
    })),
  );

  const targetMemoryId =
    memoryIds.at(0) ?? panic("Memory get scaling needs at least one memory");

  return {
    db,
    organizationId,
    userId,
    targetMemoryId,
    cleanup: async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

type MemoryGetScalingFixture = Awaited<ReturnType<typeof seedMemoryGetScaling>>;

export const memoryGetScalingScenario = {
  name: "get memory by id",
  definition: getMemory,
  seed: seedMemoryGetScaling,
  measure: async (fixture: MemoryGetScalingFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const featureAccessSnapshot = createFeatureAccessSnapshot({
        organizationId: fixture.organizationId,
        userId: fixture.userId,
        decisions: new Map([
          [
            AI_MEMORY_FEATURE_ID,
            decideFeatureAccess({
              registry: FEATURE_REGISTRY,
              featureId: AI_MEMORY_FEATURE_ID,
              organizationId: fixture.organizationId,
              userId: fixture.userId,
              membership: true,
              user: {
                email: `${fixture.userId}@example.test`,
                emailVerified: true,
              },
              grants: {
                [AI_MEMORY_FEATURE_ID]: [
                  {
                    type: "organization",
                    organizationId: fixture.organizationId,
                  },
                ],
              },
            }),
          ],
        ]),
      });

      const response = await getMemory.handler(
        createTestHandlerContext<Parameters<typeof getMemory.handler>[0]>({
          audit: NO_AUDIT,
          db: NO_DB,
          featureAccessSnapshot,
          memberRole: sessionMemberRole("member"),
          params: { memoryId: fixture.targetMemoryId },
          safeDb: createSafeDb(
            markRlsDatabase(fixture.db),
            [],
            fixture.organizationId,
            fixture.userId,
          ),
          scopedDb: NO_DB,
          session: { activeOrganizationId: fixture.organizationId },
          user: {
            email: `${fixture.userId}@example.test`,
            id: fixture.userId,
          },
        }),
      );

      if (response instanceof HttpStatusResponse) {
        return panic("Memory get scaling requires a memory response");
      }

      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};
