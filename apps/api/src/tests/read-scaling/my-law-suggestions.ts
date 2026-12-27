import { panic } from "better-result";
import { inArray } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { agentSkillLawMemberSettings } from "@/api/db/schema";
import getMyLawSuggestions from "@/api/handlers/organization-settings/my-law-suggestions/get";
import { isHttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

/** A member who agreed, among `size` colleagues who agreed as well. */
export const seedMyLawSuggestionsScaling = async (
  db: GatedTestDb,
  size: number,
) => {
  const owner = await seedSkillMonitorScaling(db, 1);
  const { organizationId } = owner;
  const colleagues = Array.from({ length: size }, () =>
    mintAuthProviderId<"user">(),
  );
  const cleanup = async () => {
    await owner.cleanup();
    await db.delete(user).where(inArray(user.id, colleagues));
  };
  try {
    await db.insert(user).values(
      colleagues.map((id) => ({
        id,
        name: "Fixture colleague",
        email: `${id}@example.test`,
        emailVerified: true,
      })),
    );
    await db.insert(member).values(
      colleagues.map((userId) => ({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId,
        role: "member",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      })),
    );
    await db.insert(agentSkillLawMemberSettings).values(
      [owner.userId, ...colleagues].map((userId) => ({
        organizationId,
        userId,
        answer: "agreed" as const,
        answeredAt: new Date("2026-01-01T00:00:00Z"),
      })),
    );
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { ...owner, cleanup };
};

type Fixture = Awaited<ReturnType<typeof seedMyLawSuggestionsScaling>>;

/** One member's own answer: one row by key, however many colleagues agreed. */
export const myLawSuggestionsScalingScenario = {
  name: "own law suggestions answer",
  definition: getMyLawSuggestions,
  measure: async ({ organizationId, userId, scopedDb, safeDb }: Fixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await getMyLawSuggestions.handler(
        createTestHandlerContext<
          Parameters<typeof getMyLawSuggestions.handler>[0]
        >({
          audit: NO_AUDIT,
          scopedDb,
          safeDb,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
        }),
      );
      if (isHttpStatusResponse(response) || response.answer !== "agreed") {
        return panic("The scaling read requires a stored answer");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};
