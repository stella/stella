import { describe, expect, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";

import {
  CHAT_HISTORY_FILE_WEIGHT,
  compactChatMessages,
  historyWithoutSummary,
} from "@/api/handlers/chat/compaction";
import { applyChatCompactionCheckpoint } from "@/api/handlers/chat/persistent-compaction";
import { createChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { prepareTurnHistory } from "@/api/handlers/chat/turns/turn-history";
import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { EMPTY_SUMMARY } from "@/api/tests/helpers/chat-compaction-checkpoint";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

type ToolCallState = Extract<ChatPart, { type: "tool-call" }>["state"];

/** Whether a provider is sent a call that stands so. */
const IS_SENT = {
  "approval-requested": false,
  "approval-responded": true,
  "awaiting-input": false,
  complete: true,
  error: true,
  "input-complete": true,
  "input-streaming": false,
} as const satisfies Record<ToolCallState, boolean>;

const isToolCallState = (state: string): state is ToolCallState =>
  Object.hasOwn(IS_SENT, state);

const answer = (id: string): ChatMessage => ({
  id,
  parts: Object.keys(IS_SENT)
    .filter(isToolCallState)
    .map((state) => ({
      arguments: "{}",
      id: `call-${state}`,
      name: "web_search",
      state,
      type: "tool-call",
    })),
  role: "assistant",
});

const historyOf = async (messages: ChatMessage[], continuedMessageId: string) =>
  (
    await prepareTurnHistory({
      tools: {},
      boundary: createChatThirdPartyBoundary({
        anonymizationScopeId: "turn-history",
        organizationId: toSafeId<"organization">(
          "2f9c61d8-7b05-4e3a-a4d6-90be73f1c528",
        ),
        scopedDb: createScopedDbMock({}).scopedDb,
        sendMode: CHAT_SEND_MODE.rawOverride,
        placeholderStore: { type: "none" },
        threadRestorations: [],
      }),
      continuedMessageId,
      messages,
      withheldMatterIds: [],
    })
  ).unwrap();

const statesOf = (message: ChatMessage | undefined) =>
  message?.parts.flatMap((part) =>
    part.type === "tool-call" ? [part.state] : [],
  );

describe("a turn's history", () => {
  test("sends a provider no unanswered call, and keeps each in the answer the run goes on with", async () => {
    const earlier = answer("msg_earlier");
    const continued = answer("msg_continued");
    const { forProvider, forRun } = await historyOf(
      [earlier, continued],
      continued.id,
    );

    const sent = Object.keys(IS_SENT)
      .filter(isToolCallState)
      .filter((state) => IS_SENT[state]);
    expect(forProvider.map(statesOf)).toEqual([sent, sent]);
    expect(forRun.map(statesOf)).toEqual([sent, statesOf(continued)]);
  });

  test.each([
    {
      kept: "summarized",
      shorten: async (messages: ChatMessage[]) =>
        await compactChatMessages({
          messages,
          preserveTokens: 0,
          summarizeTranscript: async () =>
            await Promise.resolve("## Goal\nThe NDA is being deleted."),
          triggerTokens: 0,
        }),
    },
    {
      kept: "trimmed because no summary came",
      shorten: async (messages: ChatMessage[]) =>
        await compactChatMessages({
          messages,
          preserveTokens: 0,
          summarizeTranscript: async () => await Promise.resolve(""),
          triggerTokens: 0,
        }),
    },
    {
      kept: "trimmed because no model may summarize",
      shorten: async (messages: ChatMessage[]) =>
        await Promise.resolve(
          historyWithoutSummary({
            fileWeight: CHAT_HISTORY_FILE_WEIGHT.inline,
            messages,
            triggerTokens: 0,
          }),
        ),
    },
  ])(
    "holds the answer the run goes on with, whole, when the rest is $kept",
    async ({ shorten }) => {
      const continued = answer("msg_continued");
      // The checkpoint was written while the answer waited on its member.
      const summarized = applyChatCompactionCheckpoint({
        checkpoint: {
          deltaCursor: null,
          firstKeptMessageId: toSafeId<"chatMessage">("msg_question"),
          id: toSafeId<"chatThreadCompaction">(
            "5d0c8f3a-41b7-4b6e-8c92-e7a3190fd264",
          ),
          summarizedMessageCount: 1,
          summary: EMPTY_SUMMARY,
          summaryMarkdown: "## Goal\nDelete the stale NDA.",
          totalSummarizedMessageCount: 1,
        },
        messages: [
          answer("msg_earlier"),
          {
            id: "msg_question",
            parts: [{ content: "Delete the NDA", type: "text" }],
            role: "user",
          },
          continued,
        ],
      });
      const { messages } = await shorten(summarized);

      expect(messages).not.toEqual(summarized);
      expect((await historyOf(messages, continued.id)).forRun.at(-1)).toEqual(
        continued,
      );
    },
  );
});
