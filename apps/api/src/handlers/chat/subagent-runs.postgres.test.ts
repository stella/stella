import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import { chatSubagentRuns, chatThreads } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

import { claimSubagentRun } from "./subagent-runs";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

const pidOf = (rows: readonly Record<string, unknown>[]) => {
  const pid = rows.at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

describe.skipIf(!runPostgresTests)("claiming a subagent run (postgres)", () => {
  test("a retention delete racing the claim leaves the run not found, never busy", async () => {
    const url = databaseUrl ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const { db } = openClient();
      const sweeper = openClient();
      const claimant = openClient();
      const observer = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const threadId = createSafeId<"chatThread">();
      const runId = createSafeId<"chatSubagentRun">();
      await db.insert(user).values({
        id: userId,
        name: "Subagent member",
        email: `${userId}@example.test`,
      });
      try {
        await db.insert(organization).values({
          id: organizationId,
          name: "Subagent organization",
          slug: organizationId,
          createdAt: new Date(clock.now()),
        });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(clock.now()),
        });
        await db.insert(chatThreads).values({
          id: threadId,
          organizationId,
          userId,
          title: "Delegated review",
        });
        await db.insert(chatSubagentRuns).values({
          id: runId,
          organizationId,
          userId,
          threadId,
          workspaceId: null,
          effort: "standard",
          modelId: null,
          status: "completed",
          leaseToken: createSafeId<"chatSubagentRunLease">(),
          documentScope: "all",
          transcript: [],
        });
        // One connection per client, so these are the sessions below.
        const sweeperPid = pidOf(
          await sweeper.sql`SELECT pg_backend_pid() AS pid`,
        );
        const claimantPid = pidOf(
          await claimant.sql`SELECT pg_backend_pid() AS pid`,
        );

        // The sweep deletes the run and has not committed when the claim
        // reads it; the claim waits on the row and finds it gone.
        const pending = await sweeper.db.transaction(async (tx) => {
          await tx
            .delete(chatSubagentRuns)
            .where(eq(chatSubagentRuns.id, runId));
          const claim = claimSubagentRun({
            safeDb: createSafeDb(
              markRlsDatabase(claimant.db),
              [],
              organizationId,
              userId,
            ),
            owner: { organizationId, threadId, userId },
            runId,
          });
          await waitForBlockedPid(observer.sql, {
            waitingPid: claimantPid,
            holdingPid: sweeperPid,
          });
          return { claim };
        });
        const claimed = await pending.claim;

        expect(Result.isOk(claimed) ? claimed.value.type : null).toBe(
          "not_found",
        );
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });
  });
});
