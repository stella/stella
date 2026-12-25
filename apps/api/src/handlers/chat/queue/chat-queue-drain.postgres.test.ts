import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { AI_FAILURE_CODES } from "@stll/api-contract";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_REFUSAL,
  chatCloudRunTarget,
  type ChatLocalRunApprovalCeiling,
  type ChatLocalRunTarget,
  chatRunPlaceOf,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_RUN_MODE } from "@stll/api-contract/chat-turn-request";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerHarnessReport,
  type DesktopRunnerLinkedFolder,
} from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import { readComputerAwayThreadsOfSender, rootDb } from "@/api/db/root";
import {
  chatMessages,
  chatQueueHolds,
  chatThreads,
  chatThreadShares,
  chatTurns,
  featureEnrolments,
  organizationSettings,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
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
import { answerChatQueueDoorbell } from "@/api/lib/chat/chat-queue-doorbell";
import {
  chatRunTargetOf,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import { resolveServerStartedMember } from "@/api/lib/chat/server-started-member";
import {
  lockChatThreadForTurnOnTx,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  holdChatQueueOnTx,
  releaseChatQueueOnTx,
  removeQueuedChatMessageOnTx,
  takeQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { executedRows } from "@/api/lib/db/executed-rows";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalDoorbell } from "@/api/lib/desktop-runner/doorbell";
import {
  claimRunnerSession,
  type MemberRunner,
  recordHarnessStatus,
  releaseRunnerSession,
} from "@/api/lib/desktop-runner/store";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * The queue sends a message as the member who queued it. One queued without
 * a target (the phone names only the place it showed) runs where its thread
 * runs, with the thread's settings of now: on the thread's computer, waiting
 * for it while it is away, never on stella's own models by default. Once the
 * thread moved, it runs in the place its member was shown, at Ask at most.
 * One that names its target (the web's) keeps to it, at the lowest of the level
 * it names, its thread's and the organization's limit of now. Neither changes
 * what the thread stores.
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
  agents: "on" | "off" = "on",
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
  if (agents === "on") {
    await db.insert(featureEnrolments).values({
      featureId: DESKTOP_RUNNER_FEATURE_ID,
      organizationId,
      userId,
    });
  }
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
  said: Pick<QueuedChatSend, "consult" | "runMode" | "shownPlace"> = {},
) => {
  const id = createSafeId<"chatMessage">();
  const send: QueuedChatSend = {
    sendMode: CHAT_SEND_MODE.rawOverride,
    message: { id, role: "user", parts: [{ type: "text", content: "next" }] },
    ...(runTarget === undefined ? {} : { runTarget }),
    ...said,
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
  return id;
};

/** Queues a message as the phone does: it names the place its thread showed. */
const enqueueShown = async (
  fixture: Parameters<typeof enqueue>[0],
  shown: ChatRunTarget,
) => await enqueue(fixture, undefined, { shownPlace: chatRunPlaceOf(shown) });

const moveThread = async (
  threadId: SafeId<"chatThread">,
  target: ChatRunTarget,
) => {
  await db
    .update(chatThreads)
    .set(storedChatRunTarget(target))
    .where(eq(chatThreads.id, threadId));
};

const storedTargetOf = async (threadId: SafeId<"chatThread">) => {
  const stored = await db.query.chatThreads.findFirst({
    where: { id: { eq: threadId } },
    columns: { chatLocalRunTarget: true, chatCloudApprovals: true },
  });
  return stored === undefined ? null : chatRunTargetOf(stored);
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

const readNoRunners: ChatQueueDrainDependencies["readMemberRunners"] =
  async () => await Promise.resolve(Result.ok([]));

/** A computer that reports `harnesses`. */
const reporting = (
  ...harnesses: DesktopRunnerHarnessReport[]
): MemberRunner => ({
  desktopId: Bun.randomUUIDv7(),
  appVersion: "1.0.0",
  connected: true,
  lastSeenAt: new Date(clock.now()),
  harnesses,
  linkedFolders: [],
  approvedFolderIds: [],
});

/**
 * A drainer whose send records the target the member named and where the server
 * placed the turn, and starts it, and whose member's computers answer `route`
 * and report `runners`.
 */
const drainerWith = (
  route: LocalRunRoute,
  runners: readonly MemberRunner[] = [],
) => {
  const sent: { named: unknown; placed: unknown }[] = [];
  const routed: ChatLocalRunTarget[] = [];
  const dependencies: ChatQueueDrainDependencies = {
    send: asTestRaw<ChatQueueDrainDependencies["send"]>(
      async (context: {
        body: { forwardedProps: { runTarget?: unknown; shownPlace?: unknown } };
        session: {
          serverStartedTurn?: { placement: { runTarget: unknown } };
        };
      }) => {
        // The send route refuses a shown place its chat has left.
        expect(context.body.forwardedProps.shownPlace).toBeUndefined();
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
    readMemberRunners: async () => await Promise.resolve(Result.ok(runners)),
    signal: new AbortController().signal,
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
  const sentSenders: SafeId<"user">[] = [];
  let routeCalls = 0;
  const dependencies: ChatQueueDrainDependencies = {
    send: asTestRaw<ChatQueueDrainDependencies["send"]>(
      async (context: {
        body: { threadId: SafeId<"chatThread"> };
        user: { id: SafeId<"user"> };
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
        sentSenders.push(context.user.id);
        return new Response(null);
      },
    ),
    routeLocalRun: async ({ owner, target }) => {
      routeCalls += 1;
      return await routeLocalRun({ control, owner, target });
    },
    readMemberRunners: async (owner) =>
      await control.readMemberRunners({ owner }),
    signal: new AbortController().signal,
  };
  return {
    drainer: createChatQueueDrainer(dependencies),
    routeCalls: () => routeCalls,
    sent,
    sentSenders,
  };
};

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

    test("a message for the member's computer waits for none once they turned agents there off", async () => {
      const fixture = await seedThread(CODEX, "full_auto", "off");
      try {
        await enqueue(fixture, undefined);
        const { drainer, routed, sent } = drainerWith(NO_COMPUTER);

        await drainer.drain(fixture.threadId);

        // The send route refuses it, and the queue holds it with that reason.
        expect(routed).toEqual([]);
        expect(sent).toEqual([{ named: undefined, placed: CODEX }]);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a message held as computer-away leaves that hold for a refusal once agents are turned off", async () => {
      const fixture = await seedThread(CODEX, "full_auto", "on");
      try {
        await enqueue(fixture, undefined);
        const first = drainerWith(NO_COMPUTER);
        await first.drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        await db
          .delete(featureEnrolments)
          .where(eq(featureEnrolments.organizationId, fixture.organizationId));

        const routed: ChatLocalRunTarget[] = [];
        const sent: unknown[] = [];
        const drainer = createChatQueueDrainer({
          send: asTestRaw<ChatQueueDrainDependencies["send"]>(async () => {
            sent.push("refused");
            return await Promise.resolve(
              status(403, { code: "feature_disabled" }),
            );
          }),
          routeLocalRun: async ({ target }) => {
            routed.push(target);
            return await Promise.resolve(Result.ok(ROUTED));
          },
          readMemberRunners: readNoRunners,
          signal: new AbortController().signal,
        });

        await drainer.drain(fixture.threadId);

        expect(routed).toEqual([]);
        expect(sent).toEqual(["refused"]);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.sendRefused,
        );
      } finally {
        await fixture.cleanUp();
      }
    });

    test.each<{ runsOn: ChatRunTarget; lowered: ChatRunTarget }>([
      { runsOn: { ...CODEX, approvals: "full_auto" }, lowered: CODEX },
      {
        runsOn: chatCloudRunTarget("full_auto"),
        lowered: chatCloudRunTarget("ask"),
      },
    ])(
      "a message shown its thread's place runs at the level the thread was lowered to meanwhile ($runsOn.kind)",
      async ({ lowered, runsOn }) => {
        const fixture = await seedThread(runsOn);
        try {
          await enqueueShown(fixture, runsOn);
          await moveThread(fixture.threadId, lowered);
          const { drainer, sent } = drainerWith(ROUTED);

          await drainer.drain(fixture.threadId);

          expect(sent).toEqual([{ named: undefined, placed: lowered }]);
          expect(await storedTargetOf(fixture.threadId)).toEqual(lowered);
        } finally {
          await fixture.cleanUp();
        }
      },
    );

    test("a message shown its thread's place runs within the limit the organization lowered meanwhile", async () => {
      const picked: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
      const fixture = await seedThread(picked);
      try {
        await enqueueShown(fixture, picked);
        await db
          .update(organizationSettings)
          .set({ localRunMaxApprovalMode: "ask" })
          .where(
            eq(organizationSettings.organizationId, fixture.organizationId),
          );
        const { drainer, sent } = drainerWith(ROUTED);

        await drainer.drain(fixture.threadId);

        expect(sent).toEqual([{ named: undefined, placed: CODEX }]);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
        expect(await storedTargetOf(fixture.threadId)).toEqual(picked);
      } finally {
        await fixture.cleanUp();
      }
    });

    test.each<{
      name: string;
      named: ChatRunTarget;
      thread: ChatRunTarget;
      limit: ChatLocalRunApprovalCeiling;
      placed: ChatRunTarget;
    }>([
      {
        name: "the level its chat was lowered to",
        named: { ...CODEX, approvals: "full_auto" },
        thread: CODEX,
        limit: "full_auto",
        placed: CODEX,
      },
      {
        name: "the level its chat on stella was lowered to",
        named: chatCloudRunTarget("full_auto"),
        thread: chatCloudRunTarget("ask"),
        limit: "full_auto",
        placed: chatCloudRunTarget("ask"),
      },
      {
        name: "the level it names, in a chat raised since",
        named: CODEX,
        thread: { ...CODEX, approvals: "full_auto" },
        limit: "full_auto",
        placed: CODEX,
      },
      {
        name: "the limit the organization lowered",
        named: { ...CODEX, approvals: "full_auto" },
        thread: { ...CODEX, approvals: "full_auto" },
        limit: "ask",
        placed: CODEX,
      },
      {
        name: "Ask, with the model it names, in a chat that moved",
        named: { ...CODEX, model: "gpt-5", approvals: "full_auto" },
        thread: chatCloudRunTarget("full_auto"),
        limit: "full_auto",
        placed: { ...CODEX, model: "gpt-5" },
      },
    ])(
      "a message that names its target runs there at $name",
      async ({ limit, named, placed, thread }) => {
        const fixture = await seedThread(named);
        try {
          await enqueue(fixture, named);
          await moveThread(fixture.threadId, thread);
          await db
            .update(organizationSettings)
            .set({ localRunMaxApprovalMode: limit })
            .where(
              eq(organizationSettings.organizationId, fixture.organizationId),
            );
          const { drainer, sent } = drainerWith(ROUTED, [
            reporting(READY_CODEX),
          ]);

          await drainer.drain(fixture.threadId);

          // The send is given no target it would store on the thread.
          expect(sent).toEqual([{ named: undefined, placed }]);
          expect(await holdOf(fixture.threadId)).toBeUndefined();
          expect(await storedTargetOf(fixture.threadId)).toEqual(thread);
        } finally {
          await fixture.cleanUp();
        }
      },
    );

    test.each<{
      shown: ChatRunTarget;
      movedTo: ChatRunTarget;
      placed: ChatRunTarget;
    }>([
      {
        shown: { ...CODEX, approvals: "full_auto" },
        movedTo: chatCloudRunTarget("full_auto"),
        placed: CODEX,
      },
      {
        shown: chatCloudRunTarget("full_auto"),
        movedTo: { ...CODEX, approvals: "full_auto" },
        placed: chatCloudRunTarget("ask"),
      },
      {
        shown: CHAT_CLOUD_RUN_TARGET,
        movedTo: { ...CODEX, approvals: "plan" },
        placed: chatCloudRunTarget("plan"),
      },
    ])(
      "a message runs where it was shown ($shown.kind) at $placed.approvals once its thread moved, which keeps its own",
      async ({ movedTo, placed, shown }) => {
        const fixture = await seedThread(shown);
        try {
          await enqueueShown(fixture, shown);
          await moveThread(fixture.threadId, movedTo);
          const { drainer, routed, sent } = drainerWith(ROUTED, [
            reporting(READY_CODEX),
          ]);

          await drainer.drain(fixture.threadId);

          expect(routed).toEqual(placed.kind === "local" ? [placed] : []);
          expect(sent).toEqual([{ named: undefined, placed }]);
          expect(await storedTargetOf(fixture.threadId)).toEqual(movedTo);
        } finally {
          await fixture.cleanUp();
        }
      },
    );

    test.each<{
      name: string;
      movedTo: ChatRunTarget;
      reported: DesktopRunnerHarnessReport;
      agents: "on" | "off";
      refusalCode: string;
    }>([
      {
        name: "is signed out",
        movedTo: CHAT_CLOUD_RUN_TARGET,
        reported: { id: "codex", state: "needs_login", version: "0.50.0" },
        agents: "on",
        refusalCode: AI_FAILURE_CODES.local_runner_needs_login,
      },
      {
        name: "runs at no level the chat allows",
        movedTo: chatCloudRunTarget("plan"),
        reported: READY_CODEX,
        agents: "on",
        refusalCode: AI_FAILURE_CODES.local_runner_approvals_unavailable,
      },
      {
        name: "is turned off",
        movedTo: chatCloudRunTarget("plan"),
        reported: READY_CODEX,
        agents: "off",
        refusalCode: CHAT_LOCAL_RUN_REFUSAL.unavailable,
      },
    ])(
      "a message shown an agent that $name is held with that reason, not as computer-away",
      async ({ agents, movedTo, refusalCode, reported }) => {
        const fixture = await seedThread(CODEX, "full_auto", agents);
        try {
          await enqueueShown(fixture, CODEX);
          await moveThread(fixture.threadId, movedTo);
          const { drainer, sent } = drainerWith(ROUTED, [reporting(reported)]);

          await drainer.drain(fixture.threadId);

          expect(sent).toEqual([]);
          expect(
            await db
              .select({
                reason: chatQueueHolds.reason,
                refusalCode: chatQueueHolds.refusalCode,
              })
              .from(chatQueueHolds)
              .where(eq(chatQueueHolds.threadId, fixture.threadId)),
          ).toEqual([
            { reason: CHAT_QUEUE_HOLD_REASON.sendRefused, refusalCode },
          ]);
          expect(await storedTargetOf(fixture.threadId)).toEqual(movedTo);
        } finally {
          await fixture.cleanUp();
        }
      },
    );

    test("a message that names its target and shows its place still runs at its chat's level", async () => {
      const named: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
      const fixture = await seedThread(named);
      try {
        await enqueue(fixture, named, { shownPlace: chatRunPlaceOf(named) });
        await moveThread(fixture.threadId, CODEX);
        const { drainer, sent } = drainerWith(ROUTED, [reporting(READY_CODEX)]);

        await drainer.drain(fixture.threadId);

        // The send names neither, so nothing of them is stored on the thread.
        expect(sent).toEqual([{ named: undefined, placed: CODEX }]);
        expect(await storedTargetOf(fixture.threadId)).toEqual(CODEX);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a message for a linked folder runs at a level the folder's computer offers", async () => {
      const folderComputer = reporting({
        ...READY_CODEX,
        approvalModes: ["plan", "ask"],
      });
      const named: ChatRunTarget = {
        ...CODEX,
        approvals: "full_auto",
        folder: {
          desktopId: folderComputer.desktopId,
          linkId: Bun.randomUUIDv7(),
          name: "Lease",
        },
      };
      const fixture = await seedThread(named);
      try {
        await enqueue(fixture, named);
        await moveThread(fixture.threadId, { ...named, approvals: "auto" });
        const { drainer, sent } = drainerWith(ROUTED, [
          reporting({ ...READY_CODEX, approvalModes: ["auto"] }),
          folderComputer,
        ]);

        await drainer.drain(fixture.threadId);

        expect(sent).toEqual([
          { named: undefined, placed: { ...named, approvals: "ask" } },
        ]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a message the lowered limit refuses is placed again within it", async () => {
      const named: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
      const fixture = await seedThread(named);
      const placedTargets: ChatRunTarget[] = [];
      let redrain: Promise<void> | undefined;
      const drainer = createChatQueueDrainer({
        send: asTestRaw<ChatQueueDrainDependencies["send"]>(
          async (context: {
            session: {
              serverStartedTurn: { placement: { runTarget: ChatRunTarget } };
            };
          }) => {
            placedTargets.push(
              context.session.serverStartedTurn.placement.runTarget,
            );
            if (placedTargets.length > 1) {
              return new Response(null);
            }
            await db
              .update(organizationSettings)
              .set({ localRunMaxApprovalMode: "ask" })
              .where(
                eq(organizationSettings.organizationId, fixture.organizationId),
              );
            return status(403, {
              code: CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
              message: "above the limit",
            });
          },
        ),
        routeLocalRun: async () => await Promise.resolve(Result.ok(ROUTED)),
        readMemberRunners: async () =>
          await Promise.resolve(Result.ok([reporting(READY_CODEX)])),
        signal: new AbortController().signal,
      });
      const stopBell = answerChatQueueDoorbell((threadId) => {
        redrain = drainer.drain(threadId);
      });
      try {
        await enqueue(fixture, named);
        await drainer.drain(fixture.threadId);
        await redrain;
        expect(placedTargets).toEqual([named, CODEX]);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await redrain;
        stopBell();
        await fixture.cleanUp();
      }
    });

    test("a message that names an agent offering no level its chat allows is held with that reason", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, CODEX);
        await moveThread(fixture.threadId, chatCloudRunTarget("plan"));
        const { drainer, sent } = drainerWith(ROUTED, [reporting(READY_CODEX)]);

        await drainer.drain(fixture.threadId);

        expect(sent).toEqual([]);
        expect(
          await db
            .select({
              reason: chatQueueHolds.reason,
              refusalCode: chatQueueHolds.refusalCode,
            })
            .from(chatQueueHolds)
            .where(eq(chatQueueHolds.threadId, fixture.threadId)),
        ).toEqual([
          {
            reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
            refusalCode: AI_FAILURE_CODES.local_runner_approvals_unavailable,
          },
        ]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a message shown an agent no computer reports waits for one, off its thread's place", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueueShown(fixture, CODEX);
        await moveThread(fixture.threadId, CHAT_CLOUD_RUN_TARGET);
        const away = drainerWith(NO_COMPUTER);

        await away.drainer.drain(fixture.threadId);

        expect(away.sent).toEqual([]);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        const back = drainerWith(ROUTED, [reporting(READY_CODEX)]);
        await back.drainer.drain(fixture.threadId);
        expect(back.sent).toEqual([{ named: undefined, placed: CODEX }]);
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
          { named: undefined, placed: CHAT_CLOUD_RUN_TARGET },
        ]);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a consult queued without a target runs on stella while the thread's computer is away", async () => {
      const fixture = await seedThread({ ...CODEX, approvals: "full_auto" });
      try {
        await enqueue(fixture, undefined, {
          consult: {
            workers: [
              {
                kind: "local",
                harness: "claude-code",
                modelId: "claude-sonnet-4-6",
              },
              { kind: "local", harness: CODEX.harness, modelId: CODEX.model },
            ],
          },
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

    test("normal reconnect without background tasks drains and sends once; close releases nothing", async () => {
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

        // Runner connects then closes: sweep leaves hold untouched.
        currentNow = await dbTime(1000);
        const runner = await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        await releaseRunnerSession(db, runner);
        await drainer.sweepComputerAway();
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );
        expect(sent).toHaveLength(0);

        // Normal reconnect rings waiting threads of that sender and drain sends once.
        currentNow = await dbTime(2000);
        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        const waiting = await readComputerAwayThreadsOfSender({
          organizationId: fixture.organizationId,
          userId: fixture.userId,
        });
        expect(waiting).toEqual([fixture.threadId]);
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("computer silent for 75 s (past runnerFreshnessMs 60 s) stays held with zero writes", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: new Date(currentNow.getTime() - 75_000),
        });
        const readTuple = async () =>
          executedRows(
            await db.execute(
              sql`SELECT ctid::text AS ctid, created_at FROM chat_queue_holds WHERE thread_id = ${fixture.threadId}`,
            ),
          ).at(0);
        const before = await readTuple();
        await drainer.sweepComputerAway();
        const after = await readTuple();
        expect(after).toEqual(before);
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );
      } finally {
        await fixture.cleanUp();
      }
    });

    test("co-worker message behind a cancelled head runs when the co-worker's computer connects", async () => {
      const fixture = await seedThread(CHAT_CLOUD_RUN_TARGET);
      const coworkerId = mintAuthProviderId<"user">();
      try {
        await db.insert(user).values({
          id: coworkerId,
          name: "Coworker member",
          email: `${coworkerId}@example.test`,
          emailVerified: true,
        });
        const accepted = await recordAccountProfessionalUse({
          userId: coworkerId,
          source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
        });
        expect(accepted.isOk()).toBe(true);
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId: fixture.organizationId,
          userId: coworkerId,
          role: "member",
          createdAt: new Date(clock.now()),
        });
        await db.insert(chatThreadShares).values({
          id: createSafeId<"chatThreadShare">(),
          organizationId: fixture.organizationId,
          threadId: fixture.threadId,
          targetKind: "member",
          userId: coworkerId,
          role: "cowork",
          invitedByUserId: fixture.userId,
        });

        const firstId = await enqueue(fixture, CODEX);
        await enqueue(
          { threadId: fixture.threadId, userId: coworkerId },
          CODEX,
        );
        const currentNow = await dbTime();
        const { drainer, sent, sentSenders } = realDrainer(() => currentNow);
        // Owner's head holds the queue as computer-away (hold.user_id = owner).
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Owner cancels first message; coworker's message becomes head (position 1).
        await withAggregateTransaction(db, async (tx) => {
          await removeQueuedChatMessageOnTx({
            id: firstId,
            revision: 0,
            threadId: fixture.threadId,
            tx,
          });
        });

        // Coworker's computer connects: readComputerAwayThreadsOfSender finds
        // the thread by head sender (coworkerId), not hold.user_id.
        await connectRunner({
          organizationId: fixture.organizationId,
          userId: coworkerId,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        const waiting = await readComputerAwayThreadsOfSender({
          organizationId: fixture.organizationId,
          userId: coworkerId,
        });
        expect(waiting).toEqual([fixture.threadId]);
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
        expect(sentSenders).toEqual([coworkerId]);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
        await db.delete(user).where(eq(user.id, coworkerId));
      }
    });

    test("owner head cancelled between readDueChatQueueHead and thread lock sends nothing as owner and rings for co-worker", async () => {
      const fixture = await seedThread(CHAT_CLOUD_RUN_TARGET);
      const coworkerId = mintAuthProviderId<"user">();
      const rung: SafeId<"chatThread">[] = [];
      const stopBell = answerChatQueueDoorbell((threadId) => {
        rung.push(threadId);
      });
      let drainPromise: Promise<void> | undefined;
      try {
        await db.insert(user).values({
          id: coworkerId,
          name: "Coworker member",
          email: `${coworkerId}@example.test`,
          emailVerified: true,
        });
        const accepted = await recordAccountProfessionalUse({
          userId: coworkerId,
          source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
        });
        expect(accepted.isOk()).toBe(true);
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId: fixture.organizationId,
          userId: coworkerId,
          role: "member",
          createdAt: new Date(clock.now()),
        });
        await db.insert(chatThreadShares).values({
          id: createSafeId<"chatThreadShare">(),
          organizationId: fixture.organizationId,
          threadId: fixture.threadId,
          targetKind: "member",
          userId: coworkerId,
          role: "cowork",
          invitedByUserId: fixture.userId,
        });

        const firstId = await enqueue(fixture, CHAT_CLOUD_RUN_TARGET);
        const coworkerMessageId = await enqueue(
          { threadId: fixture.threadId, userId: coworkerId },
          CHAT_CLOUD_RUN_TARGET,
        );
        const currentNow = await dbTime();
        const { drainer, sent, sentSenders } = realDrainer(() => currentNow);

        // Hold the thread lock while drain reads the owner's head and resolves
        // the owner, then cancel the owner's head before releasing the lock.
        await withAggregateTransaction(db, async (tx) => {
          expect(
            await lockChatThreadForTurnOnTx({
              threadId: fixture.threadId,
              tx,
            }),
          ).toBe(true);
          drainPromise = drainer.drain(fixture.threadId);
          // Wait until the drain is blocked on the thread lock (after
          // readDueChatQueueHead and resolveServerStartedMember succeeded).
          await waitForExternalState({
            description: "the drain waits on the thread lock",
            read: async () =>
              (await countHeldLockWaiters(
                async (text) => await tx.execute(sql.raw(text)),
                { locktypes: ["transactionid", "tuple"] },
              )) > 0,
          });
          await removeQueuedChatMessageOnTx({
            id: firstId,
            revision: 0,
            threadId: fixture.threadId,
            tx,
          });
        });
        await drainPromise;
        expect(sent).toHaveLength(0);
        expect(sentSenders).toHaveLength(0);
        expect(rung).toContain(fixture.threadId);

        // Re-draining after the ring sends the co-worker's message as the co-worker.
        await drainer.drain(fixture.threadId);
        expect(sent).toEqual([coworkerMessageId]);
        expect(sentSenders).toEqual([coworkerId]);
      } finally {
        await drainPromise;
        stopBell();
        await fixture.cleanUp();
        await db.delete(user).where(eq(user.id, coworkerId));
      }
    });

    test("pausing a computer-away queue replaces the hold so reconnect sends nothing until resumed", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        const resolved = await resolveServerStartedMember({
          organizationId: fixture.organizationId,
          userId: fixture.userId,
          work: {
            type: "queued-send",
            threadId: fixture.threadId,
            queuedMessageId: createSafeId<"chatMessage">(),
          },
          signal: new AbortController().signal,
        });
        expect(resolved.isOk()).toBe(true);
        if (resolved.isErr()) {
          return;
        }
        expect(resolved.value.type).toBe("member");
        if (resolved.value.type !== "member") {
          return;
        }
        const paused = await resolved.value.caller.safeDb(async (tx) => {
          expect(
            await lockChatThreadForTurnOnTx({
              threadId: fixture.threadId,
              tx,
            }),
          ).toBe(true);
          await holdChatQueueOnTx({
            hold: { reason: CHAT_QUEUE_HOLD_REASON.member },
            threadId: fixture.threadId,
            tx,
          });
        });
        expect(paused.isOk()).toBe(true);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.member,
        );

        await connectRunner({
          ...fixture,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        await drainer.drain(fixture.threadId);
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.member,
        );

        await withAggregateTransaction(db, async (tx) => {
          await releaseChatQueueOnTx({ threadId: fixture.threadId, tx });
        });
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a send that keeps answering not-due is tried once per sweep, never in a loop", async () => {
      const fixture = await seedThread(CHAT_CLOUD_RUN_TARGET);
      const rung: SafeId<"chatThread">[] = [];
      let sendCalls = 0;
      let redrain: Promise<void> | undefined;
      const drainer = createChatQueueDrainer({
        send: asTestRaw<ChatQueueDrainDependencies["send"]>(async () => {
          sendCalls += 1;
          return await Promise.resolve(
            status(409, {
              code: CHAT_QUEUE_ERROR_CODE.notDue,
              message: "not due",
            }),
          );
        }),
        routeLocalRun: async () => await Promise.resolve(Result.ok(ROUTED)),
        readMemberRunners: readNoRunners,
        signal: new AbortController().signal,
      });
      const stopBell = answerChatQueueDoorbell((threadId) => {
        rung.push(threadId);
        // If a bug rang on not-due, this would immediately re-enter drain.
        redrain = drainer.drain(threadId);
      });
      try {
        await enqueue(fixture, undefined);
        await drainer.sweep();
        await redrain;
        expect(sendCalls).toBe(1);
        expect(rung).toEqual([]);
      } finally {
        await redrain;
        stopBell();
        await fixture.cleanUp();
      }
    });

    test("a moved chat rings exactly once and then sends in its new place", async () => {
      const fixture = await seedThread(CHAT_CLOUD_RUN_TARGET);
      const rung: SafeId<"chatThread">[] = [];
      const placedTargets: ChatRunTarget[] = [];
      let redrain: Promise<void> | undefined;
      const drainer = createChatQueueDrainer({
        send: asTestRaw<ChatQueueDrainDependencies["send"]>(
          async (context: {
            body: { threadId: SafeId<"chatThread"> };
            session: {
              serverStartedTurn?: {
                type: "queue";
                queuedMessageId: SafeId<"chatMessage">;
                revision: number;
                placement: { runTarget: ChatRunTarget };
                onPlaceChanged?: (() => void) | undefined;
              };
            };
          }) => {
            const queued = context.session.serverStartedTurn;
            if (queued?.type !== "queue") {
              return new Response(null);
            }
            placedTargets.push(queued.placement.runTarget);
            if (placedTargets.length === 1) {
              // Simulate the thread moving to CODEX before acceptance.
              await db
                .update(chatThreads)
                .set(storedChatRunTarget(CODEX))
                .where(eq(chatThreads.id, fixture.threadId));
              queued.onPlaceChanged?.();
              return status(409, {
                code: CHAT_QUEUE_ERROR_CODE.notDue,
                message: "moved",
              });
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
            expect(taken).toBe("taken");
            return new Response(null);
          },
        ),
        routeLocalRun: async () => await Promise.resolve(Result.ok(ROUTED)),
        readMemberRunners: readNoRunners,
        signal: new AbortController().signal,
      });
      const stopBell = answerChatQueueDoorbell((threadId) => {
        rung.push(threadId);
        redrain = drainer.drain(threadId);
      });
      try {
        await enqueue(fixture, undefined);
        await drainer.drain(fixture.threadId);
        await redrain;
        expect(rung).toEqual([fixture.threadId]);
        expect(placedTargets).toEqual([CHAT_CLOUD_RUN_TARGET, CODEX]);
      } finally {
        await redrain;
        stopBell();
        await fixture.cleanUp();
      }
    });

    test("named local runTarget with runMode agent stays local and waits, while runMode agent with no runTarget runs on stella", async () => {
      const fixture = await seedThread(CODEX);
      try {
        const namedLocalId = await enqueue(fixture, CODEX, {
          runMode: CHAT_RUN_MODE.agent,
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
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        // Cancel the named-local message and queue one with no runTarget and runMode agent.
        await withAggregateTransaction(db, async (tx) => {
          await removeQueuedChatMessageOnTx({
            id: namedLocalId,
            revision: 0,
            threadId: fixture.threadId,
            tx,
          });
        });
        await enqueue(fixture, undefined, { runMode: CHAT_RUN_MODE.agent });
        await withAggregateTransaction(
          db,
          async (tx) =>
            await holdChatQueueOnTx({
              hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
              threadId: fixture.threadId,
              tx,
            }),
        );
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("unreadable stored thread run target falls back to stella and sends without a computer", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        await withAggregateTransaction(
          db,
          async (tx) =>
            await holdChatQueueOnTx({
              hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
              threadId: fixture.threadId,
              tx,
            }),
        );
        await db.execute(
          sql`UPDATE chat_threads SET chat_local_run_target = '{"kind":"local","harness":"unknown-harness"}'::jsonb WHERE id = ${fixture.threadId}`,
        );
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("a still-waiting thread gets zero writes to its hold row over three sweeps", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        const readTuple = async () =>
          executedRows(
            await db.execute(
              sql`SELECT ctid::text AS ctid, created_at FROM chat_queue_holds WHERE thread_id = ${fixture.threadId}`,
            ),
          ).at(0);
        const before = await readTuple();
        await drainer.sweepComputerAway();
        await drainer.sweepComputerAway();
        await drainer.sweepComputerAway();
        const after = await readTuple();
        expect(after).toEqual(before);
        expect(sent).toHaveLength(0);
      } finally {
        await fixture.cleanUp();
      }
    });

    test("26 waiting threads with a sendable one last: sweep advances its cursor and sends the 26th", async () => {
      const fixtures = await Promise.all(
        Array.from({ length: 26 }, async () => await seedThread(CODEX)),
      );
      try {
        const ordered = fixtures.toSorted((a, b) => {
          if (a.threadId < b.threadId) {
            return -1;
          }
          return a.threadId > b.threadId ? 1 : 0;
        });
        for (const fixture of ordered) {
          await enqueue(fixture, undefined);
          await withAggregateTransaction(
            db,
            async (tx) =>
              await holdChatQueueOnTx({
                hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
                threadId: fixture.threadId,
                tx,
              }),
          );
        }
        const last = ordered.at(-1);
        expect(last).toBeDefined();
        if (last === undefined) {
          return;
        }
        const currentNow = await dbTime();
        await connectRunner({
          ...last,
          harnesses: [READY_CODEX],
          now: currentNow,
        });
        const { drainer, sent } = realDrainer(() => currentNow);

        // First sweep visits the first 25 (still offline); second reaches #26.
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(0);
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(1);
        expect(await holdOf(last.threadId)).toBeUndefined();
      } finally {
        for (const fixture of fixtures) {
          await fixture.cleanUp();
        }
      }
    });

    test("definite negative reports (needs_login) release and send instead of holding as computer-away", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const currentNow = await dbTime();
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        await connectRunner({
          ...fixture,
          harnesses: [{ id: "codex", state: "needs_login", version: "0.50.0" }],
          now: currentNow,
        });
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
        const { drainer, sent } = realDrainer(() => currentNow);
        await drainer.drain(fixture.threadId);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        const runner = await connectRunner({
          ...fixture,
          harnesses: [READY_CLAUDE],
          now: currentNow,
        });
        await drainer.drain(fixture.threadId);
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.computerAway,
        );

        expect(
          await recordHarnessStatus(db, { ...runner, report: READY_CODEX }),
        ).toBe(true);
        await drainer.drain(fixture.threadId);
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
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
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(0);

        await connectRunner({
          ...fixture,
          desktopId: folderDesktopId,
          harnesses: [READY_CODEX],
          linkedFolders: [
            { id: folderLinkId, name: "matter-folder", state: "offline" },
          ],
          now: currentNow,
        });
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("two API tasks trying the same waiting thread at once send exactly once", async () => {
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
          firstDrainer.drain(fixture.threadId),
          secondDrainer.drain(fixture.threadId),
        ]);

        expect(firstSent.length + secondSent.length).toBe(1);
        expect(await holdOf(fixture.threadId)).toBeUndefined();
      } finally {
        await fixture.cleanUp();
      }
    });

    test("turn-failed holds are never released by drain, sweep, or member pause", async () => {
      const fixture = await seedThread(CODEX);
      try {
        await enqueue(fixture, undefined);
        const userMessageId = createSafeId<"chatMessage">();
        const assistantMessageId = createSafeId<"chatMessage">();
        await db.insert(chatMessages).values([
          {
            content: toPersistedChatMessageContentV3({
              data: [{ content: "user", type: "text" }],
            }),
            id: userMessageId,
            role: "user",
            threadId: fixture.threadId,
            userId: fixture.userId,
            workspaceId: null,
          },
          {
            content: toPersistedChatMessageContentV3({
              data: [{ content: "assistant", type: "text" }],
            }),
            id: assistantMessageId,
            role: "assistant",
            threadId: fixture.threadId,
            userId: fixture.userId,
            workspaceId: null,
          },
        ]);
        const turnId = createSafeId<"chatTurn">();
        await db.insert(chatTurns).values({
          id: turnId,
          organizationId: fixture.organizationId,
          userId: fixture.userId,
          userMessageId,
          assistantMessageId,
          threadId: fixture.threadId,
          status: "failed",
          leaseExpiresAt: null,
          executionId: null,
          failureCode: "internal",
          failureRetryable: true,
          settledAt: sql`now()`,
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
        // Member pause does not replace a non-computer-away hold.
        await withAggregateTransaction(
          db,
          async (tx) =>
            await holdChatQueueOnTx({
              hold: { reason: CHAT_QUEUE_HOLD_REASON.member },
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
        await drainer.drain(fixture.threadId);
        await drainer.sweepComputerAway();
        expect(sent).toHaveLength(0);
        expect(await holdOf(fixture.threadId)).toBe(
          CHAT_QUEUE_HOLD_REASON.turnFailed,
        );
      } finally {
        await fixture.cleanUp();
      }
    });

    test("computer-away drain sends exactly when routing does not wait across generated runner states", async () => {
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
        "computer-away drain sends exactly when routing does not wait across generated runner states",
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
                      now.getTime() -
                        DESKTOP_RUNNER_TIMING.runnerFreshnessMs -
                        10_000,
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
              const { drainer, sent } = realDrainer(() => now);
              await drainer.drain(fixture.threadId);
              expect(sent.length === 1).toBe(!routeWaitsForComputer(route));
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
