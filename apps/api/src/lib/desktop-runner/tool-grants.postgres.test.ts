import { panic } from "better-result";
import { expect, test } from "bun:test";
import { and, eq, isNotNull } from "drizzle-orm";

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
import type { RunCallAdmission } from "@/api/lib/desktop-runner/tool-grants";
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
const CALLS = 2 * CALLS_PER_INSTANCE;

type GrantFixture = {
  db: DesktopRunnerDb;
  /** One call, as an API instance with its own connection makes it. */
  call: () => Promise<RunCallAdmission>;
  /** Calls made at once, half of them by each of two API instances. */
  callsAtOnce: () => Promise<RunCallAdmission[]>;
  runId: string;
  stopRun: () => Promise<unknown>;
  usedGrants: () => Promise<string[]>;
};

const withGrants = async (
  url: string,
  count: number,
  verify: (fixture: GrantFixture) => Promise<void>,
) =>
  await withGatedTestClients(url, async ({ openClient }) => {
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
      for (let index = 0; index < count; index += 1) {
        const requestId = Bun.randomUUIDv7();
        await recordAskedCall(runnerDb, {
          organizationId: owner.organizationId,
          runId,
          requestId,
          call: { toolName: TOOL, shownArguments: ARGS },
          askedHash: null,
        });
        await approveToolGrant(runnerDb, { runId, requestId });
      }
      const callFrom = async (instance: unknown) =>
        await admitRunCall(
          // SAFETY: as above, another API instance's connection.
          asTestRaw<DesktopRunnerDb>(instance),
          { owner, runId, toolName: TOOL, args: ARGS },
        );
      await verify({
        db: runnerDb,
        call: async () => await callFrom(instances.at(0)),
        callsAtOnce: async () =>
          await Promise.all(
            instances.flatMap((instance) =>
              Array.from(
                { length: CALLS_PER_INSTANCE },
                async () => await callFrom(instance),
              ),
            ),
          ),
        runId,
        stopRun: async () =>
          await db.insert(desktopRunnerCommands).values({
            runId,
            kind: "run.interrupt",
            commandKey: Bun.randomUUIDv7(),
            payload: {},
          }),
        usedGrants: async () =>
          (
            await db
              .select({ requestId: desktopRunnerToolGrants.requestId })
              .from(desktopRunnerToolGrants)
              .where(
                and(
                  eq(desktopRunnerToolGrants.runId, runId),
                  isNotNull(desktopRunnerToolGrants.usedAt),
                ),
              )
          )
            .map(({ requestId }) => requestId)
            .toSorted(),
      });
    } finally {
      await deleteOrganizationsForTest(db, [owner.organizationId]);
      await db.delete(user).where(eq(user.id, owner.userId));
    }
  });

const approvedBy = (admitted: readonly RunCallAdmission[]) =>
  admitted
    .flatMap((admission) =>
      admission.type === "approved" ? [admission.requestId] : [],
    )
    .toSorted();

if (postgresTestGate !== "true" || databaseUrl === undefined) {
  test.skip("needs a Postgres test database", () => undefined);
} else {
  test.each([2, CALLS])(
    "calls made at once use each of %d grants once",
    async (count) => {
      await withGrants(
        databaseUrl,
        count,
        async ({ callsAtOnce, usedGrants }) => {
          const admitted = await callsAtOnce();
          const approved = approvedBy(admitted);
          expect(new Set(approved).size).toBe(count);
          expect(approved).toEqual(await usedGrants());
          expect(
            admitted.filter(({ type }) => type === "not_approved"),
          ).toHaveLength(CALLS - count);
        },
      );
    },
  );

  test("a call passes over a grant another holds, and does not wait", async () => {
    await withGrants(
      databaseUrl,
      2,
      async ({ call, db, runId, usedGrants }) => {
        const [held, other] = await db
          .select({ requestId: desktopRunnerToolGrants.requestId })
          .from(desktopRunnerToolGrants)
          .where(eq(desktopRunnerToolGrants.runId, runId))
          .orderBy(
            desktopRunnerToolGrants.approvedAt,
            desktopRunnerToolGrants.requestId,
          );
        const heldId = held?.requestId ?? panic("Expected a grant");
        const otherId = other?.requestId ?? panic("Expected a second grant");
        await db.transaction(async (tx) => {
          await tx
            .select({ requestId: desktopRunnerToolGrants.requestId })
            .from(desktopRunnerToolGrants)
            .where(
              and(
                eq(desktopRunnerToolGrants.runId, runId),
                eq(desktopRunnerToolGrants.requestId, heldId),
              ),
            )
            .for("update");
          expect(await call()).toMatchObject({
            type: "approved",
            requestId: otherId,
          });
          expect(await call()).toEqual({ type: "not_approved" });
        });
        expect(await usedGrants()).toEqual([otherId]);
        expect(await call()).toMatchObject({
          type: "approved",
          requestId: heldId,
        });
      },
    );
  });

  test("a run stopped during calls uses no grant for a refused one", async () => {
    await withGrants(
      databaseUrl,
      CALLS,
      async ({ call, callsAtOnce, stopRun, usedGrants }) => {
        const [admitted] = await Promise.all([callsAtOnce(), stopRun()]);
        const approved = approvedBy(admitted);
        expect(approved).toEqual(await usedGrants());
        expect(
          admitted.filter(({ type }) => type === "run_unavailable"),
        ).toHaveLength(CALLS - approved.length);
        expect(await call()).toEqual({ type: "run_unavailable" });
        expect(await usedGrants()).toEqual(approved);
      },
    );
  });
}
