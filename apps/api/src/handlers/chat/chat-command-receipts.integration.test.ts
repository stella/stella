import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db";
import {
  chatCommandReceipts,
  chatMessages,
  chatThreads,
  chatTurns,
  entities,
  fields,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { answerRefusedChatCommand } from "@/api/handlers/chat/chat-command-receipts";
import type { IncomingActiveFile } from "@/api/handlers/chat/chat-schema";
import type { ResponseHeaders } from "@/api/http/context";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { sweepChatCommandReceipts } from "@/api/lib/scheduler/tasks/chat-command-receipt-retention";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { withOutboundTestFetchInterceptor } from "@/api/tests/helpers/outbound-test-fetch";
import {
  connectSharepointMember,
  currentDocumentFile,
  importSharepointDocument,
} from "@/api/tests/helpers/sharepoint-documents";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A client resends a send whose response it lost, under the command id it
// minted for it. The retry must be answered with the turn the first attempt
// started, never start another one, whichever arrives first.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  // Classifies database failures as a request's handle does: the losing
  // first send of a new thread recovers from the thread's key conflict.
  safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const newThreadId = (): SafeId<"chatThread"> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return threadId;
};

/** A member's send as their client sends it, under a command id. */
const commandSend = ({
  activeFile,
  commandId,
  harness,
  messageId,
  threadId,
}: {
  activeFile?: IncomingActiveFile | undefined;
  commandId: string;
  harness: ChatHarness;
  messageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
}) => {
  const ctx = harness.sendContext({
    activeFile,
    message: {
      id: messageId,
      parts: [{ content: "What does the lease say?", type: "text" }],
      role: "user",
    },
    runId: webChatRunId(),
    threadId,
  });
  Object.assign(ctx.headers, { [CHAT_COMMAND_ID_HEADER]: commandId });
  return ctx;
};

const turnsOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(eq(chatTurns.threadId, threadId));

const messagesOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({ id: chatMessages.id, role: chatMessages.role })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId));

const receiptOf = async (commandId: string) =>
  await testDb
    .select({
      commandType: chatCommandReceipts.commandType,
      threadId: chatCommandReceipts.threadId,
      turnId: chatCommandReceipts.turnId,
    })
    .from(chatCommandReceipts)
    .where(eq(chatCommandReceipts.commandId, commandId));

const replayed = {
  rejection: {
    code: 409,
    response: {
      code: CHAT_COMMAND_ERROR_CODE.replayed,
      message: "The command was accepted earlier; join its turn",
    },
  },
  status: "rejected",
} as const;

type CommandContext = ReturnType<typeof commandSend>;

/** The command the answer says no attempt of was accepted. */
const notAcceptedOf = ({ set }: CommandContext) =>
  set.headers[CHAT_RESPONSE_HEADER.commandNotAccepted];

/** Refusals from checks that run before the send reads its receipt. */
const EARLY_REFUSALS = [
  {
    check: "the route's own checks",
    refuse: (ctx: CommandContext) => {
      Object.assign(ctx, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
        }),
      });
    },
    status: 503,
  },
  {
    check: "the send's check of its matters",
    refuse: (ctx: CommandContext) => {
      ctx.body.forwardedProps.contextMatterIds = [ids.wsB1];
    },
    status: 403,
  },
] as const;

describe("a send refused before its receipt is read", () => {
  test.each(EARLY_REFUSALS)(
    "by $check, names its command when no attempt was accepted",
    async ({ refuse, status }) => {
      const harness = createApprovalHarness({
        model: installScriptedProvider({ testState }),
        ids,
        safeDb,
        scopedDb,
        testDb,
      });
      const threadId = newThreadId();
      const commandId = Bun.randomUUIDv7();
      try {
        const ctx = commandSend({
          commandId,
          harness,
          messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          threadId,
        });
        refuse(ctx);
        expect(await harness.send(ctx)).toMatchObject({
          rejection: { code: status },
          status: "rejected",
        });
        expect(notAcceptedOf(ctx)).toBe(commandId);
        expect(ctx.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBeUndefined();
        expect(await receiptOf(commandId)).toEqual([]);
      } finally {
        await harness.close();
      }
    },
  );

  test.each(EARLY_REFUSALS)(
    "by $check, is answered with the turn an earlier attempt started",
    async ({ refuse }) => {
      const harness = createApprovalHarness({
        model: installScriptedProvider({ testState }),
        ids,
        safeDb,
        scopedDb,
        testDb,
      });
      const threadId = newThreadId();
      const commandId = Bun.randomUUIDv7();
      const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      try {
        harness.script(threadId, [
          { finishReason: "stop", text: "It runs for a year.", type: "text" },
        ]);
        const first = commandSend({ commandId, harness, messageId, threadId });
        expect(await harness.send(first)).toEqual({ status: "streamed" });
        expect(notAcceptedOf(first)).toBeUndefined();
        const turnId =
          (await turnsOf(threadId)).at(0)?.id ??
          panic("The send stored no turn");

        const retry = commandSend({ commandId, harness, messageId, threadId });
        refuse(retry);
        expect(await harness.send(retry)).toEqual(replayed);
        expect(retry.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turnId);
        expect(notAcceptedOf(retry)).toBeUndefined();
        expect(await turnsOf(threadId)).toHaveLength(1);
      } finally {
        await harness.close();
      }
    },
  );
});

describe("a send retried under its command id", () => {
  test("is answered with the first attempt's turn and starts no other", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "It runs for a year.", type: "text" },
      ]);
      const first = commandSend({ commandId, harness, messageId, threadId });
      expect(await harness.send(first)).toEqual({ status: "streamed" });
      const turnId =
        (await turnsOf(threadId)).at(0)?.id ?? panic("The send stored no turn");
      expect(await receiptOf(commandId)).toEqual([
        { commandType: "send", threadId, turnId },
      ]);

      const retry = commandSend({ commandId, harness, messageId, threadId });
      expect(await harness.send(retry)).toEqual(replayed);
      expect(retry.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turnId);
      expect(await turnsOf(threadId)).toHaveLength(1);
      expect(await messagesOf(threadId)).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  test("racing its first attempt on a new thread, exactly one runs and the other is answered with its turn", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "It runs for a year.", type: "text" },
      ]);
      const attempts = [
        commandSend({ commandId, harness, messageId, threadId }),
        commandSend({ commandId, harness, messageId, threadId }),
      ];
      const outcomes = await Promise.all(
        attempts.map(async (ctx) => await harness.send(ctx)),
      );
      expect(outcomes).toContainEqual({ status: "streamed" });
      expect(outcomes).toContainEqual(replayed);
      const turns = await turnsOf(threadId);
      expect(turns).toHaveLength(1);
      for (const ctx of attempts) {
        expect(ctx.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turns[0]?.id);
      }
      expect(await messagesOf(threadId)).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  test("racing its first attempt, which takes the turn between its read and its claim, is answered with that turn", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    try {
      // The thread exists: a retry follows its first attempt by a while.
      harness.script(threadId, [
        { finishReason: "stop", text: "Hello.", type: "text" },
      ]);
      const opening = commandSend({
        commandId: Bun.randomUUIDv7(),
        harness,
        messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        threadId,
      });
      expect(await harness.send(opening)).toEqual({ status: "streamed" });

      let raceRan = false;
      harness.raceNextAcceptance(async () => {
        harness.script(threadId, [
          { finishReason: "stop", text: "It runs for a year.", type: "text" },
        ]);
        expect(
          await harness.send(
            commandSend({ commandId, harness, messageId, threadId }),
          ),
        ).toEqual({ status: "streamed" });
        raceRan = true;
      });
      const retry = commandSend({ commandId, harness, messageId, threadId });
      const outcome = await harness.send(retry);

      // The fixture must reach the race: the first attempt won in between.
      expect(raceRan).toBe(true);
      expect(outcome).toEqual(replayed);
      const receipt = (await receiptOf(commandId)).at(0);
      expect(retry.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(
        receipt?.turnId ?? "",
      );
      expect(await turnsOf(threadId)).toHaveLength(2);
      expect(await messagesOf(threadId)).toHaveLength(4);
    } finally {
      await harness.close();
    }
  });

  test("after an edit removed its first attempt's turn, starts nothing and names no turn", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "It runs for a year.", type: "text" },
      ]);
      expect(
        await harness.send(
          commandSend({ commandId, harness, messageId, threadId }),
        ),
      ).toEqual({ status: "streamed" });
      // An edit from an earlier message deletes the messages after it, and
      // their turns go with them.
      await testDb
        .delete(chatMessages)
        .where(eq(chatMessages.threadId, threadId));
      expect(await turnsOf(threadId)).toEqual([]);
      expect(await receiptOf(commandId)).toEqual([
        { commandType: "send", threadId, turnId: null },
      ]);

      const retry = commandSend({ commandId, harness, messageId, threadId });
      expect(await harness.send(retry)).toEqual(replayed);
      expect(retry.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBeUndefined();
      expect(await turnsOf(threadId)).toEqual([]);
      expect(await messagesOf(threadId)).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("under an id another thread's receipt holds is refused and changes nothing", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    const otherThreadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "It runs for a year.", type: "text" },
      ]);
      expect(
        await harness.send(
          commandSend({
            commandId,
            harness,
            messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });

      const reused = commandSend({
        commandId,
        harness,
        messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        threadId: otherThreadId,
      });
      const outcome = await harness.send(reused);
      expect(outcome).toMatchObject({
        rejection: {
          code: 409,
          response: { code: CHAT_COMMAND_ERROR_CODE.conflict },
        },
        status: "rejected",
      });
      expect(reused.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBeUndefined();
      expect(notAcceptedOf(reused)).toBe(commandId);
      expect(await messagesOf(otherThreadId)).toEqual([]);
      expect(await turnsOf(otherThreadId)).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("a send without a command id leaves no receipt", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "It runs for a year.", type: "text" },
      ]);
      const ctx = commandSend({
        commandId: Bun.randomUUIDv7(),
        harness,
        messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        threadId,
      });
      Reflect.deleteProperty(ctx.headers, CHAT_COMMAND_ID_HEADER);
      expect(await harness.send(ctx)).toEqual({ status: "streamed" });
      expect(
        await testDb
          .select({ id: chatCommandReceipts.commandId })
          .from(chatCommandReceipts)
          .where(eq(chatCommandReceipts.threadId, threadId)),
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("reads nothing from SharePoint for the synced document it names", async () => {
    testState.setConfig("FEATURE_SHAREPOINT", true);
    testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
    const s3 = startFakeS3();
    const fixture = { testDb, ids };
    await testDb
      .update(organizationSettings)
      .set({ sharepointConnectionEnabled: true })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    await connectSharepointMember(fixture, ids.userA1);
    const graph = createFakeGraph();
    graph.put("b!leases", "01LEASE", {
      eTag: '"{01LEASE},1"',
      cTag: '"c:{01LEASE},1"',
    });
    const imported = (
      await importSharepointDocument(fixture, {
        graph,
        driveId: "b!leases",
        itemId: "01LEASE",
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
      })
    ).unwrap();
    if (imported.status !== "created") {
      s3.stop();
      panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
    }
    const { entityId } = imported;
    const { versionId, propertyId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    const fileFieldId =
      (
        await testDb
          .select({ id: fields.id })
          .from(fields)
          .where(
            and(
              eq(fields.entityVersionId, versionId),
              eq(fields.propertyId, propertyId),
            ),
          )
      ).at(0)?.id ?? panic("The document holds no file field");
    const activeFile = {
      entityId,
      fileFieldId,
      fileName: "lease.txt",
      supportsDocxEdits: true,
    };
    const toGraph = async <T>(operation: () => Promise<T>) =>
      await withOutboundTestFetchInterceptor(
        async (input, init, delegate) =>
          new URL(input instanceof Request ? input.url : String(input))
            .hostname === "graph.microsoft.com"
            ? await graph.fetch(input, init)
            : await delegate(input, init),
        operation,
      );
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
      workspaceId: ids.wsA1,
    });
    const threadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    graph.requests.length = 0;
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "It runs for a year.", type: "text" },
      ]);
      // The first attempt names no document, so only the retry could reach
      // SharePoint.
      const first = commandSend({ commandId, harness, messageId, threadId });
      expect(await harness.send(first)).toEqual({ status: "streamed" });

      const retry = commandSend({
        activeFile,
        commandId,
        harness,
        messageId,
        threadId,
      });
      expect(await toGraph(async () => await harness.send(retry))).toEqual(
        replayed,
      );
      expect(graph.requests).toEqual([]);
    } finally {
      await harness.close();
      await testDb
        .delete(sharepointFileLinks)
        .where(eq(sharepointFileLinks.entityId, entityId));
      await testDb.delete(entities).where(eq(entities.id, entityId));
      await testDb
        .delete(sharepointConnections)
        .where(eq(sharepointConnections.organizationId, ids.orgA));
      await testDb
        .update(organizationSettings)
        .set({ sharepointConnectionEnabled: false })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      s3.stop();
    }
  });
});

describe("an answer retried under its command id", () => {
  test("is answered with the turn it continued and runs the approved tool once", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    const commandId = Bun.randomUUIDv7();
    const runId = webChatRunId();
    try {
      harness.script(threadId, [
        {
          arguments: approvalToolArguments("NDA"),
          toolCallId: "call-NDA",
          toolName: APPROVAL_TOOL_NAME,
          type: "tool-call",
        },
      ]);
      expect(
        await harness.send(
          harness.sendContext({
            message: {
              id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
              parts: [{ content: "Delete the NDA", type: "text" }],
              role: "user",
            },
            runId,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      const awaitingTurnId =
        (await turnsOf(threadId)).at(0)?.id ?? panic("The send stored no turn");
      const pending = await harness.lastAssistant(threadId);
      const call = pendingApprovalCallOf(pending.parts);
      /** The member's approval as their client sends it, under one id. */
      const approval = () => {
        const ctx = harness.approveContext({
          call,
          interruptedRunId: runId,
          messageId: pending.id,
          parts: pending.parts,
          threadId,
        });
        Object.assign(ctx.headers, { [CHAT_COMMAND_ID_HEADER]: commandId });
        return ctx;
      };

      harness.script(threadId, [
        { finishReason: "stop", text: "The NDA is deleted.", type: "text" },
      ]);
      expect(await harness.send(approval())).toEqual({ status: "streamed" });
      expect(harness.executions).toEqual(["NDA"]);
      expect(await receiptOf(commandId)).toEqual([
        { commandType: "answer", threadId, turnId: awaitingTurnId },
      ]);
      const turnsAnswered = await turnsOf(threadId);

      const retry = approval();
      expect(await harness.send(retry)).toEqual(replayed);
      expect(retry.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(
        awaitingTurnId,
      );
      // The tool ran once and the thread holds no other turn.
      expect(harness.executions).toEqual(["NDA"]);
      expect(await turnsOf(threadId)).toEqual(turnsAnswered);
    } finally {
      await harness.close();
    }
  });
});

describe("the receipt sweep", () => {
  test("deletes receipts older than a day and keeps newer ones", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const expiredId = Bun.randomUUIDv7();
    const keptId = Bun.randomUUIDv7();
    try {
      for (const commandId of [expiredId, keptId]) {
        const threadId = newThreadId();
        harness.script(threadId, [
          { finishReason: "stop", text: "It runs for a year.", type: "text" },
        ]);
        expect(
          await harness.send(
            commandSend({
              commandId,
              harness,
              messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
              threadId,
            }),
          ),
        ).toEqual({ status: "streamed" });
      }
      // The sweep runs a day and an hour after the expired receipt was
      // accepted, and an hour after the kept one.
      const acceptedAt = (commandId: string, at: string) =>
        testDb
          .update(chatCommandReceipts)
          .set({ acceptedAt: sql`${at}::timestamptz` })
          .where(eq(chatCommandReceipts.commandId, commandId));
      await acceptedAt(expiredId, "2026-01-01T00:00:00Z");
      await acceptedAt(keptId, "2026-01-02T00:00:00Z");

      await sweepChatCommandReceipts(
        asTestRaw<SchedulerTaskContext>({
          db: testDb,
          dueAt: DueSlot.of({ nextRunAt: new Date("2026-01-02T01:00:00Z") }),
          logger: { info: () => undefined },
          signal: new AbortController().signal,
        }),
      );

      expect(await receiptOf(expiredId)).toEqual([]);
      expect(await receiptOf(keptId)).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });
});

describe("the refusal of a command", () => {
  const command = { commandId: Bun.randomUUIDv7(), type: "send" } as const;
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const unreadable: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(
      new DatabaseError({ message: "The database is away" }),
    );

  test("says nothing of a receipt it cannot read", async () => {
    const headers: ResponseHeaders = {};
    expect(
      await answerRefusedChatCommand({
        command,
        headers,
        safeDb: unreadable,
        threadId,
      }),
    ).toBeUndefined();
    expect(headers).toEqual({});
  });

  test("leaves an attempt accepted before it failed to its turn header", async () => {
    const headers: ResponseHeaders = {
      [CHAT_RESPONSE_HEADER.turnId]: Bun.randomUUIDv7(),
    };
    const accepted = { ...headers };
    expect(
      await answerRefusedChatCommand({ command, headers, safeDb, threadId }),
    ).toBeUndefined();
    expect(headers).toEqual(accepted);
  });
});
