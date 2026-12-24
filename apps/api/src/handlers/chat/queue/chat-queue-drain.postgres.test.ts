import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunApprovalCeiling,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerHarnessReport,
  type DesktopRunnerLinkedFolder,
} from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  chatQueueHolds,
  chatThreads,
  chatTurns,
  organizationSettings,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
} from "@/api/db/schema";
import type { QueuedChatSend } from "@/api/handlers/chat/chat-schema";
import {
  type LocalRunRoute,
  routeLocalRun,
  routeWaitsForComputer,
} from "@/api/handlers/chat/local-run-route";
import {
  type ChatQueueDrainDependencies,
  createChatQueueDrainer,
} from "@/api/handlers/chat/queue/chat-queue-drain";
import { enqueueChatMessageOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import { status } from "@/api/http/status";
import { recordAccountProfessionalUse } from "@/api/lib/auth/professional-use";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { storedChatRunTarget } from "@/api/lib/chat/run-target";
import {
  lockChatThreadForTurnOnTx,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  holdChatQueueOnTx,
  releaseComputerAwayHoldsOnTx,
  takeQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { executedRows } from "@/api/lib/db/executed-rows";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalDoorbell } from "@/api/lib/desktop-runner/doorbell";
import {
  claimRunnerSession,
  recordHarnessStatus,
  releaseRunnerSession,
} from "@/api/lib/desktop-runner/store";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * The queue sends a message as the member who queued it. One queued without
 * a target (the phone queues none) runs where its thread runs: on the
 * thread's computer, waiting for it while it is away, never on stella's own
 * models by default.
 */

// The sender reads the queue and proves the member through the root pool, so
// the fixture is written through it too.
const db = rootDb;
const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const seedThread = async (
  runsOn: ChatRunTarget,
  ceiling: ChatLocalRunApprovalCeiling = "full_auto",
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Queue drain fixture",
    slug: organizationId,
    createdAt: new Date(clock.now()),
  });
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: new Date(clock.now()),
  });
  await db.insert(user).values({
    id: userId,
    name: "Fixture member",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  const accepted = await recordAccountProfessionalUse({
    userId,
    source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
  });
  expect(accepted.isOk()).toBe(true);
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
  await db.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    localRunMaxApprovalMode: ceiling,
  });
  const threadId = createSafeId<"chatThread">();
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    userId,
    title: "Queue drain fixture",
    workspaceId: null,
    ...storedChatRunTarget(runsOn),
  });
  return {
    organizationId,
    threadId,
    userId,
    cleanUp: async () => {
      await db.delete(chatThreads).where(eq(chatThreads.id, threadId));
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

const enqueue = async (
  {
    threadId,
    userId,
  }: { threadId: SafeId<"chatThread">; userId: SafeId<"user"> },
  runTarget: ChatRunTarget | undefined,
  consult?: ChatConsultRequest,
) => {
  const id = createSafeId<"chatMessage">();
  const send: QueuedChatSend = {
    sendMode: CHAT_SEND_MODE.rawOverride,
    message: { id, role: "user", parts: [{ type: "text", content: "next" }] },
    ...(runTarget === undefined ? {} : { runTarget }),
    ...(consult === undefined ? {} : { consult }),
  };
  const queued = await db.transaction(
    async (tx) =>
      await enqueueChatMessageOnTx({
        id,
        send,
        senderUserId: userId,
        threadId,
        tx,
        uploadedFileIds: [],
      }),
  );
  expect(queued.type).toBe("queued");
};

const ROUTED: LocalRunRoute = {
  type: "routed",
  destination: {
    desktopId: Bun.randomUUIDv7(),
    harness: CODEX.harness,
    harnessVersion: "0.50.0",
    model: CODEX.model,
    reasoningEffort: null,
    approvals: CODEX.approvals,
    capabilities: [],
    linkedFolderId: null,
  },
};
const NO_COMPUTER: LocalRunRoute = { type: "no_computer" };

/**
 * A drainer whose send records the target the member named and where the server
 * placed the turn, and starts it, and whose member's computers answer `route`.
 */
const drainerWith = (route: LocalRunRoute) => {
  const sent: { named: unknown; placed: unknown }[] = [];
  const routed: ChatLocalRunTarget[] = [];
  const dependencies: ChatQueueDrainDependencies = {
    send: asTestRaw<ChatQueueDrainDependencies["send"]>(
      async (context: {
        body: { forwardedProps: { runTarget?: unknown } };
        session: {
          serverStartedTurn?: { placement: { runTarget: unknown } };
        };
      }) => {
        sent.push({
          named: context.body.forwardedProps.runTarget,
          placed: context.session.serverStartedTurn?.placement.runTarget,
        });
        return await Promise.resolve(new Response(null));
      },
    ),
    routeLocalRun: async ({ target }) => {
      routed.push(target);
      return await Promise.resolve(Result.ok(route));
    },
    signal: new AbortController().signal,
    now: () => new Date(clock.now()),
  };
  return { drainer: createChatQueueDrainer(dependencies), routed, sent };
};

const holdOf = async (threadId: SafeId<"chatThread">) =>
  (
    await db
      .select({ reason: chatQueueHolds.reason })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, threadId))
  ).at(0)?.reason;

const READY_CODEX: DesktopRunnerHarnessReport = {
  id: "codex",
  state: "ready",
  version: "0.50.0",
  models: [{ id: CODEX.model, label: "GPT-5 Codex", reasoningEfforts: [] }],
  approvalModes: ["ask", "full_auto"],
  capabilities: [],
};

const READY_CLAUDE: DesktopRunnerHarnessReport = {
  id: "claude-code",
  state: "ready",
  version: "2.1.0",
  models: [
    { id: "claude-sonnet-4-6", label: "Claude Sonnet", reasoningEfforts: [] },
  ],
  approvalModes: ["ask", "full_auto"],
  capabilities: [],
};

/** Postgres's current clock, plus an offset in ms, so tests avoid ambient JS time. */
const dbTime = async (offsetMs = 0): Promise<Date> => {
  const row = executedRows(
    await db.execute(
      sql`SELECT clock_timestamp() + (${offsetMs} * interval '1 millisecond') AS now`,
    ),
  ).at(0);
  const value =
    typeof row === "object" && row !== null && "now" in row
      ? row["now"]
      : undefined;
  if (value instanceof Date) {
    return value;
  }
  return typeof value === "string" ? new Date(value) : new Date(clock.now());
};

/**
 * A drainer backed by real `desktop_runners` routing and atomic Postgres
 * `takeQueuedChatMessageOnTx` acceptance, so concurrent drains serialize on
 * the thread lock and deliver each queued message at most once.
 */
const realDrainer = (now: () => Date) => {
  const control = createDesktopRunnerControl({
    db,
    doorbell: createLocalDoorbell(),
    now,
    requestFolderDiff: async () => await Promise.resolve(null),
  });
  const sent: SafeId<"chatMessage">[] = [];
  let routeCalls = 0;
  const dependencies: ChatQueueDrainDependencies = {
    send: asTestRaw<ChatQueueDrainDependencies["send"]>(
      async (context: {
        body: { threadId: SafeId<"chatThread"> };
        session: {
          serverStartedTurn?: {
            type: "queue";
            queuedMessageId: SafeId<"chatMessage">;
            revision: number;
          };
        };
      }) => {
        const queued = context.session.serverStartedTurn;
        if (queued?.type !== "queue") {
          return new Response(null);
        }
        const taken = await withAggregateTransaction(db, async (tx) => {
          if (
            !(await lockChatThreadForTurnOnTx({
              threadId: context.body.threadId,
              tx,
            }))
          ) {
            return "not-due" as const;
          }
          return await takeQueuedChatMessageOnTx({
            id: queued.queuedMessageId,
            revision: queued.revision,
            threadId: context.body.threadId,
            tx,
          });
        });
        if (taken !== "taken") {
          return status(409, { code: CHAT_QUEUE_ERROR_CODE.notDue });
        }
        sent.push(queued.queuedMessageId);
        return new Response(null);
      },
    ),
    routeLocalRun: async ({ owner, target }) => {
      routeCalls += 1;
      return await routeLocalRun({ control, owner, target });
    },
    signal: new AbortController().signal,
    now,
  };
  return {
    drainer: createChatQueueDrainer(dependencies),
    routeCalls: () => routeCalls,
    sent,
  };
};

const seenSinceFor = (now: Date) =>
  new Date(now.getTime() - DESKTOP_RUNNER_TIMING.leaseMs);

const connectRunner = async ({
  desktopId = Bun.randomUUIDv7(),
  harnesses,
  linkedFolders = [],
  now,
  organizationId,
  userId,
}: {
  desktopId?: string;
  harnesses: readonly DesktopRunnerHarnessReport[];
  linkedFolders?: readonly DesktopRunnerLinkedFolder[];
  now: Date;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) => {
  const sessionId = Bun.randomUUIDv7();
  const binding = {
    userId,
    organizationId,
    desktopId,
    deviceJkt: `jkt-${desktopId}`,
    keyId: `key-${desktopId}`,
  };
  const claim = await claimRunnerSession(db, {
    binding,
    sessionId,
    instanceId: "api-test",
    hello: {
      type: "hello",
      protocol: DESKTOP_RUNNER_PROTOCOL.current,
      appVersion: "1.0.0",
      sidecarVersion: "1.0.0",
      harnesses: [...harnesses],
      linkedFolders: [...linkedFolders],
      activeRuns: [],
    },
    now,
    leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
    limits: DESKTOP_RUNNER_LIMITS,
  });
  expect(claim.type).toBe("claimed");
  return { binding, desktopId, sessionId };
};

if (!databaseUrl || !enabled) {
  describe.skip("chat queue drain (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("chat queue drain (postgres)", () => {
    test("a message queued without a target runs on the thread's computer", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const { drainer, routed, sent } = drainerWith(ROUTED);

        await drainer.drain(fixture.threadId);

        expect(routed).toEqual([CODEX]);
        expect(sent).toEqual([{ named: undefined, placed: CODEX }]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test.each<{ runsOn: ChatRunTarget; placed: ChatRunTarget }>([
      { runsOn: { ...CODEX, approvals: "full_auto" }, placed: CODEX },
      {
        runsOn: chatCloudRunTarget("full_auto"),
        placed: chatCloudRunTarget("ask"),
      },
    ])(
      "a message queued without a target is placed within the ceiling and names nothing ($runsOn.kind)",
      async ({ placed, runsOn }) => {
        const fixture = await seedThread(runsOn, "ask");
        try {
          await enqueue(fixture, undefined);
          const { drainer, routed, sent } = drainerWith(ROUTED);

          await drainer.drain(fixture.threadId);

          // A computer is asked for the level the turn then runs at.
          expect(routed).toEqual(placed.kind === "local" ? [placed] : []);
          expect(sent).toEqual([{ named: undefined, placed }]);
        } finally {
          await fixture.cleanUp();
        }
      },
    );

    test("a message queued without a target waits while the thread's computer is away", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const { drainer, sent } = drainerWith(NO_COMPUTER);

        await drainer.drain(fixture.threadId);

        expect(sent).toEqual([]);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a message queued for stella runs there on a thread that runs on a computer", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, CHAT_CLOUD_RUN_TARGET);
        const { drainer, routed, sent } = drainerWith(NO_COMPUTER);

        await drainer.drain(fixture.threadId);

        expect(routed).toEqual([]);
        expect(sent).toEqual([
          { named: CHAT_CLOUD_RUN_TARGET, placed: CHAT_CLOUD_RUN_TARGET },
        ]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a consult queued without a target runs on stella while the thread's computer is away", async () => {
      const fixture = await seedThread({ ...CODEX, approvals: "full_auto" });
      try {
        await enqueue(fixture, undefined, {
          workers: [
            {
              kind: "local",
              harness: "claude-code",
              modelId: "claude-sonnet-4-6",
            },
            { kind: "local", harness: CODEX.harness, modelId: CODEX.model },
          ],
        });
        const { drainer, routed, sent } = drainerWith(NO_COMPUTER);

        await drainer.drain(fixture.threadId);

        expect(routed).toEqual([]);
        expect(sent).toEqual([
          { named: undefined, placed: CHAT_CLOUD_RUN_TARGET },
        ]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a message queued without a target on a thread that runs on stella runs there", async () => {
      const fixture = await seedThread(CHAT_CLOUD_RUN_TARGET);
      try {
        await enqueue(fixture, undefined);
        const { drainer, routed, sent } = drainerWith(ROUTED);

        await drainer.drain(fixture.threadId);

        expect(routed).toEqual([]);
        expect(sent).toEqual([
          { named: undefined, placed: CHAT_CLOUD_RUN_TARGET },
        ]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("normal reconnect without background tasks releases and sends once; close releases nothing", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        let currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);

        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );
        expect(sent).toHaveLength(0);

        // Runner connects then closes before release: close releases nothing.
        currentNow = await dbTime(1000);
        const runner = await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        await releaseRunnerSession(db, runner);
        await drainer.sweep();
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );
        expect(sent).toHaveLength(0);

        // Normal reconnect with codex reported releases and sends once.
        currentNow = await dbTime(2000);
        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        const released = await withAggregateTransaction(
          db,
          async (tx) =>
            await releaseComputerAwayHoldsOnTx({
              ...fixture,
              seenSince: seenSinceFor(currentNow),
              tx,
            }),
        );
        expect(released).toEqual([fixture.threadId]);
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("race: computer connects before hold is written (or harness reported on old connection); sweep still releases and sends", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);

        // Computer connected BEFORE the hold is written (simulating drain
        // reading no_computer, computer connecting, then drain writing hold).
        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: await dbTime(-2000),
        });
        await withAggregateTransaction(
          db,
          async (tx) =>
            await holdChatQueueOnTx({
              hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
              threadId: fixture.threadId,
              tx,
            }),
        );
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Sweep must still release despite hold.created_at > runner.connected_at.
        await drainer.sweep();
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("definite negative reports (needs_login, folder missing on connected computer) release and send instead of holding as computer-away", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Computer connects with codex signed out: definite answer -> sends
        // (so the send records the exact needs_login failure).
        await connectRunner({
          ...fixture,
          harnesses: [{ id: "codex", state: "needs_login", version: "0.50.0" }],
          now: currentNow,
        });
        const released = await withAggregateTransaction(
          db,
          async (tx) =>
            await releaseComputerAwayHoldsOnTx({
              ...fixture,
              seenSince: seenSinceFor(currentNow),
              tx,
            }),
        );
        expect(released).toEqual([fixture.threadId]);
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("hello with only harness A does not release a message waiting for harness B until harness B is reported", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, routeCalls, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Computer connects reporting only claude-code (no codex report yet):
        // neither event release nor sweep releases the codex hold.
        const runner = await connectRunner({
          ...fixture,
          harnesses: [READY_CLAUDE],
          now: currentNow,
        });
        const earlyRelease = await withAggregateTransaction(
          db,
          async (tx) =>
            await releaseComputerAwayHoldsOnTx({
              ...fixture,
              seenSince: seenSinceFor(currentNow),
              tx,
            }),
        );
        expect(earlyRelease).toEqual([]);
        const callsBeforeSweep = routeCalls();
        await drainer.sweep();
        expect(routeCalls()).toBe(callsBeforeSweep);
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Now codex status arrives: release sends once.
        expect(
          await recordHarnessStatus(db, { ...runner, report: READY_CODEX }),
        ).toBe(true);
        const released = await withAggregateTransaction(
          db,
          async (tx) =>
            await releaseComputerAwayHoldsOnTx({
              ...fixture,
              seenSince: seenSinceFor(currentNow),
              tx,
            }),
        );
        expect(released).toEqual([fixture.threadId]);
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("folder target waits while its computer is away even if another computer is connected, then sends when its computer returns", async () => {
      const folderDesktopId = Bun.randomUUIDv7();
      const folderLinkId = Bun.randomUUIDv7();
      const folderTarget: ChatLocalRunTarget = {
        ...CODEX,
        folder: {
          desktopId: folderDesktopId,
          linkId: folderLinkId,
          name: "matter-folder",
        },
      };
      const fixture = await seedThread(folderTarget);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);

        // Another computer with codex ready is connected: folder's computer is
        // still away, so drain holds as computer-away and sweep does not loop.
        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );
        expect(sent).toHaveLength(0);
        await drainer.sweep();
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Folder's computer connects with codex (even if folder is unavailable,
        // it is now a definite answer): releases and sends once.
        await connectRunner({
          ...fixture,
          desktopId: folderDesktopId,
          harnesses: [READY_CODEX],
          linkedFolders: [
            { id: folderLinkId, name: "matter-folder", state: "offline" },
          ],
          now: currentNow,
        });
        await drainer.sweep();
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("two concurrent reconnects send the waiting message exactly once", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime(1000);
        const { drainer: firstDrainer, sent: firstSent } = realDrainer(
          () => currentNow,
        );
        const { drainer: secondDrainer, sent: secondSent } = realDrainer(
          () => currentNow,
        );
        await firstDrainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });

        await Promise.all([
          (async () => {
            await withAggregateTransaction(
              db,
              async (tx) =>
                await releaseComputerAwayHoldsOnTx({
                  ...fixture,
                  seenSince: seenSinceFor(currentNow),
                  tx,
                }),
            );
            await firstDrainer.drain(fixture.threadId);
          })(),
          (async () => {
            await withAggregateTransaction(
              db,
              async (tx) =>
                await releaseComputerAwayHoldsOnTx({
                  ...fixture,
                  seenSince: seenSinceFor(currentNow),
                  tx,
                }),
            );
            await secondDrainer.drain(fixture.threadId);
          })(),
        ]);

        expect(firstSent.length + secondSent.length).toBe(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a failed release transaction on connect is healed by the 15 s sweep", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime(2000);
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        await drainer.sweep();
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("turn-failed holds are never released by reconnect or sweep", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const turnId = createSafeId<"chatTurn">();
        await db.insert(chatTurns).values({
          id: turnId,
          leaseExpiresAt: sql`now() + interval '1 minute'`,
          organizationId: fixture.organizationId,
          userId: fixture.userId,
          userMessageId: createSafeId<"chatMessage">(),
          threadId: fixture.threadId,
          status: "failed",
          workspaceId: null,
        });
        await withAggregateTransaction(
          db,
          async (tx) =>
            await holdChatQueueOnTx({
              hold: { reason: CHAT_QUEUE_HOLD_REASON.turnFailed, turnId },
              threadId: fixture.threadId,
              tx,
            }),
        );
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.turnFailed,
        );

        const currentNow = await dbTime(2000);
        const { drainer, sent } = realDrainer(() => currentNow);
        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        const released = await withAggregateTransaction(
          db,
          async (tx) =>
            await releaseComputerAwayHoldsOnTx({
              ...fixture,
              seenSince: seenSinceFor(currentNow),
              tx,
            }),
        );
        expect(released).toEqual([]);
        await drainer.sweep();
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.turnFailed,
        );
      } finally {
        await fixture.cleanUp();
      }
    });

    test("computer-away release matches routeWaitsForComputer across generated runner states", async () => {
      const harnessReportArb = (id: "codex" | "claude-code") =>
        fc.constantFrom<DesktopRunnerHarnessReport | null>(
          null,
          id === "codex" ? READY_CODEX : READY_CLAUDE,
          { id, state: "needs_login", version: "0.50.0" },
          { id, state: "not_installed" },
        );
      const runnerArb = fc.record({
        slot: fc.constantFrom(0, 1),
        connected: fc.boolean(),
        fresh: fc.boolean(),
        codex: harnessReportArb("codex"),
        claude: harnessReportArb("claude-code"),
        folderAvailable: fc.boolean(),
      });
      await assertProperty(
        "computer-away release matches routeWaitsForComputer across generated runner states",
        fc.asyncProperty(
          fc.record({
            pinFolder: fc.boolean(),
            targetHarness: fc.constantFrom<"codex" | "claude-code">(
              "codex",
              "claude-code",
            ),
            runners: fc.array(runnerArb, { minLength: 0, maxLength: 2 }),
          }),
          async ({ pinFolder, runners, targetHarness }) => {
            const desktopIds = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
            const folderLinkId = Bun.randomUUIDv7();
            const target: ChatLocalRunTarget = {
              kind: "local",
              harness: targetHarness,
              model:
                targetHarness === "codex" ? CODEX.model : "claude-sonnet-4-6",
              approvals: "ask",
              reasoningEffort: null,
              ...(pinFolder
                ? {
                    folder: {
                      desktopId: desktopIds[0] ?? Bun.randomUUIDv7(),
                      linkId: folderLinkId,
                      name: "matter-folder",
                    },
                  }
                : {}),
            };
            const fixture = await seedThread(target);
            try {
              await enqueue(fixture, undefined);
              const now = await dbTime();
              await withAggregateTransaction(
                db,
                async (tx) =>
                  await holdChatQueueOnTx({
                    hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
                    threadId: fixture.threadId,
                    tx,
                  }),
              );
              const seen = new Set<number>();
              for (const spec of runners) {
                if (seen.has(spec.slot)) {
                  continue;
                }
                seen.add(spec.slot);
                const desktopId = desktopIds[spec.slot] ?? Bun.randomUUIDv7();
                const harnesses = [spec.codex, spec.claude].filter(
                  (entry): entry is DesktopRunnerHarnessReport =>
                    entry !== null,
                );
                const lastSeen = spec.fresh
                  ? now
                  : new Date(
                      now.getTime() - DESKTOP_RUNNER_TIMING.leaseMs - 10_000,
                    );
                const linkedFolders: DesktopRunnerLinkedFolder[] =
                  pinFolder && spec.slot === 0
                    ? [
                        {
                          id: folderLinkId,
                          name: "matter-folder",
                          state: spec.folderAvailable ? "available" : "offline",
                        },
                      ]
                    : [];
                const session = await connectRunner({
                  ...fixture,
                  desktopId,
                  harnesses,
                  linkedFolders,
                  now: lastSeen,
                });
                if (!spec.connected) {
                  await releaseRunnerSession(db, session);
                }
              }
              const control = createDesktopRunnerControl({
                db,
                doorbell: createLocalDoorbell(),
                now: () => now,
                requestFolderDiff: async () => await Promise.resolve(null),
              });
              const route = (
                await routeLocalRun({
                  control,
                  owner: {
                    organizationId: fixture.organizationId,
                    userId: fixture.userId,
                  },
                  target,
                })
              ).unwrap();
              const released = await withAggregateTransaction(
                db,
                async (tx) =>
                  await releaseComputerAwayHoldsOnTx({
                    ...fixture,
                    seenSince: seenSinceFor(now),
                    tx,
                  }),
              );
              expect(released.length === 1).toBe(!routeWaitsForComputer(route));
            } finally {
              await fixture.cleanUp();
            }
          },
        ),
        { numRuns: 25 },
      );
    });
  });
}
