import { panic } from "better-result";
import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS,
  type ChatLocalRunDocument,
} from "@stll/api-contract/chat-local-run-document-call";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestClock } from "@stll/test-kit";

import { organization, user } from "@/api/db/auth-schema";
import { desktopRunnerRuns } from "@/api/db/schema";
import {
  claimDocumentCall,
  openDocumentCall,
  readDocumentCall,
} from "@/api/lib/desktop-runner/document-calls";
import type { DesktopRunnerDb } from "@/api/lib/desktop-runner/store";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const {
  DATABASE_URL: databaseUrl,
  STELLA_RUN_POSTGRES_TESTS: postgresTestGate,
} = process.env;

const DOCUMENT: ChatLocalRunDocument = {
  workspaceId: Bun.randomUUIDv7(),
  entityId: Bun.randomUUIDv7(),
  fileFieldId: Bun.randomUUIDv7(),
};

/** What a claim that waits `waitedMs` for the run's row is told. */
const claimAfterWait = async (url: string, waitedMs: number) =>
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const { db: other } = openClient();
    // SAFETY: the gated clients are the same Drizzle Postgres database.
    const pageDb = asTestRaw<DesktopRunnerDb>(other);
    // SAFETY: as above; the fixture only inserts rows.
    const fixtureDb = asTestRaw<TestDatabase>(db);
    const owner = {
      organizationId: mintAuthProviderId<"organization">(),
      userId: mintAuthProviderId<"user">(),
    };
    const clock = createTestClock();
    const now = () => new Date(clock.now());
    try {
      await db.insert(organization).values({
        id: owner.organizationId,
        name: "Document call fixture",
        slug: owner.organizationId,
        createdAt: now(),
      });
      await db.insert(user).values({
        id: owner.userId,
        name: "Document call member",
        email: `${owner.userId}@example.test`,
      });
      const desktopId = Bun.randomUUIDv7();
      await seedComputer(fixtureDb, { desktopId, owner });
      const { runId, threadId } = await seedChatRun(fixtureDb, {
        desktopId,
        owner,
        tokenMatterIds: [],
      });
      await db
        .update(desktopRunnerRuns)
        .set({ openDocument: DOCUMENT })
        .where(eq(desktopRunnerRuns.runId, runId));
      const opened = await openDocumentCall(pageDb, {
        owner,
        runId,
        toolName: "suggest_changes",
        args: { operations: [] },
        decidedCallId: null,
        now,
      });
      if (opened.type !== "opened") {
        return panic(`Expected a new call, got ${opened.type}`);
      }
      const { callId } = opened;
      const { claim } = await db.transaction(async (holder) => {
        await holder
          .select({ runId: desktopRunnerRuns.runId })
          .from(desktopRunnerRuns)
          .where(eq(desktopRunnerRuns.runId, runId))
          .for("update");
        const waiting = claimDocumentCall(pageDb, {
          owner,
          threadId,
          callId,
          claimId: Bun.randomUUIDv7(),
          document: DOCUMENT,
          now,
        });
        await waitForExternalState({
          description: "the claim waits on the run's row",
          read: async () =>
            (await countHeldLockWaiters(
              async (text) => await holder.execute(sql.raw(text)),
              { locktypes: ["transactionid", "tuple"] },
            )) > 0,
        });
        await clock.advance(waitedMs);
        // Settles only once this transaction ends, so it is not awaited here.
        return { claim: waiting };
      });
      const claimed = await claim;
      return {
        claimed: claimed.type,
        call: await readDocumentCall(pageDb, { owner, runId, callId }),
        releasedAt: now(),
      };
    } finally {
      await deleteOrganizationsForTest(db, [owner.organizationId]);
      await db.delete(user).where(eq(user.id, owner.userId));
    }
  });

if (postgresTestGate !== "true" || databaseUrl === undefined) {
  test.skip("needs a Postgres test database", () => undefined);
} else {
  test("a claim that waited past the call's time for the run is refused", async () => {
    const { call, claimed } = await claimAfterWait(
      databaseUrl,
      CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS + 1,
    );
    expect(claimed).toBe("unavailable");
    expect(call).toEqual({ type: "open" });
  });

  test("a claim that waited within the call's time counts from when it got the run", async () => {
    const { call, claimed, releasedAt } = await claimAfterWait(
      databaseUrl,
      CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS - 1,
    );
    expect(claimed).toBe("claimed");
    expect(call).toEqual({ type: "claimed", claimedAt: releasedAt });
  });
}
