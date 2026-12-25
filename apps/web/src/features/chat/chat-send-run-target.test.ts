import { expect, test } from "bun:test";
import fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatRunTarget,
  isApprovalModeWithin,
  threadRunTargetToStore,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import { pinnedToCloud } from "@/components/chat/chat-send-gate";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { ChatSurfaceContext } from "@/features/chat/chat-query-contract";
import { buildSendRequestBody } from "@/features/chat/chat-runtime";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";
import {
  templateStudioChatContext,
  templateStudioThreadContext,
} from "@/routes/knowledge/-components/template-studio-chat-context";

/** What the studio's page gives its runtime for a chat stored at `thread`. */
const studioAt = (thread: ChatRunTarget | undefined) =>
  templateStudioChatContext({
    threadContext: templateStudioThreadContext({
      getActiveTemplate: () => undefined,
      getSendMode: () => CHAT_SEND_MODE.anonymized,
      getUserContext: () => ({
        locale: "en",
        timezone: "UTC",
        userName: "",
        wordEditAuthorName: "",
        wordEditShortcut: "",
      }),
    }),
    getThreadRunTarget: () => thread,
  });

const level = fc.constantFrom(...DESKTOP_RUNNER_APPROVAL_MODES);
const place: fc.Arbitrary<ChatRunTarget> = fc.oneof(
  level.map(chatCloudRunTarget),
  fc.record({
    kind: fc.constant("local" as const),
    harness: fc.constantFrom("codex" as const, "claude-code" as const),
    model: fc.constant("model"),
    approvals: level,
    reasoningEffort: fc.constant(null),
  }),
);

test("a message from a surface without a Run on choice runs on stella and leaves the chat's place and level", () => {
  const threadId = toChatThreadId("thread-A");
  const sent = (context: ChatSurfaceContext) =>
    buildSendRequestBody({
      context,
      key: { scope: "global", threadId },
      messages: [
        {
          id: "message-A",
          role: "user",
          parts: [{ type: "text", content: "Hello" }],
        },
      ],
      run: { runId: "run-A", threadId },
    }).runTarget;
  assertProperty(
    "a message from a surface without a Run on choice runs on stella and leaves the chat's place and level",
    fc.property(fc.option(place, { nil: undefined }), (stored) => {
      const thread = stored ?? CHAT_CLOUD_RUN_TARGET;
      const requested = sent(studioAt(stored));
      expect(requested?.kind).toBe("cloud");
      if (thread.kind === "cloud") {
        expect(requested).toEqual(thread);
      }
      expect(
        threadRunTargetToStore({ requested, resumed: false, thread }),
      ).toBeNull();
    }),
  );
  // A chat started from search stores no level yet.
  expect(
    threadRunTargetToStore({
      requested: sent(pinnedToCloud()),
      resumed: false,
      thread: CHAT_CLOUD_RUN_TARGET,
    }),
  ).toBeNull();
});

test("every turn names a place: a new one the place shown, one that starts from an answer no higher level", () => {
  const threadId = toChatThreadId("thread-A");
  const user = {
    id: "message-A",
    role: "user",
    parts: [{ type: "text", content: "Hello" }],
  } satisfies PersistedChatMessage;
  const assistant = {
    ...user,
    role: "assistant",
  } satisfies PersistedChatMessage;
  const run = { runId: "run-A", threadId };
  const resume = {
    parentRunId: "run-parent",
    resume: [
      { interruptId: "client_tool_call-1", status: "resolved" as const },
    ],
  };
  const answerAgain = {
    messageId: toSafeId<"chatMessage">("answered"),
    output: { answers: [] },
    toolCallId: "call-1",
  };
  const sends = {
    message: { kind: "new", message: user, requestBody: {}, run },
    edit: {
      kind: "new",
      message: user,
      requestBody: { turnIntent: CHAT_TURN_INTENT.edit },
      run,
    },
    regenerate: {
      kind: "new",
      message: user,
      requestBody: { turnIntent: CHAT_TURN_INTENT.regenerate },
      run,
    },
    answerAgain: {
      kind: "answered-again",
      message: assistant,
      requestBody: { answerAgain, turnIntent: CHAT_TURN_INTENT.answerAgain },
      run,
    },
    answer: {
      kind: "resumed",
      message: assistant,
      requestBody: {},
      run: { ...run, ...resume },
    },
    answerWithoutInterrupts: {
      kind: "resumed",
      message: assistant,
      requestBody: {},
      run,
    },
  } as const;
  // A composer with a Run on choice, a surface without one, and the studio.
  const surface: fc.Arbitrary<ChatSurfaceContext> = fc.oneof(
    place.map((picked) => ({ getRunTarget: () => picked })),
    fc.constant(CLOUD_CHAT_SURFACE),
    place.map((thread) => studioAt(thread)),
  );
  assertProperty(
    "every turn names a place: a new one the place shown, one that starts from an answer no higher level",
    fc.property(
      fc.constantFrom(...Object.values(sends)),
      surface,
      fc.option(place, { nil: undefined }),
      place,
      level,
      (send, context, snapshot, turn, ceiling) => {
        const picked = context.getRunTarget();
        const { runTarget } = buildSendRequestBody({
          answers: { ceiling, turn },
          context,
          key: { scope: "global", threadId },
          messages: [send.message],
          requestBody: {
            ...send.requestBody,
            ...(snapshot === undefined ? {} : { runTarget: snapshot }),
          },
          run: send.run,
        });
        // What the composer snapshot for the send, else what it shows.
        const shown = snapshot ?? picked;
        if (
          send.kind === "new" ||
          (send.kind === "answered-again" && shown.kind === "local")
        ) {
          expect(runTarget).toEqual(shown);
          return;
        }
        expect(runTarget?.kind).toBe("cloud");
        const limits = [turn.approvals, ceiling];
        const chosen = send.kind === "answered-again" ? shown : picked;
        if (chosen.kind === "cloud") {
          limits.push(chosen.approvals);
        }
        for (const limit of limits) {
          expect(
            runTarget !== undefined &&
              isApprovalModeWithin(runTarget.approvals, limit),
          ).toBe(true);
        }
      },
    ),
  );
});
