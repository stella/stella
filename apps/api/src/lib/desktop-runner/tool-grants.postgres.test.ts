import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import { createTestClock } from "@stll/test-kit";

import { organization, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunners,
  desktopRunnerToolGrants,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { DesktopRunnerDb } from "@/api/lib/desktop-runner/store";
import {
  admitRunCall,
  approveToolGrant,
  recordAskedCall,
} from "@/api/lib/desktop-runner/tool-grants";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const {
  DATABASE_URL: databaseUrl,
  STELLA_RUN_POSTGRES_TESTS: postgresTestGate,
} = process.env;

const TOOL = "save_task";
const ARGS = { title: "Call the court" };
const CALLS_PER_INSTANCE = 4;

if (postgresTestGate !== "true" || databaseUrl === undefined) {
  test.skip("needs a Postgres test database", () => undefined);
} else {
  test("two API instances use each grant once", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const instances = [
        openClient({ max: CALLS_PER_INSTANCE }).db,
        openClient({ max: CALLS_PER_INSTANCE }).db,
      ];
      const owner = {
        organizationId: mintAuthProviderId<"organization">(),
        userId: mintAuthProviderId<"user">(),
      };
      const now = new Date(createTestClock().now());
      const desktopId = Bun.randomUUIDv7();
      const deviceJkt = `jkt-${desktopId}`;
      const runId = Bun.randomUUIDv7();
      const chatThreadId = createSafeId<"chatThread">();
      try {
        await db.insert(organization).values({
          id: owner.organizationId,
          name: "Grant fixture",
          slug: owner.organizationId,
          createdAt: now,
        });
        await db.insert(user).values({
          id: owner.userId,
          name: "Grant member",
          email: `${owner.userId}@example.test`,
        });
        await db
          .insert(chatThreads)
          .values({ ...owner, id: chatThreadId, title: "A run" });
        await db.insert(desktopRunners).values({
          ...owner,
          desktopId,
          deviceJkt,
          keyId: `key-${desktopId}`,
          sessionId: Bun.randomUUIDv7(),
          instanceId: "api-test",
          connection: "connected",
          protocol: DESKTOP_RUNNER_PROTOCOL.current,
          appVersion: "1.4.0",
          sidecarVersion: "1.4.0",
          harnesses: [],
          connectedAt: now,
          lastSeenAt: now,
        });
        await db.insert(desktopRunnerRuns).values({
          ...owner,
          runId,
          desktopId,
          deviceJkt,
          harness: "claude-code",
          harnessVersion: "2.1.309",
          workspaceIds: [],
          state: "running",
          leaseExpiresAt: new Date(now.getTime() + 60_000),
          chatThreadId,
        });
        await db.insert(desktopRunnerCommands).values({
          runId,
          kind: "run.start",
          commandKey: runId,
          payload: { policy: { approvals: "ask" } },
        });
        // SAFETY: the gated client is the same Drizzle Postgres database.
        const runnerDb = asTestRaw<DesktopRunnerDb>(db);
        for (const requestId of [Bun.randomUUIDv7(), Bun.randomUUIDv7()]) {
          await recordAskedCall(runnerDb, {
            runId,
            requestId,
            call: { toolName: TOOL, shownArguments: ARGS },
          });
          await approveToolGrant(runnerDb, { runId, requestId });
        }

        const admitted = await Promise.all(
          instances.flatMap((instance) =>
            Array.from(
              { length: CALLS_PER_INSTANCE },
              async () =>
                await admitRunCall(
                  // SAFETY: as above, another API instance's connection.
                  asTestRaw<DesktopRunnerDb>(instance),
                  { owner, runId, toolName: TOOL, args: ARGS },
                ),
            ),
          ),
        );
        expect(admitted.filter(({ type }) => type === "approved").length).toBe(
          2,
        );
        expect(
          admitted.filter(({ type }) => type === "not_approved").length,
        ).toBe(CALLS_PER_INSTANCE * instances.length - 2);
        const used = await db
          .select({ usedAt: desktopRunnerToolGrants.usedAt })
          .from(desktopRunnerToolGrants)
          .where(eq(desktopRunnerToolGrants.runId, runId));
        expect(used.every(({ usedAt }) => usedAt !== null)).toBe(true);
      } finally {
        await deleteOrganizationsForTest(db, [owner.organizationId]);
        await db.delete(user).where(eq(user.id, owner.userId));
      }
    });
  });
}
