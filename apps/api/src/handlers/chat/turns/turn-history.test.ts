import { describe, expect, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";

import { createChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { prepareTurnHistory } from "@/api/handlers/chat/turns/turn-history";
import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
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

const statesOf = (message: ChatMessage | undefined) =>
  message?.parts.flatMap((part) =>
    part.type === "tool-call" ? [part.state] : [],
  );

describe("a turn's history", () => {
  test("sends a provider no unanswered call, and keeps each in the answer the run goes on with", async () => {
    const earlier = answer("msg_earlier");
    const continued = answer("msg_continued");
    const { forProvider, forRun } = (
      await prepareTurnHistory({
        boundary: createChatThirdPartyBoundary({
          anonymizationScopeId: "turn-history",
          organizationId: toSafeId<"organization">(
            "2f9c61d8-7b05-4e3a-a4d6-90be73f1c528",
          ),
          scopedDb: createScopedDbMock({}).scopedDb,
          sendMode: CHAT_SEND_MODE.rawOverride,
          threadRestorations: [],
        }),
        continuedMessageId: continued.id,
        messages: [earlier, continued],
        withheldMatterIds: [],
      })
    ).unwrap();

    const sent = Object.keys(IS_SENT)
      .filter(isToolCallState)
      .filter((state) => IS_SENT[state]);
    expect(forProvider.map(statesOf)).toEqual([sent, sent]);
    expect(forRun.map(statesOf)).toEqual([sent, statesOf(continued)]);
  });
});
