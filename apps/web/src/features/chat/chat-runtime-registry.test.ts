import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  CHAT_EDIT_APPLY_MODE,
  DOCX_EDIT_REPRESENTATION,
} from "@stll/api-contract";
import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import { DOCX_SUGGESTION_SURFACE } from "@stll/api-contract/chat-docx-suggestions";
import { CHAT_LOCAL_RUN_QUESTION_TOOL } from "@stll/api-contract/chat-local-run-question";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  approvalModeWithin,
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  CHAT_LOCAL_RUN_REFUSAL,
  chatCloudRunTarget,
  chatCloudRunTargetSchema,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  isApprovalModeWithin,
} from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_ACCESS_TYPE } from "@stll/api-contract/chat-thread-shares";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import { installMemberWaitStream } from "@/__fixtures__/member-wait-stream";
import { openMemberWaitKeys } from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import {
  browserTurnLevel,
  recordBrowserTurnLevel,
} from "@/features/chat/browser-control/browser-approval-state";
import {
  setChatConsult,
  takeChatConsult,
} from "@/features/chat/chat-consult-store";
import { chatMessageRowKey } from "@/features/chat/chat-message-row-keys";
import { chatKeys } from "@/features/chat/chat-query-contract";
import type {
  CHAT_KEY_SCOPE,
  ChatSurfaceContext,
} from "@/features/chat/chat-query-contract";
import {
  createChatRuntime,
  queuedChatSendOf,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import type { ChatRuntime } from "@/features/chat/chat-runtime";
import {
  __resetChatRequestStateForTests,
  acquireChatRuntime,
  currentChatRuntime,
  endChatThreadOnDevice,
  evictChatThreadServerQueries,
  showLocalChatMessages,
  showOlderChatMessages,
  showReadChatMessages,
  showSavedChatMessages,
  showStoredChatThread,
} from "@/features/chat/chat-runtime-registry";
import { CHAT_SURFACE_PRESENCE } from "@/features/chat/chat-surface-presence";
import type { ChatSurfacePresence } from "@/features/chat/chat-surface-presence";
import {
  commandRefusal,
  UNREAD_APPROVAL_CEILING,
} from "@/features/chat/chat-test-fixtures";
import { replayFromTruncation } from "@/features/chat/hooks/edit-user-message";
import {
  activeOrganizationId,
  answeredThread,
  assistantMessageId,
  buildThreadData,
  context,
  LOCAL_RUN_REQUEST_ID,
  MEMBER_WAITS,
  type MemberWait,
  RUN_ID,
  storedPausedMessages,
  streamMemberWait,
  threadId,
  threadRef,
  TOOL_CALL_ID,
  USER_INPUT_WAITS,
} from "@/features/chat/member-wait-test-fixtures";
import {
  applyChatModelChange,
  chatThreadCacheKey,
  chatThreadOptions,
  localRunnersOptions,
  nextChatThreadTick,
} from "@/features/chat/queries";
import type { ChatThreadFetched } from "@/features/chat/queries";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

const previousFetch = globalThis.fetch;
beforeEach(() => {
  __resetChatRequestStateForTests();
});
afterEach(() => {
  globalThis.fetch = previousFetch;
});

const pauseOn = async (wait: MemberWait) => {
  const page = await streamMemberWait(
    wait,
    new QueryClient(),
    installMemberWaitStream(),
  );
  const { runtime } = page;
  const { localRunQuestion, messages } = runtime.getSnapshot();
  // The fixture reaches the boundary: the turn is over and waits on the
  // member, so only the wait can keep the runtime.
  expect(runtime.getSnapshot()).toMatchObject({
    isLoading: false,
    status: "ready",
  });
  expect(openMemberWaitKeys({ localRunQuestion, messages })).not.toEqual([]);
  return page;
};

describe("the runtime a surface shows now", () => {
  // A second surface on the same thread, with a context of its own.
  const otherSurface = {
    ...CLOUD_CHAT_SURFACE,
    allowMissingThread: true,
    getContextMatterIds: () => [],
  };
  const acquireFor = (
    queryClient: QueryClient,
    data: ChatThreadFetched,
    surface: ChatSurfaceContext = context,
    presence: ChatSurfacePresence = CHAT_SURFACE_PRESENCE.shown,
  ) =>
    acquireChatRuntime({
      activeOrganizationId,
      context: surface,
      data,
      key: threadRef,
      presence,
      queryClient,
    });

  const fileOf = (fieldId: string) => ({
    entityId: toSafeId<"entity">("11111111-1111-4111-8111-111111111111"),
    fileFieldId: toSafeId<"field">(fieldId),
    fileName: "Agreement.docx",
  });
  // A document's version, and the one that replaced it on the page.
  const replaced = fileOf("11111111-1111-4111-8111-111111111112");
  const successor = fileOf("11111111-1111-4111-8111-111111111113");
  const replacedSurface = {
    ...context,
    getActiveFile: () => replaced,
    getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.auto,
  };
  // It offers no edit until its document has loaded.
  const loadingSurface = { ...context, getActiveFile: () => successor };
  const shownSurface = {
    ...loadingSurface,
    getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.auto,
  };
  const queuedFrom = (runtime: ChatRuntime) =>
    queuedChatSendOf(runtime, {
      content: "Update the revised terms.",
      id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d6"),
    });

  /** The chat is left long enough for its read, and its runtime, to go. */
  const leaveUntilSwept = (
    queryClient: QueryClient,
    surface: ChatSurfaceContext,
    data: ChatThreadFetched,
  ) => {
    const queryKey = chatThreadCacheKey({
      activeOrganizationId,
      context: surface,
      key: threadRef,
    });
    queryClient.setQueryData(queryKey, data);
    queryClient.removeQueries({ queryKey, exact: true });
  };

  describe("an answer to a turn on stella", () => {
    const CALL_ID = "call-ask";
    const QUESTION_ID = "22222222-2222-4222-8222-2222222222e1";
    const input = { questions: [{ question: "Which side?", reason: "Law." }] };
    const waiting = (
      runTarget: ChatRunTarget,
      threadRevision: string,
      questionId = QUESTION_ID,
    ) =>
      buildThreadData({
        messages: [
          {
            id: questionId,
            role: "user",
            parts: [{ type: "text", content: "Draft it." }],
          },
          {
            id: assistantMessageId,
            role: "assistant",
            parts: [
              {
                type: "tool-call",
                id: CALL_ID,
                name: ASK_USER_TOOL_NAME,
                arguments: JSON.stringify(input),
                input,
                state: "input-complete",
              },
            ],
          },
        ],
        runTarget,
        threadRevision,
      });
    /** The same chat read while its turn runs, at the level the server says. */
    const running = (
      questionId: string,
      activeTurnApprovals: DesktopRunnerApprovalMode | null,
      runTarget: ChatRunTarget,
    ): ChatThreadFetched => ({
      ...waiting(runTarget, questionId, questionId),
      activeTurnApprovals,
      activeTurnId: toSafeId<"chatTurn">(questionId),
    });
    const FULL_AUTO = chatCloudRunTarget("full_auto");

    /**
     * A server that refuses an answer above `ceiling`, and the page's own
     * read of that ceiling. No surface observes the read here.
     */
    const serve = (
      ceiling: DesktopRunnerApprovalMode,
      readCeiling: () => Response = () =>
        Response.json({ status: "hidden", maxApprovals: ceiling }),
    ) => {
      const sent: DesktopRunnerApprovalMode[] = [];
      /** The file field each answer named. */
      const fields: (string | undefined)[] = [];
      const server: {
        ceiling: DesktopRunnerApprovalMode;
        fields: typeof fields;
        sent: typeof sent;
        /** The level each turn is said to run at; null says none. */
        turnLevel: DesktopRunnerApprovalMode | null;
      } = { ceiling, fields, sent, turnLevel: null };
      globalThis.fetch = Object.assign(
        async (request: RequestInfo | URL, init?: RequestInit) => {
          const received = new Request(request, init);
          const { pathname } = new URL(received.url);
          if (pathname.endsWith("/chat/local-runners")) {
            return readCeiling();
          }
          if (received.method !== "POST") {
            return Response.json({ message: "Not served" }, { status: 404 });
          }
          const { activeFile, runTarget } = v.parse(
            v.object({
              forwardedProps: v.object({
                activeFile: v.optional(v.object({ fileFieldId: v.string() })),
                runTarget: chatCloudRunTargetSchema,
              }),
            }),
            await received.json(),
          ).forwardedProps;
          const { approvals } = runTarget;
          server.fields.push(activeFile?.fileFieldId);
          server.sent.push(approvals);
          return isApprovalModeWithin(approvals, server.ceiling)
            ? new Response(
                [
                  { type: "RUN_STARTED", runId: "run-next", threadId },
                  {
                    type: "RUN_FINISHED",
                    runId: "run-next",
                    threadId,
                    finishReason: "stop",
                    outcome: { type: "success" },
                  },
                ]
                  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                  .join(""),
                {
                  headers: {
                    "Content-Type": "text/event-stream",
                    ...(server.turnLevel === null
                      ? {}
                      : {
                          [CHAT_RESPONSE_HEADER.turnLevel]: server.turnLevel,
                        }),
                  },
                },
              )
            : commandRefusal(
                received,
                {
                  code: CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
                  message: "Above the organization's limit",
                },
                403,
              );
        },
        { preconnect: previousFetch.preconnect },
      );
      return server;
    };
    const answer = async (runtime: ChatRuntime) => {
      const unsubscribe = runtime.subscribe(() => undefined);
      try {
        return await runtime.answerAskUser({
          toolCallId: CALL_ID,
          output: { answers: [{ question: "Which side?", answer: "Buyer" }] },
        });
      } finally {
        unsubscribe();
      }
    };
    const fullAutoComposer = { ...context, getRunTarget: () => FULL_AUTO };
    const readCeiling = async (queryClient: QueryClient) =>
      await queryClient.query({
        ...localRunnersOptions(activeOrganizationId),
        retry: false,
      });

    test.each([
      { state: "loaded", surface: shownSurface },
      { state: "still loading", surface: loadingSurface },
    ])(
      "names the version that replaced its turn's, $state, as does a message queued before it",
      async ({ surface }) => {
        const queryClient = new QueryClient();
        const server = serve("full_auto");
        const data = waiting(CHAT_CLOUD_RUN_TARGET, "waiting");
        const runtime = acquireFor(queryClient, data, replacedSurface);
        expect(acquireFor(queryClient, data, surface)).toBe(runtime);
        acquireFor(
          queryClient,
          data,
          replacedSurface,
          CHAT_SURFACE_PRESENCE.released,
        );

        expect(queuedFrom(runtime).activeFile).toEqual(successor);
        expect(await answer(runtime)).toBe("sent");
        expect(server.fields).toEqual([successor.fileFieldId]);
        queryClient.clear();
      },
    );

    test("keeps its turn's file on a page without one, where a queued message names none", async () => {
      const queryClient = new QueryClient();
      const server = serve("full_auto");
      const data = waiting(CHAT_CLOUD_RUN_TARGET, "waiting");
      const runtime = acquireFor(queryClient, data, replacedSurface);
      // The chat moves to its own page, which renders more than once.
      expect(acquireFor(queryClient, data)).toBe(runtime);
      expect(acquireFor(queryClient, data)).toBe(runtime);

      expect(queuedFrom(runtime).activeFile).toBeUndefined();
      expect(await answer(runtime)).toBe("sent");
      expect(server.fields).toEqual([replaced.fileFieldId]);
      queryClient.clear();
    });

    test.each([
      { recorded: "plan", stored: localTarget, composer: localComposer },
      { recorded: "ask", stored: FULL_AUTO, composer: fullAutoComposer },
    ] as const)(
      "stays at $recorded, the level its turn was last sent with, on a runtime rebuilt since",
      async ({ composer, recorded, stored }) => {
        const queryClient = new QueryClient();
        const server = serve("full_auto");
        await readCeiling(queryClient);
        const data = waiting(chatCloudRunTarget(recorded), "before");
        const before = acquireFor(queryClient, data, composer);
        leaveUntilSwept(queryClient, composer, data);
        recordBrowserTurnLevel(threadId, QUESTION_ID, recorded);
        const rebuilt = acquireFor(
          queryClient,
          waiting(stored, "after"),
          composer,
        );
        expect(rebuilt).not.toBe(before);

        expect(await answer(rebuilt)).toBe("sent");
        expect(server.sent).toEqual([recorded]);
        expect(rebuilt.browserGate.levelFor(CALL_ID)).toBe(recorded);
        queryClient.clear();
      },
    );

    test.each(
      DESKTOP_RUNNER_APPROVAL_MODES.flatMap((sentAt) =>
        [...DESKTOP_RUNNER_APPROVAL_MODES, null].map((servedAt) => ({
          sentAt,
          servedAt,
          level:
            servedAt === null
              ? sentAt
              : approvalModeWithin({ mode: sentAt, ceiling: servedAt }),
        })),
      ),
    )(
      "sent at $sentAt to a server that runs its turn at $servedAt, keeps its browser steps to $level",
      async ({ level, sentAt, servedAt }) => {
        const questionId = toSafeId<"chatMessage">(
          "22222222-2222-4222-8222-2222222222d1",
        );
        const queryClient = new QueryClient();
        const server = serve("full_auto");
        await readCeiling(queryClient);
        const target = chatCloudRunTarget(sentAt);
        const runtime = acquireFor(
          queryClient,
          waiting(target, `${sentAt} ${servedAt ?? "none"}`, questionId),
          { ...context, getRunTarget: () => target },
        );
        recordBrowserTurnLevel(threadId, questionId, sentAt);
        server.turnLevel = servedAt;
        expect(await answer(runtime)).toBe("sent");
        expect(server.sent).toEqual([sentAt]);
        expect(browserTurnLevel(threadId, questionId)).toBe(level);
        expect(runtime.browserGate.levelFor(CALL_ID)).toBe(level);
        queryClient.clear();
      },
    );

    test.each([
      { picked: "plan", level: "plan" },
      { picked: "ask", level: "ask" },
      { picked: "auto", level: "ask" },
      { picked: "full_auto", level: "ask" },
    ] as const)(
      "its browser steps run at $level at most once a computer was picked at $picked",
      ({ level, picked }) => {
        const queryClient = new QueryClient();
        const reopened = acquireFor(
          queryClient,
          waiting({ ...localTarget, approvals: picked }, "reopened"),
          localComposer,
        );
        expect(reopened.browserGate.levelFor(CALL_ID)).toBe(level);
        queryClient.clear();
      },
    );

    describe("a turn that runs as the page loads", () => {
      const turnA = "22222222-2222-4222-8222-2222222222a1";
      const turnB = "22222222-2222-4222-8222-2222222222b1";
      test("keeps the level it was placed at once its chat was raised, after a reload and in another tab", async () => {
        serve("full_auto");
        const data = running(turnA, "ask", FULL_AUTO);
        for (const _tab of ["this one", "reloaded", "another"]) {
          __resetChatRequestStateForTests();
          const queryClient = new QueryClient();
          await readCeiling(queryClient);
          const { browserGate } = acquireFor(
            queryClient,
            data,
            fullAutoComposer,
          );
          expect(browserGate.levelFor(CALL_ID)).toBe("ask");
          queryClient.clear();
        }
      });

      test("runs each of two queued messages at its own level", async () => {
        serve("full_auto");
        for (const [questionId, level] of [
          [turnA, "plan"],
          [turnB, "auto"],
        ] as const) {
          __resetChatRequestStateForTests();
          const queryClient = new QueryClient();
          await readCeiling(queryClient);
          const { browserGate } = acquireFor(
            queryClient,
            running(questionId, level, FULL_AUTO),
            fullAutoComposer,
          );
          expect(browserGate.levelFor(CALL_ID)).toBe(level);
          queryClient.clear();
        }
      });

      test("is joined, posted elsewhere, at the level the server says and not its chat's", async () => {
        serve("full_auto");
        const queryClient = new QueryClient();
        await readCeiling(queryClient);
        // The page showed the chat before the other tab's message ran.
        const idle = acquireFor(
          queryClient,
          buildThreadData({ runTarget: FULL_AUTO, threadRevision: "idle" }),
          fullAutoComposer,
        );
        const joined = acquireFor(
          queryClient,
          running(turnA, "auto", chatCloudRunTarget("plan")),
          fullAutoComposer,
        );
        expect(joined).not.toBe(idle);
        expect(joined.browserGate.levelFor(CALL_ID)).toBe("auto");
        queryClient.clear();
      });

      test.each([
        { stored: "plan", level: "plan" },
        { stored: "ask", level: "ask" },
        { stored: "auto", level: "ask" },
        { stored: "full_auto", level: "ask" },
      ] as const)(
        "runs at $level while its level is unknown in a chat at $stored",
        async ({ level, stored }) => {
          serve("full_auto");
          const queryClient = new QueryClient();
          await readCeiling(queryClient);
          const { browserGate } = acquireFor(
            queryClient,
            running(turnA, null, chatCloudRunTarget(stored)),
            fullAutoComposer,
          );
          expect(browserGate.levelFor(CALL_ID)).toBe(level);
          queryClient.clear();
        },
      );

      test("runs at the lower of the level this tab sent it with and the server's", async () => {
        serve("full_auto");
        const questionId = "22222222-2222-4222-8222-2222222222c1";
        for (const [placed, level] of [
          ["full_auto", "auto"],
          ["ask", "ask"],
          [null, "auto"],
        ] as const) {
          __resetChatRequestStateForTests();
          recordBrowserTurnLevel(threadId, questionId, "auto");
          const queryClient = new QueryClient();
          await readCeiling(queryClient);
          const { browserGate } = acquireFor(
            queryClient,
            running(questionId, placed, FULL_AUTO),
            fullAutoComposer,
          );
          expect(browserGate.levelFor(CALL_ID)).toBe(level);
          queryClient.clear();
        }
      });
    });

    describe("its browser steps", () => {
      // Turns of their own: another test's record says nothing about them.
      const turns = [
        {
          source: "recorded for the turn",
          questionId: "22222222-2222-4222-8222-2222222222f1",
          stored: CHAT_CLOUD_RUN_TARGET,
          placed: null,
          record: (questionId: string) => {
            recordBrowserTurnLevel(threadId, questionId, "full_auto");
          },
        },
        {
          source: "the server placed it at",
          questionId: "22222222-2222-4222-8222-2222222222f2",
          stored: FULL_AUTO,
          placed: "full_auto",
          record: () => undefined,
        },
      ] as const;
      const openTurn = (
        queryClient: QueryClient,
        { placed, questionId, record, stored }: (typeof turns)[number],
      ) => {
        record(questionId);
        return acquireFor(
          queryClient,
          running(questionId, placed, stored),
          fullAutoComposer,
        ).browserGate;
      };

      test.each(turns)(
        "keep the level $source to a ceiling lowered since",
        async (turn) => {
          const queryClient = new QueryClient();
          const server = serve("full_auto", () =>
            Response.json({ status: "hidden", maxApprovals: server.ceiling }),
          );
          await readCeiling(queryClient);
          const gate = openTurn(queryClient, turn);
          expect(gate.levelFor(CALL_ID)).toBe("full_auto");
          for (const ceiling of CHAT_LOCAL_RUN_APPROVAL_CEILINGS) {
            server.ceiling = ceiling;
            await queryClient.query({
              ...localRunnersOptions(activeOrganizationId),
              staleTime: 0,
            });
            expect(gate.levelFor(CALL_ID)).toBe(ceiling);
          }
          queryClient.clear();
        },
      );

      test.each(turns)(
        "ask at the level $source until the ceiling is read, and hear once it is",
        async (turn) => {
          const queryClient = new QueryClient();
          serve("full_auto");
          const gate = openTurn(queryClient, turn);
          expect(gate.levelFor(CALL_ID)).toBe("ask");

          const allowed = Promise.withResolvers<undefined>();
          const unsubscribe = gate.subscribe(() => {
            if (gate.levelFor(CALL_ID) === "full_auto") {
              allowed.resolve(undefined);
            }
          });
          await allowed.promise;
          unsubscribe();
          queryClient.clear();
        },
      );

      test("ask again once a later read of the ceiling failed", async () => {
        const queryClient = new QueryClient();
        serve("full_auto");
        await readCeiling(queryClient);
        const gate = openTurn(queryClient, turns[1]);
        expect(gate.levelFor(CALL_ID)).toBe("full_auto");
        serve("ask", () =>
          Response.json({ message: "Unavailable" }, { status: 503 }),
        );
        const failed = await Result.tryPromise(
          async () =>
            await queryClient.query({
              ...localRunnersOptions(activeOrganizationId),
              retry: false,
              staleTime: 0,
            }),
        );
        expect(Result.isError(failed)).toBe(true);
        expect(gate.levelFor(CALL_ID)).toBe("ask");
        queryClient.clear();
      });
    });

    test.each([
      { state: "was never read", read: async () => await Promise.resolve() },
      {
        state: "could not be read",
        read: async (queryClient: QueryClient) => {
          const read = await Result.tryPromise(
            async () => await readCeiling(queryClient),
          );
          expect(Result.isError(read)).toBe(true);
        },
      },
    ])(
      "is within every organization's ceiling while its own $state",
      async ({ read }) => {
        const queryClient = new QueryClient();
        const server = serve("ask", () =>
          Response.json({ message: "Unavailable" }, { status: 503 }),
        );
        await read(queryClient);
        const runtime = acquireFor(
          queryClient,
          waiting(FULL_AUTO, "stored"),
          fullAutoComposer,
        );
        expect(await answer(runtime)).toBe("sent");
        expect(server.sent).toEqual(["ask"]);
        queryClient.clear();
      },
    );

    test.each([
      { page: "still open", leave: () => undefined, rebuilt: false },
      { page: "left and opened again", leave: leaveUntilSwept, rebuilt: true },
    ])(
      "is taken after a refusal above a ceiling lowered since it was read, on a page $page",
      async ({ leave, rebuilt }) => {
        const queryClient = new QueryClient();
        const server = serve("full_auto");
        await readCeiling(queryClient);
        server.ceiling = "ask";
        const data = waiting(FULL_AUTO, "stored");
        const runtime = acquireFor(queryClient, data, fullAutoComposer);
        expect(await answer(runtime)).toBe("not_sent");
        const { queryKey } = localRunnersOptions(activeOrganizationId);
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
        // Nothing observes the read, so it still says what it said.
        expect(queryClient.getQueryData(queryKey)?.maxApprovals).toBe(
          "full_auto",
        );
        leave(queryClient, fullAutoComposer, data);
        const next = acquireFor(
          queryClient,
          waiting(FULL_AUTO, "reloaded"),
          fullAutoComposer,
        );
        expect(next !== runtime).toBe(rebuilt);
        expect(await answer(next)).toBe("sent");
        expect(server.sent).toEqual(["full_auto", "ask"]);
        queryClient.clear();
      },
    );
  });

  test.each([true, false])(
    "an inspector keeps its send settings across a delayed read (allowMissingThread=%s)",
    (allowMissingThread) => {
      const queryClient = new QueryClient();
      const page = acquireFor(queryClient, answeredThread());
      const delayed = buildThreadData({ threadRevision: "intermediate" });
      // Confirming an unchanged transcript advances the read order too.
      const confirmed = answeredThread();
      expect(acquireFor(queryClient, confirmed)).toBe(page);
      const inspector = acquireFor(queryClient, delayed, {
        ...CLOUD_CHAT_SURFACE,
        allowMissingThread,
        getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.manual,
      });
      expect(inspector).not.toBe(page);
      expect(inspector.getSnapshot().messages).toEqual(
        page.getSnapshot().messages,
      );
      expect(
        queuedChatSendOf(inspector, {
          content: "Review the answer.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d6"),
        }).editApplyMode,
      ).toBe(CHAT_EDIT_APPLY_MODE.manual);
      queryClient.clear();
    },
  );

  test("the next DOCX request reads the replacement field and its mounted editor before the thread refetches", () => {
    const queryClient = new QueryClient();
    const data = buildThreadData();
    const file = {
      entityId: toSafeId<"entity">("11111111-1111-4111-8111-111111111111"),
      fileName: "Agreement.docx",
      supportsDocxEdits: true,
    };
    const previous = {
      ...file,
      fileFieldId: toSafeId<"field">("11111111-1111-4111-8111-111111111112"),
    };
    const current = {
      ...file,
      fileFieldId: toSafeId<"field">("11111111-1111-4111-8111-111111111113"),
      docxEditSnapshot: {
        blocks: [
          { id: "FA12BE34", kind: "paragraph" as const, text: "Revised terms" },
        ],
        canApplyEdits: true,
      },
    };
    const overlay = {
      ...context,
      getDocxSuggestionSurface: () => DOCX_SUGGESTION_SURFACE.fileOverlay,
    };
    // The old editor ref clears on unmount. Its file still owns the same
    // thread as the new editor while the previous turn's refetch is pending.
    const original = acquireFor(queryClient, data, {
      ...overlay,
      getActiveFile: () => previous,
      getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.auto,
      getDocxEditRepresentation: () => DOCX_EDIT_REPRESENTATION.direct,
    });
    const reattached = acquireFor(queryClient, data, {
      ...overlay,
      getActiveFile: () => current,
      getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.manual,
      getDocxEditRepresentation: () => undefined,
    });
    expect(reattached).toBe(original);
    const next = queuedChatSendOf(reattached, {
      content: "Update the revised terms.",
      id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d5"),
    });
    expect(next.activeFile).toEqual(current);
    expect(next.editApplyMode).toBe(CHAT_EDIT_APPLY_MODE.manual);
    expect(next.docxEditRepresentation).toBeUndefined();
    queryClient.clear();
  });

  test.each([
    { read: "the same thread read", revision: undefined },
    { read: "a newer thread read", revision: "after-the-edit" },
  ])(
    "a replaced document rendering last, on $read, leaves the next request to the one shown",
    ({ revision }) => {
      const queryClient = new QueryClient();
      const data = buildThreadData();
      acquireFor(queryClient, data, replacedSurface);
      acquireFor(queryClient, data, shownSurface);
      const runtime = acquireFor(
        queryClient,
        revision === undefined
          ? data
          : buildThreadData({ threadRevision: revision }),
        replacedSurface,
        CHAT_SURFACE_PRESENCE.released,
      );
      expect(queuedFrom(runtime).activeFile).toEqual(successor);
      queryClient.clear();
    },
  );

  test.each([
    { state: "loaded", surface: shownSurface },
    { state: "still loading", surface: loadingSurface },
  ])(
    "a message queued while a turn streams describes the version that replaced the turn's, $state",
    async ({ surface }) => {
      const queryClient = new QueryClient();
      const { restore, writable } = installMemberWaitStream();
      const data = buildThreadData();
      const runtime = acquireFor(queryClient, data, replacedSurface);
      const started = (
        await runtime.startRouteHandoffMessage({
          content: "Revise the terms.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d7"),
        })
      ).unwrap("The runtime is idle");
      expect(runtime.getSnapshot().isLoading).toBe(true);

      expect(acquireFor(queryClient, data, surface)).toBe(runtime);
      acquireFor(
        queryClient,
        data,
        replacedSurface,
        CHAT_SURFACE_PRESENCE.released,
      );
      expect(queuedFrom(runtime).activeFile).toEqual(successor);

      runtime.leave();
      await writable.abort();
      await started.stream;
      restore();
      queryClient.clear();
    },
  );

  const localTarget = {
    kind: "local",
    harness: "codex",
    model: "gpt-6.3-astra",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatLocalRunTarget;
  const cloudComposer = {
    ...context,
    getRunTarget: () => CHAT_CLOUD_RUN_TARGET,
  };
  const localComposer = { ...context, getRunTarget: () => localTarget };

  test.each([
    {
      change: "pick",
      target: { ...localTarget, approvals: "plan" },
      runs: "plan",
    },
    {
      change: "pick",
      target: { ...localTarget, approvals: "auto" },
      runs: "ask",
    },
    { change: "send", target: chatCloudRunTarget("plan"), runs: "plan" },
  ] as const)(
    "a consult goes by the thread's target since a $change of $target.kind at $target.approvals, before the thread is read again",
    async ({ change, runs, target }) => {
      const queryClient = new QueryClient();
      let picked: ChatRunTarget = target;
      const composer = { ...context, getRunTarget: () => picked };
      const { queryKey } = chatThreadOptions({
        activeOrganizationId,
        context: composer,
        key: threadRef,
      });
      const data = buildThreadData({ runTarget: chatCloudRunTarget("auto") });
      queryClient.setQueryData(queryKey, data);
      const runtime = acquireFor(queryClient, data, composer);
      globalThis.fetch = Object.assign(
        async () =>
          await Promise.resolve(
            new Response(
              [
                { type: "RUN_STARTED", runId: "run-next", threadId },
                {
                  type: "RUN_FINISHED",
                  runId: "run-next",
                  threadId,
                  finishReason: "stop",
                  outcome: { type: "success" },
                },
              ]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              { headers: { "Content-Type": "text/event-stream" } },
            ),
          ),
        { preconnect: previousFetch.preconnect },
      );
      if (change === "pick") {
        applyChatModelChange({
          model: null,
          reasoningEffort: null,
          runTarget: target,
          queryClient,
          queryKey,
          threadId,
        });
      } else {
        await sendThreadChatMessage(runtime, {
          content: "Draft it for the buyer.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222c1"),
        });
      }

      const consultId = toSafeId<"chatMessage">(
        "22222222-2222-4222-8222-2222222222c2",
      );
      picked = localTarget;
      setChatConsult(threadRef, {
        workers: [
          {
            kind: "local",
            harness: "claude-code",
            modelId: "claude-sonnet-4-6",
          },
          { kind: "local", harness: "codex", modelId: localTarget.model },
        ],
      });
      await sendThreadChatMessage(runtime, {
        content: "Which side carries the risk?",
        id: consultId,
      });
      expect(browserTurnLevel(threadId, consultId)).toBe(runs);
      queryClient.clear();
    },
  );

  test.each([
    ["cloud to local", cloudComposer, localComposer],
    ["local to cloud", localComposer, cloudComposer],
  ] as const)(
    "a reused runtime follows the submitting composer after moving from %s",
    async (_name, from, to) => {
      const queryClient = new QueryClient();
      const data = buildThreadData();
      const entered = Promise.withResolvers<undefined>();
      const firstResponse = Promise.withResolvers<Response>();
      const posted: unknown[] = [];
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          if (request.method === "POST") {
            posted.push(await request.json());
            if (posted.length === 1) {
              entered.resolve(undefined);
              return await firstResponse.promise;
            }
          }
          return Response.json(
            { message: "Turn stopped at the test boundary" },
            { status: 400 },
          );
        },
        { preconnect: previousFetch.preconnect },
      );
      const original = acquireFor(queryClient, data, from);
      const first = (
        await original.startRouteHandoffMessage({
          content: "Summarize the facts.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d2"),
        })
      ).unwrap();
      await entered.promise;
      try {
        const busy = acquireFor(queryClient, data, to);
        expect(busy).toBe(original);
        const target = to.getRunTarget();
        expect(
          queuedChatSendOf(
            busy,
            {
              content: "When this turn ends, explain the operative part.",
              id: toSafeId<"chatMessage">(
                "22222222-2222-4222-8222-2222222222d4",
              ),
            },
            { body: { runTarget: target } },
          ),
        ).toMatchObject({ runTarget: target });
      } finally {
        const events = [
          { type: "RUN_STARTED", threadId, runId: RUN_ID },
          {
            type: "RUN_FINISHED",
            threadId,
            runId: RUN_ID,
            finishReason: "stop",
          },
        ];
        firstResponse.resolve(
          new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            {
              headers: { "Content-Type": "text/event-stream" },
            },
          ),
        );
      }
      await first.stream;
      const reattached = acquireFor(queryClient, data, to);
      expect(reattached).toBe(original);
      const second = (
        await reattached.startRouteHandoffMessage({
          content: "Explain the operative part.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d3"),
        })
      ).unwrap();
      await second.stream;
      expect(posted).toHaveLength(2);
      for (const [body, surface] of [
        [posted.at(0), from],
        [posted.at(1), to],
      ] as const) {
        expect(body).toMatchObject({
          forwardedProps: { runTarget: surface.getRunTarget() },
        });
      }
      queryClient.clear();
    },
  );

  test("is the runtime a newer thread read rebuilt it into, on its surface only", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(queryClient, buildThreadData());
    const other = acquireFor(queryClient, buildThreadData(), otherSurface);
    expect(other).not.toBe(shown);
    expect(currentChatRuntime(shown)).toBe(shown);

    const refreshed = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-refreshed",
    });
    const rebuilt = acquireFor(queryClient, refreshed);
    expect(rebuilt).not.toBe(shown);
    expect(currentChatRuntime(shown)).toBe(rebuilt);
    expect(currentChatRuntime(rebuilt)).toBe(rebuilt);
    // The other surface's runtime went with the stale read, and nothing
    // stands for it until that surface reads the thread again.
    expect(currentChatRuntime(other)).toBe(other);
    const otherRebuilt = acquireFor(queryClient, refreshed, otherSurface);
    expect(currentChatRuntime(other)).toBe(otherRebuilt);
    expect(currentChatRuntime(shown)).toBe(rebuilt);

    const again = acquireFor(
      queryClient,
      buildThreadData({
        lastActivityAt: "2026-07-08T10:00:09.000Z",
        threadRevision: "revision-again",
      }),
    );
    expect(currentChatRuntime(shown)).toBe(again);
    expect(currentChatRuntime(rebuilt)).toBe(again);
  });

  test("keeps the row of a question answered again when it is rebuilt, until the chat is left", async () => {
    const queryClient = new QueryClient();
    const input = { questions: [{ question: "Which side?", reason: "Law." }] };
    const shown = acquireFor(
      queryClient,
      buildThreadData({
        messages: [
          {
            id: assistantMessageId,
            role: "assistant",
            parts: [
              {
                type: "tool-call",
                id: TOOL_CALL_ID,
                name: ASK_USER_TOOL_NAME,
                arguments: JSON.stringify(input),
                input,
                output: {
                  answers: [{ question: "Which side?", answer: "Buyer" }],
                },
                state: "complete",
              },
            ],
          },
        ],
      }),
    );
    const again = toSafeId<"chatMessage">(
      "22222222-2222-4222-8222-2222222222f1",
    );
    await replayFromTruncation({
      chat: shown,
      replay: async () => await Promise.resolve(),
      runTarget: CHAT_CLOUD_RUN_TARGET,
      sendMode: undefined,
      target: {
        messageId: again,
        output: { answers: [{ question: "Which side?", answer: "Seller" }] },
        toolCallId: TOOL_CALL_ID,
        type: "ask-user-answer",
      },
    });
    expect(shown.getSnapshot().messages.map(({ id }) => id)).toEqual([again]);
    expect(chatMessageRowKey(shown, again)).toBe(assistantMessageId);

    const stored = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-answered-again",
    });
    const rebuilt = acquireFor(queryClient, stored);
    expect(rebuilt).not.toBe(shown);
    expect(chatMessageRowKey(rebuilt, again)).toBe(assistantMessageId);

    leaveUntilSwept(queryClient, context, stored);
    const reopened = acquireFor(queryClient, stored);
    expect(reopened).not.toBe(rebuilt);
    expect(chatMessageRowKey(reopened, again)).toBe(again);
  });

  test("keeps a stored write it shows over a thread read that set out before it", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(queryClient, buildThreadData());
    // A read sets out, then the page shows a write the server stored.
    const older = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-before-save",
    });
    const saved = [
      {
        id: assistantMessageId,
        role: "assistant" as const,
        parts: [{ type: "text" as const, content: "Saved to the matter." }],
      },
    ];
    showSavedChatMessages(shown, saved);

    // The older read lands on every render without rebuilding the runtime.
    expect(acquireFor(queryClient, older)).toBe(shown);
    expect(acquireFor(queryClient, older)).toBe(shown);
    expect(currentChatRuntime(shown)).toBe(shown);
    expect<PersistedChatMessage[]>(shown.getSnapshot().messages).toEqual(saved);

    // A read that set out after the write rebuilds it as stored.
    const later = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:06.000Z",
      messages: saved,
      threadRevision: "revision-after-save",
    });
    const rebuilt = acquireFor(queryClient, later);
    expect(rebuilt).not.toBe(shown);
    expect(currentChatRuntime(shown)).toBe(rebuilt);
    expect<PersistedChatMessage[]>(rebuilt.getSnapshot().messages).toEqual(
      saved,
    );
  });

  const editedAnswer = {
    id: assistantMessageId,
    role: "assistant" as const,
    parts: [{ type: "text" as const, content: "Edited answer." }],
  };

  test("keeps an answer read after its edit over a thread read that set out before that read", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(queryClient, buildThreadData());
    // A thread read sets out, then the answer is read again after its edit.
    const older = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-before-edit",
    });
    showReadChatMessages(shown, [editedAnswer], nextChatThreadTick());

    expect(acquireFor(queryClient, older)).toBe(shown);
    expect<PersistedChatMessage[]>(shown.getSnapshot().messages).toEqual([
      editedAnswer,
    ]);

    const later = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:06.000Z",
      messages: [editedAnswer],
      threadRevision: "revision-after-edit",
    });
    expect(acquireFor(queryClient, later)).not.toBe(shown);
  });

  test("is rebuilt by a newer thread read after an older page or a local rewind", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(
      queryClient,
      buildThreadData({ messages: [editedAnswer] }),
    );
    const newer = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      messages: [editedAnswer],
      threadRevision: "revision-newer",
    });
    // Neither tells the runtime anything about the thread as stored now.
    showOlderChatMessages(shown, [
      {
        id: "older-question",
        role: "user",
        parts: [{ type: "text", content: "An earlier question" }],
      },
    ]);
    showLocalChatMessages(shown, (messages) => messages.slice(0, 1));
    expect(shown.getSnapshot().messages.map(({ id }) => id)).toEqual([
      "older-question",
    ]);

    expect(acquireFor(queryClient, newer)).not.toBe(shown);
  });
});

describe.each(MEMBER_WAITS)("a runtime waiting on $kind", (wait) => {
  test("reads started before the pause cannot dismiss the new wait", async () => {
    const { acquire, previousReadAt, streamingReadAt, runtime } =
      await pauseOn(wait);
    // A file-thread seed has no revision. The first transcript fetch
    // supplies one even when it still holds only the preceding turn.
    const previous = buildThreadData({
      readAt: previousReadAt,
      threadRevision: "revision-before-send",
    });
    expect(acquire(previous)).toBe(runtime);
    expect(acquire({ ...previous, readAt: streamingReadAt })).toBe(runtime);
    // The same server state read after the pause remains authoritative.
    expect(acquire({ ...previous, readAt: nextChatThreadTick() })).not.toBe(
      runtime,
    );
  });

  test("is kept when the thread read after the pause still holds the wait", async () => {
    const { acquire, requests, runtime } = await pauseOn(wait);
    const waiting = runtime.getSnapshot();
    const stored = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:00.000Z",
      messages: storedPausedMessages(waiting.messages, wait),
      threadRevision: "revision-paused",
    });

    expect(acquire(stored)).toBe(runtime);
    // Acknowledged: the same read on a later render keeps it too.
    expect(acquire(stored)).toBe(runtime);
    expect(runtime.getSnapshot().localRunQuestion).toBe(
      waiting.localRunQuestion,
    );
    // Nothing reads the paused turn from the server again.
    expect(requests).toHaveLength(1);
  });

  test("is replaced when the thread read no longer holds the wait", async () => {
    const { acquire, runtime } = await pauseOn(wait);
    const answeredElsewhere = answeredThread();

    const replaced = acquire(answeredElsewhere);
    expect(replaced).not.toBe(runtime);
    expect(replaced.getSnapshot().messages.at(-1)?.parts).toEqual([
      { type: "text", content: "Answered on another device." },
    ]);
  });
});

describe.each(Object.values(USER_INPUT_WAITS))(
  "a run that called $toolName and ended early",
  (wait: MemberWait) => {
    /** The page after the run, and the read that set out when the page
     *  showed the error, which holds the turn with its call closed. */
    const endEarly = async (ending: "failed" | "lost") => {
      const page = await streamMemberWait(
        wait,
        new QueryClient(),
        installMemberWaitStream(),
        ending,
      );
      const { localRunQuestion, messages } = page.runtime.getSnapshot();
      expect(openMemberWaitKeys({ localRunQuestion, messages })).not.toEqual(
        [],
      );
      return page;
    };

    test("shows what the server stored once the run failed", async () => {
      const { acquire, erroredReadAt, runtime } = await endEarly("failed");
      const stored = answeredThread();
      const replaced = acquire({
        ...stored,
        readAt: erroredReadAt() ?? panic("The page showed no error"),
      });
      expect(replaced).not.toBe(runtime);
      expect<PersistedChatMessage[]>(replaced.getSnapshot().messages).toEqual(
        stored.messages,
      );
    });

    test("keeps the card over that read when only the connection was lost", async () => {
      const { acquire, erroredReadAt, runtime, streamingReadAt } =
        await endEarly("lost");
      for (const readAt of [
        streamingReadAt,
        erroredReadAt() ?? panic("The page showed no error"),
      ]) {
        expect(acquire({ ...answeredThread(), readAt })).toBe(runtime);
      }
    });
  },
);

test("a question still takes its answer after a thread read failed", async () => {
  const { acquire, previousReadAt, runtime } = await pauseOn(
    USER_INPUT_WAITS[ASK_USER_TOOL_NAME],
  );
  globalThis.fetch = Object.assign(
    async () =>
      await Promise.resolve(new Response("Unavailable", { status: 503 })),
    { preconnect: previousFetch.preconnect },
  );
  await showStoredChatThread(runtime, runtime.getSnapshot().messages);
  expect(acquire(buildThreadData({ readAt: previousReadAt }))).toBe(runtime);

  const answered = installMemberWaitStream();
  const settled = runtime.addToolResult({
    tool: ASK_USER_TOOL_NAME,
    toolCallId: TOOL_CALL_ID,
    output: { answers: [{ answer: "Buyer", question: "Which side?" }] },
  });
  await answered.writable.close();
  await settled;
  expect(answered.requests).toHaveLength(1);
  expect(answered.requests.at(0)).toContain("Buyer");
});

describe("a local run's question", () => {
  test("reads as its call and its request", async () => {
    const { runtime } = await pauseOn(
      USER_INPUT_WAITS[CHAT_LOCAL_RUN_QUESTION_TOOL],
    );
    const { localRunQuestion, messages } = runtime.getSnapshot();
    expect(openMemberWaitKeys({ localRunQuestion, messages })).toEqual([
      `part:${TOOL_CALL_ID}`,
      `interrupt:${LOCAL_RUN_REQUEST_ID}`,
    ]);
  });

  test("reads the same from the stored answer as from its stream", async () => {
    const wait = USER_INPUT_WAITS[CHAT_LOCAL_RUN_QUESTION_TOOL];
    const { runtime } = await pauseOn(wait);
    const live = runtime.getSnapshot();
    // The answer as a thread read returns it: its metadata as the stream
    // restated it, and no resume snapshot behind it.
    const stored = storedPausedMessages(live.messages, wait);
    expect(stored.at(-1)?.metadata).not.toHaveProperty("resumeSnapshot");
    const reloaded = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: stored,
      key: threadRef,
      onError: () => undefined,
      onFinish: () => undefined,
      reloadThread: () => undefined,
    }).getSnapshot();

    expect(live.localRunQuestion).not.toBeNull();
    expect(reloaded.localRunQuestion).toEqual(live.localRunQuestion);
    expect(
      openMemberWaitKeys({
        localRunQuestion: reloaded.localRunQuestion,
        messages: reloaded.messages,
      }),
    ).toEqual(
      openMemberWaitKeys({
        localRunQuestion: live.localRunQuestion,
        messages: live.messages,
      }),
    );
  });
});

describe("endChatThreadOnDevice", () => {
  test("strips mention chips from the draft even when there are no attachments, while keeping typed and pasted text", () => {
    const queryClient = new QueryClient();
    const threadKey = getChatThreadKey(threadRef);
    useChatDraftStore.getState().setDraft(threadKey, {
      attachments: [],
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Follow up on " },
              {
                type: "mention",
                attrs: {
                  id: "ent-revoked-42",
                  label: "Revoked Matter Memo.docx",
                  kind: "entity",
                },
              },
              { type: "text", text: " — " },
              {
                type: "pastedText",
                attrs: {
                  text: "Pasted clause text",
                  label: "Pasted 18 characters",
                  source: "clipboard",
                },
              },
            ],
          },
        ],
      },
      updatedAt: 42,
    });
    try {
      endChatThreadOnDevice({
        activeOrganizationId,
        keepMainQuery: false,
        queryClient,
        threadRef,
      });

      const preserved = useChatDraftStore.getState().getDraft(threadKey);
      expect(preserved).not.toBeNull();
      expect(preserved?.attachments).toEqual([]);
      const serialized = JSON.stringify(preserved?.doc);
      expect(serialized).not.toContain("mention");
      expect(serialized).not.toContain("ent-revoked-42");
      expect(serialized).not.toContain("Revoked Matter Memo.docx");
      expect(serialized).toContain("Follow up on");
      expect(serialized).toContain("Pasted clause text");
    } finally {
      useChatDraftStore.getState().clearDraft(threadKey);
      queryClient.clear();
    }
  });

  test("removes every cached variant of the ended thread across contextKind, allowMissingThread, and scope except the observed empty ended notice", () => {
    const queryClient = new QueryClient();
    const activeEndedKey = chatKeys.thread(activeOrganizationId, {
      ...threadRef,
      allowMissingThread: true,
      contextKind: "active-file",
    });
    const stalePlainKey = chatKeys.thread(activeOrganizationId, {
      ...threadRef,
      allowMissingThread: true,
      contextKind: "plain",
    });
    const strictKey = chatKeys.thread(activeOrganizationId, {
      ...threadRef,
      allowMissingThread: false,
      contextKind: "plain",
    });
    const workspaceScopeKey = chatKeys.thread(activeOrganizationId, {
      scope: "workspace",
      workspaceId: "ws-other",
      threadId: threadRef.threadId,
      allowMissingThread: true,
      contextKind: "plain",
    });

    queryClient.setQueryData(activeEndedKey, {
      access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
      threadExists: false,
      messages: [],
    });
    const activeObserver = new QueryObserver(queryClient, {
      queryKey: activeEndedKey,
      queryFn: async () => ({
        access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
        threadExists: false,
        messages: [],
      }),
      staleTime: Number.POSITIVE_INFINITY,
    });
    const unsub = activeObserver.subscribe(() => undefined);

    const revokedPayload = {
      access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
      threadExists: true,
      messages: [{ id: "revoked-msg-1" }],
    };
    queryClient.setQueryData(stalePlainKey, revokedPayload);
    queryClient.setQueryData(strictKey, revokedPayload);
    queryClient.setQueryData(workspaceScopeKey, revokedPayload);

    try {
      endChatThreadOnDevice({
        activeOrganizationId,
        keepMainQuery: true,
        queryClient,
        threadRef,
      });

      expect(queryClient.getQueryData(activeEndedKey)).toEqual({
        access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
        threadExists: false,
        messages: [],
      });
      expect(queryClient.getQueryData(stalePlainKey)).toBeUndefined();
      expect(queryClient.getQueryData(strictKey)).toBeUndefined();
      expect(queryClient.getQueryData(workspaceScopeKey)).toBeUndefined();
    } finally {
      unsub();
      queryClient.clear();
    }
  });

  test("evicts every thread-scoped key classified in CHAT_KEY_SCOPE and leaves other threads intact", () => {
    type ThreadChatKeyName = {
      [
        K in keyof typeof CHAT_KEY_SCOPE
      ]: (typeof CHAT_KEY_SCOPE)[K] extends "thread" ? K : never;
    }[keyof typeof CHAT_KEY_SCOPE];

    const queryClient = new QueryClient();
    const userId = "user-evict-test";
    const otherThreadRef = {
      scope: "global" as const,
      threadId: toChatThreadId("other-thread-id"),
    };
    const buildThreadKeys = (ref: typeof threadRef) =>
      ({
        threadPrefix: chatKeys.threadPrefix(activeOrganizationId, ref),
        thread: chatKeys.thread(activeOrganizationId, {
          ...ref,
          allowMissingThread: true,
          contextKind: "active-file",
        }),
        draftMeta: chatKeys.draftMeta(activeOrganizationId, ref),
        messageRewrite: chatKeys.messageRewrite(
          activeOrganizationId,
          ref,
          "m-1",
          "rw-1",
        ),
        fileDocuments: chatKeys.fileDocuments(
          activeOrganizationId,
          "user-1",
          ref,
        ),
        shares: chatKeys.shares(activeOrganizationId, ref),
        recap: chatKeys.recap(activeOrganizationId, ref, "m-1"),
        suggestedPrompts: chatKeys.suggestedPrompts(
          activeOrganizationId,
          ref,
          "m-1",
        ),
        threadTitle: chatKeys.threadTitle(activeOrganizationId, {
          threadId: ref.threadId,
        }),
        toolGrants: chatKeys.toolGrants(
          activeOrganizationId,
          userId,
          ref.threadId,
        ),
        limitReminder: chatKeys.limitReminder(
          activeOrganizationId,
          userId,
          getChatThreadKey(ref),
        ),
        localFilesUndo: chatKeys.localFilesUndo(
          activeOrganizationId,
          userId,
          ref.threadId,
          "m-1",
        ),
        backgroundTasks: chatKeys.backgroundTasks(
          activeOrganizationId,
          userId,
          ref.threadId,
        ),
        queue: chatKeys.queue(activeOrganizationId, userId, ref.threadId),
        localRunStepOutputs: chatKeys.localRunStepOutputs({
          activeOrganizationId,
          userId,
          threadId: ref.threadId,
        }),
        localRunStepOutput: chatKeys.localRunStepOutput({
          activeOrganizationId,
          userId,
          threadId: ref.threadId,
          callId: "call-1",
        }),
        answerSnapshot: chatKeys.answerSnapshot({
          activeOrganizationId,
          userId,
          threadId: ref.threadId,
          messageId: "m-1",
          revision: 1,
        }),
        comments: chatKeys.comments(activeOrganizationId, userId, ref.threadId),
        commentPeople: chatKeys.commentPeople(
          activeOrganizationId,
          userId,
          ref.threadId,
        ),
        answerHistory: chatKeys.answerHistory({
          activeOrganizationId,
          userId,
          threadId: ref.threadId,
          messageId: "m-1",
          revision: 1,
        }),
        waitingCallInput: chatKeys.waitingCallInput({
          activeOrganizationId,
          userId,
          threadId: ref.threadId,
          toolCallId: "call-1",
        }),
      }) as const satisfies Record<ThreadChatKeyName, readonly unknown[]>;

    const targetKeys = buildThreadKeys(threadRef);
    const otherKeys = buildThreadKeys(otherThreadRef);

    for (const key of Object.values(targetKeys)) {
      queryClient.setQueryData(key, { cached: true });
    }
    for (const key of Object.values(otherKeys)) {
      queryClient.setQueryData(key, { cached: true });
    }

    try {
      evictChatThreadServerQueries({
        activeOrganizationId,
        keepObservedEndedMainQuery: false,
        queryClient,
        threadId: threadRef.threadId,
      });

      for (const [name, key] of Object.entries(targetKeys)) {
        expect(
          queryClient.getQueryData(key),
          `missing eviction for ${name}`,
        ).toBeUndefined();
      }
      for (const [name, key] of Object.entries(otherKeys)) {
        expect(
          queryClient.getQueryData(key),
          `unexpectedly evicted ${name}`,
        ).toEqual({
          cached: true,
        });
      }
    } finally {
      queryClient.clear();
    }
  });

  test("cleans runtime, consult state, and draft across scopes for the same threadId", () => {
    const queryClient = new QueryClient();
    const workspaceRef = {
      scope: "workspace" as const,
      workspaceId: "ws-cross-scope",
      threadId: threadRef.threadId,
    };
    const workspaceDraftKey = getChatThreadKey(workspaceRef);
    const workspaceRuntime = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: buildThreadData(),
      key: workspaceRef,
      queryClient,
    });
    setChatConsult(workspaceRef, { workers: [] });
    useChatDraftStore.getState().setDraft(workspaceDraftKey, {
      attachments: [
        {
          type: "file",
          id: "att-ws",
          file: new File(["x"], "memo.docx"),
          filename: "memo.docx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
      ],
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Workspace note " },
              {
                type: "mention",
                attrs: {
                  id: "ent-ws-secret",
                  label: "Secret Brief.docx",
                  kind: "entity",
                },
              },
            ],
          },
        ],
      },
      updatedAt: 99,
    });

    try {
      // End via the global ref for the same threadId.
      endChatThreadOnDevice({
        activeOrganizationId,
        keepMainQuery: false,
        queryClient,
        threadRef,
      });

      const rebuilt = acquireChatRuntime({
        activeOrganizationId,
        context,
        data: buildThreadData(),
        key: workspaceRef,
        queryClient,
      });
      expect(rebuilt).not.toBe(workspaceRuntime);
      expect(takeChatConsult(workspaceRef)).toBeNull();
      const preserved = useChatDraftStore
        .getState()
        .getDraft(workspaceDraftKey);
      // The file came from this device; what named the chat's matter goes.
      expect(preserved?.attachments).toMatchObject([{ id: "att-ws" }]);
      const serialized = JSON.stringify(preserved?.doc);
      expect(serialized).not.toContain("ent-ws-secret");
      expect(serialized).not.toContain("Secret Brief.docx");
      expect(serialized).toContain("Workspace note");
    } finally {
      setChatConsult(workspaceRef, null);
      useChatDraftStore.getState().clearDraft(workspaceDraftKey);
      queryClient.clear();
    }
  });
});
