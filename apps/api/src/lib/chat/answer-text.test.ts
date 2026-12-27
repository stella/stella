import type { ModelMessage } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import { withoutBlankAnswerText } from "@/api/lib/chat/answer-text";

const CALL = {
  function: { arguments: "{}", name: "list_templates" },
  id: "call",
  type: "function",
} as const;

const answer = (message: Partial<ModelMessage>): ModelMessage => ({
  content: null,
  role: "assistant",
  ...message,
});

describe("an answer sent without its blank texts", () => {
  test("keeps every other text as the model wrote it", () => {
    const messages: ModelMessage[] = [
      { content: "\n", role: "user" },
      { content: " ", role: "tool", toolCallId: "call" },
      answer({ content: "\n\nI will look.\n", toolCalls: [CALL] }),
    ];
    expect(withoutBlankAnswerText(messages)).toBe(messages);
  });

  test("keeps the call a blank text stood beside", () => {
    expect(
      withoutBlankAnswerText([answer({ content: "\n\n", toolCalls: [CALL] })]),
    ).toEqual([answer({ toolCalls: [CALL] })]);
  });

  test("leaves out an answer that was only blank", () => {
    expect(withoutBlankAnswerText([answer({ content: "\n\n" })])).toEqual([]);
  });

  test("names no order once the blocks left stand in the default one", () => {
    expect(
      withoutBlankAnswerText([
        answer({
          blockOrder: [
            { length: 12, type: "text" },
            { id: "call", type: "tool-call" },
            { length: 2, type: "text" },
          ],
          content: "I will look.\n\n",
          toolCalls: [CALL],
        }),
      ]),
    ).toEqual([answer({ content: "I will look.", toolCalls: [CALL] })]);
  });

  test("keeps the order of the blocks that remain", () => {
    const thinking = [{ content: "Which one?" }];
    expect(
      withoutBlankAnswerText([
        answer({
          blockOrder: [
            { length: 2, type: "text" },
            { index: 0, type: "thinking" },
            { id: "call", type: "tool-call" },
            { length: 5, type: "text" },
          ],
          content: "\n\nDone.",
          thinking,
          toolCalls: [CALL],
        }),
      ]),
    ).toEqual([
      answer({
        blockOrder: [
          { index: 0, type: "thinking" },
          { id: "call", type: "tool-call" },
          { length: 5, type: "text" },
        ],
        content: "Done.",
        thinking,
        toolCalls: [CALL],
      }),
    ]);
  });
});
