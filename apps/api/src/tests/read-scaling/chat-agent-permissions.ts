import { panic } from "better-result";
import { inArray } from "drizzle-orm";

import { CHAT_LOCAL_RUN_HARNESSES } from "@stll/api-contract/chat-run-target";

import { user } from "@/api/db/auth-schema";
import { chatAgentPermissions } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import listAgentPermissions from "@/api/handlers/chat/agent-permissions/list";
import { HttpStatusResponse } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

/** The member's own permissions, one for each agent: the same at every size. */
export const AGENT_PERMISSIONS_PAGE = CHAT_LOCAL_RUN_HARNESSES.length;

type SeedOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** Colleagues with permissions of their own, which the read must not walk. */
  size: number;
};

/** Seeds the member's permissions beside those of `size` other people. */
export const seedAgentPermissionsScaling = async (
  database: TestDatabase,
  { organizationId, userId, size }: SeedOptions,
) => {
  const colleagues = Array.from({ length: size }, () =>
    mintAuthProviderId<"user">(),
  );
  await database.insert(user).values(
    colleagues.map((id) => ({
      id,
      name: "Scaling colleague",
      email: `${id}@permissions.test`,
    })),
  );
  const holders = [userId, ...colleagues];
  await database.insert(chatAgentPermissions).values(
    holders.flatMap((holder) =>
      CHAT_LOCAL_RUN_HARNESSES.map((harness) => ({
        organizationId,
        userId: holder,
        harness,
        subjectType: "web_search" as const,
        subjectKey: "",
      })),
    ),
  );
  return {
    cleanup: async () => {
      await database
        .delete(chatAgentPermissions)
        .where(inArray(chatAgentPermissions.userId, holders));
      await database.delete(user).where(inArray(user.id, colleagues));
    },
    database: withQueryLogger(database, queryCountLogger),
    organizationId,
    userId,
  };
};

type AgentPermissionsFixture = Awaited<
  ReturnType<typeof seedAgentPermissionsScaling>
>;

export const agentPermissionsScalingScenario = {
  name: "chat agent permissions",
  definition: listAgentPermissions,
  measure: async (fixture: AgentPermissionsFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listAgentPermissions.handler(
        asTestRaw<Parameters<typeof listAgentPermissions.handler>[0]>({
          query: {},
          request: new Request(
            "https://example.test/v1/chat/agent-permissions",
          ),
          route: "/v1/chat/agent-permissions",
          safeDb: createSafeDb(
            fixture.database,
            [],
            fixture.organizationId,
            fixture.userId,
          ),
          session: { activeOrganizationId: fixture.organizationId },
          user: { id: fixture.userId },
          memberRole: sessionMemberRole("member"),
        }),
      );
      if (
        response instanceof HttpStatusResponse ||
        !("permissions" in response)
      ) {
        return panic("Agent permission scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.permissions.length,
      };
    }),
};
