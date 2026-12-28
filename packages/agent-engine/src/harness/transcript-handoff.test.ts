import type { ModelMessage } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_LOCAL_RUN_STEER_TOOL } from "@stll/api-contract/chat-run-target";
import { assertProperty } from "@stll/property-testing";

import {
  boundHarnessTranscript,
  buildTurnParts,
  buildTurnPrompt,
} from "./transcript-handoff";

const user = (content: string): ModelMessage => ({ role: "user", content });

const prompt = (
  transcript: readonly ModelMessage[],
  mode: "resumed" | "standalone",
) => {
  const built = buildTurnPrompt({ transcript, mode });
  if (Result.isError(built)) {
    throw built.error;
  }
  return built.value;
};

describe("turn prompt from the portable transcript", () => {
  const transcript: ModelMessage[] = [
    user("Summarise the lease."),
    {
      role: "assistant",
      content: "The lease runs five years.",
      thinking: [{ content: "private chain of thought" }],
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: {
            name: "mcp__stella__read_document",
            arguments: '{"id":"doc-1"}',
          },
        },
      ],
    },
    { role: "tool", toolCallId: "c1", content: '{"title":"Lease"}' },
    {
      role: "user",
      content: [
        { type: "text", content: "And the notice period?" },
        {
          type: "image",
          source: { type: "url", value: "https://example.test/scan.png" },
        },
      ],
    },
  ];

  test("a resumed session gets only the new user message", () => {
    expect(prompt(transcript, "resumed")).toBe(
      "And the notice period?\n[image attachment not carried over]",
    );
  });

  test("the history and the member's request come apart, the request as they wrote it", () => {
    const parts = (mode: "resumed" | "standalone") => {
      const built = buildTurnParts({ transcript, mode });
      if (Result.isError(built)) {
        throw built.error;
      }
      return built.value;
    };
    const request =
      "And the notice period?\n[image attachment not carried over]";
    const standalone = parts("standalone");
    expect(standalone.request).toBe(request);
    expect(standalone.history).toContain("User: Summarise the lease.");
    expect(standalone.history).not.toContain("And the notice period?");
    expect(parts("resumed")).toEqual({ history: null, request });
    // A first message has no history to hand over.
    expect(
      buildTurnParts({ transcript: [user("Hello.")], mode: "standalone" }),
    ).toEqual(Result.ok({ history: null, request: "Hello." }));
  });

  test("a standalone session carries the history, without provider reasoning", () => {
    const text = prompt(transcript, "standalone");
    expect(text).toContain("User: Summarise the lease.");
    expect(text).toContain("The lease runs five years.");
    expect(text).toContain('[tool mcp__stella__read_document {"id":"doc-1"}]');
    expect(text).toContain('[tool result {"title":"Lease"}]');
    expect(text).not.toContain("private chain of thought");
    expect(text).toEndWith(
      "Current request:\nAnd the notice period?\n[image attachment not carried over]",
    );
  });

  test("a message the member steered an answer with reads as theirs, after what the agent had done", () => {
    const steered: ModelMessage[] = [
      user("Summarise the lease."),
      {
        role: "assistant",
        content: "Reading the lease.",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "command_execution", arguments: '{"cmd":"ls"}' },
          },
          {
            id: "steer_1",
            type: "function",
            function: {
              name: CHAT_LOCAL_RUN_STEER_TOOL,
              arguments: JSON.stringify({ text: "Include the annex." }),
            },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "lease.docx annex.docx" },
      {
        role: "tool",
        toolCallId: "steer_1",
        content: '{"status":"delivered"}',
      },
      { role: "assistant", content: "The annex extends the term." },
      user("And the deposit?"),
    ];
    const text = prompt(steered, "standalone");
    expect(text).toContain(
      [
        'Assistant: Reading the lease.\n[tool command_execution {"cmd":"ls"}]',
        "User: Include the annex.",
        "[tool result lease.docx annex.docx]",
        "Assistant: The annex extends the term.",
      ].join("\n\n"),
    );
    expect(text).not.toContain(CHAT_LOCAL_RUN_STEER_TOOL);
    expect(text).not.toContain("delivered");
  });

  test("a steered message keeps its place among the calls around it", () => {
    const steered: ModelMessage[] = [
      user("Summarise the lease."),
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "command_execution", arguments: '{"cmd":"ls"}' },
          },
          {
            id: "steer_1",
            type: "function",
            function: {
              name: CHAT_LOCAL_RUN_STEER_TOOL,
              arguments: JSON.stringify({ text: "Only the annex." }),
            },
          },
          {
            id: "c2",
            type: "function",
            function: {
              name: "command_execution",
              arguments: '{"cmd":"cat annex.docx"}',
            },
          },
        ],
      },
      user("And the deposit?"),
    ];
    expect(prompt(steered, "standalone")).toContain(
      [
        'Assistant: [tool command_execution {"cmd":"ls"}]',
        "User: Only the annex.",
        'Assistant: [tool command_execution {"cmd":"cat annex.docx"}]',
      ].join("\n\n"),
    );
  });

  test("a transcript that does not end with user text is refused", () => {
    const refused: ModelMessage[][] = [
      [],
      [{ role: "assistant", content: "hi" }],
      [user("   ")],
      [{ role: "user", content: null }],
      [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "url", value: "https://example.test/scan.png" },
            },
          ],
        },
      ],
    ];
    for (const bad of refused) {
      const built = buildTurnPrompt({ transcript: bad, mode: "standalone" });
      expect(Result.isError(built) && built.error.reason).toBe(
        "invalid_transcript",
      );
    }
  });

  test("history stays within budget, keeps the newest turn and the request", async () => {
    await assertProperty(
      "history stays within budget, keeps the newest turn and the request",
      fc.property(
        // A repeated passage: drawing each character of a long turn is slow.
        fc.array(
          fc
            .tuple(
              fc.string({ minLength: 1, maxLength: 60 }),
              fc.integer({ min: 1, max: 30_000 }),
            )
            .map(([passage, length]) =>
              passage
                .repeat(Math.ceil(length / passage.length))
                .slice(0, length),
            ),
          { minLength: 1, maxLength: 30 },
        ),
        (texts) => {
          const history = texts.map((text, index): ModelMessage => ({
            role: index % 2 === 0 ? "user" : "assistant",
            content: `turn ${index}: ${text}`,
          }));
          const request = "Final question?";
          const text = prompt([...history, user(request)], "standalone");
          expect(new TextEncoder().encode(text).byteLength).toBeLessThan(
            64 * 1024 + 256,
          );
          expect(text).toEndWith(`Current request:\n${request}`);
          // No turn holds a line break, so no block holds more than one turn.
          const longest = Math.max(
            ...text
              .split("\n\n")
              .map((block) => new TextEncoder().encode(block).byteLength),
          );
          expect(longest).toBeLessThanOrEqual(
            16 * 1024 + " [truncated]".length,
          );
          // A turn's text is trimmed; its first words show it was kept.
          const newest = `turn ${texts.length - 1}: ${texts.at(-1) ?? ""}`;
          expect(text).toContain(newest.slice(0, 64).trim());
        },
      ),
      { numRuns: 40, examples: [[[" "]]] },
    );
  });

  test("the history budget counts separators and the omission marker", () => {
    // Many short turns: their separators alone would pass the budget.
    const history = Array.from({ length: 20_000 }, () => user("x"));
    const text = prompt([...history, user("Final question?")], "standalone");
    const rendered = text
      .replace(/^The conversation so far:\n\n/u, "")
      .replace(/\n\nCurrent request:\nFinal question\?$/u, "");
    expect(rendered).toStartWith("[earlier messages omitted]\n\n");
    expect(new TextEncoder().encode(rendered).byteLength).toBeLessThanOrEqual(
      64 * 1024,
    );
  });

  test("truncation keeps a U+FFFD that was in the text and drops a split character", () => {
    const toolResult = (content: string) =>
      prompt(
        [{ role: "tool", toolCallId: "c1", content }, user("Next?")],
        "standalone",
      );
    // U+FFFD is three bytes: the cut falls right after it.
    const genuine = `${"a".repeat(2045)}�tail`;
    expect(toolResult(genuine)).toContain(
      `[tool result ${"a".repeat(2045)}� [truncated]]`,
    );
    // "č" is two bytes: the cut falls between them.
    const split = `${"a".repeat(2047)}čtail`;
    expect(toolResult(split)).toContain(
      `[tool result ${"a".repeat(2047)} [truncated]]`,
    );
  });
});

describe("bounded transcript selection for wire admission", () => {
  const serializedBytes = (messages: readonly ModelMessage[]) =>
    new TextEncoder().encode(JSON.stringify(messages)).byteLength;

  test("bounded transcript keeps latest request intact, respects count and byte budgets, preserves complete turns, and is idempotent", async () => {
    await assertProperty(
      "bounded transcript keeps latest request intact, respects count and byte budgets, preserves complete turns, and is idempotent",
      fc.property(
        fc.array(
          fc.record({
            userText: fc.string({ minLength: 1, maxLength: 600 }),
            assistantText: fc.string({ minLength: 1, maxLength: 600 }),
            toolResult: fc.string({ minLength: 0, maxLength: 4000 }),
            withThinking: fc.boolean(),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 400, max: 20_000 }),
        (turns, maxMessages, maxBytes) => {
          const history: ModelMessage[] = [];
          for (const [index, turn] of turns.entries()) {
            const callId = `call_${index}`;
            history.push(user(`U${index}: ${turn.userText}`));
            history.push({
              role: "assistant",
              content: `A${index}: ${turn.assistantText}`,
              ...(turn.withThinking
                ? { thinking: [{ content: `secret-thinking-${index}` }] }
                : {}),
              ...(turn.toolResult.length > 0
                ? {
                    toolCalls: [
                      {
                        id: callId,
                        type: "function",
                        function: {
                          name: "mcp__stella__read_document",
                          arguments: JSON.stringify({ id: `doc-${index}` }),
                        },
                      },
                    ],
                  }
                : {}),
            });
            if (turn.toolResult.length > 0) {
              history.push({
                role: "tool",
                toolCallId: callId,
                content: turn.toolResult,
              });
            }
          }
          const latest = user("Latest question about § 2201?");
          const messages = [...history, latest];
          const fits = (candidate: readonly ModelMessage[]) =>
            serializedBytes(candidate) <= maxBytes;

          const first = boundHarnessTranscript({
            messages,
            maxMessages,
            fits,
          });
          const second = boundHarnessTranscript({
            messages,
            maxMessages,
            fits,
          });
          // Determinism.
          expect(first).toEqual(second);
          // Latest request is always preserved intact at the end.
          expect(first.messages.at(-1)).toEqual(latest);

          if (fits([latest])) {
            expect(first.messages.length).toBeLessThanOrEqual(maxMessages);
            expect(fits(first.messages)).toBe(true);
            // Idempotence when the latest request fits.
            const rebounded = boundHarnessTranscript({
              messages: first.messages,
              maxMessages,
              fits,
            });
            expect(rebounded).toEqual({
              messages: first.messages,
              trimmed: false,
            });
          }

          // No provider reasoning EVER leaks from historical assistant messages
          // (even on the fast path when trimmed is false).
          for (const msg of first.messages.slice(0, -1)) {
            if (msg.role === "assistant") {
              expect("thinking" in msg ? msg.thinking : undefined).toBe(
                undefined,
              );
            }
          }

          // When history was compacted/trimmed, no orphan tool results start
          // the transcript.
          if (first.trimmed && first.messages.length > 1) {
            expect(first.messages[0]?.role).toBe("user");
          }

          // Monotonicity: a strictly larger byte budget never retains fewer messages.
          const largerBudget = boundHarnessTranscript({
            messages,
            maxMessages,
            fits: (candidate) => serializedBytes(candidate) <= maxBytes + 4096,
          });
          expect(largerBudget.messages.length).toBeGreaterThanOrEqual(
            first.messages.length,
          );
        },
      ),
      { numRuns: 50 },
    );
  });

  test("bounded transcript compacts oversized tool payloads and media attachments before dropping turns", () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", content: "Check the scanned exhibit." },
          {
            type: "image",
            source: {
              type: "data",
              value: `data:image/png;base64,${"A".repeat(25_000)}`,
              mimeType: "image/png",
            },
          },
        ],
      },
      {
        role: "assistant",
        content: "Reading exhibit.",
        thinking: [{ content: "private reasoning" }],
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "mcp__stella__read_document",
              arguments: JSON.stringify({ payload: "x".repeat(10_000) }),
            },
          },
          {
            id: "steer_1",
            type: "function",
            function: {
              name: CHAT_LOCAL_RUN_STEER_TOOL,
              arguments: JSON.stringify({ text: "Focus on clause 4." }),
            },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "y".repeat(20_000) },
      {
        role: "tool",
        toolCallId: "steer_1",
        content: '{"status":"delivered"}',
      },
      user("What did clause 4 say?"),
    ];
    const bounded = boundHarnessTranscript({
      messages,
      maxMessages: 100,
      fits: (candidate) => serializedBytes(candidate) <= 10_000,
    });
    expect(bounded.trimmed).toBe(true);
    // All turns survive because compacting media + tool payload brought it under budget.
    expect(bounded.messages.length).toBe(4); // steer receipt dropped
    expect(bounded.messages.at(-1)).toEqual(user("What did clause 4 say?"));
    const rendered = prompt(bounded.messages, "standalone");
    expect(rendered).toContain("User: Focus on clause 4.");
    expect(rendered).toContain("[image attachment not carried over]");
    expect(rendered).not.toContain("private reasoning");
  });

  test("bounded transcript drops oldest complete turns when message count exceeds limit", () => {
    const history: ModelMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      history.push(user(`Turn ${i}`));
      history.push({ role: "assistant", content: `Answer ${i}` });
    }
    const latest = user("Current question");
    const bounded = boundHarnessTranscript({
      messages: [...history, latest],
      maxMessages: 5,
    });
    expect(bounded.trimmed).toBe(true);
    // 2 complete historical turns (4 messages) + latest = 5 messages.
    expect(bounded.messages).toEqual([
      user("Turn 4"),
      { role: "assistant", content: "Answer 4" },
      user("Turn 5"),
      { role: "assistant", content: "Answer 5" },
      latest,
    ]);
  });

  test("bounded transcript strips duplicate structuredOutput and orphan tool results uniformly on both small and tight budgets", () => {
    const messages: ModelMessage[] = [
      { role: "tool", toolCallId: "leading_orphan", content: "orphan 1" },
      user("Summarize the judgment."),
      {
        role: "assistant",
        content: "Short summary.",
        thinking: [{ content: "hidden chain of thought" }],
        metadata: { internalUiFlag: true },
        structuredOutput: {
          type: "structured-output",
          status: "complete",
          raw: "x".repeat(50_000),
          data: { huge: "y".repeat(50_000) },
        },
        toolCalls: [
          {
            id: "valid_call_1",
            type: "function",
            function: { name: "mcp__stella__read_document", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "valid_call_1", content: "matched result" },
      { role: "tool", toolCallId: "interior_orphan", content: "orphan 2" },
      user("Follow-up question?"),
    ];

    const generous = boundHarnessTranscript({
      messages,
      maxMessages: 100,
      fits: () => true,
    });
    const tight = boundHarnessTranscript({
      messages,
      maxMessages: 100,
      fits: (candidate) => serializedBytes(candidate) <= 4000,
    });

    // Both budgets produce identical portable sanitization and referential integrity.
    expect(generous.trimmed).toBe(false);
    expect(tight.trimmed).toBe(false);
    expect(generous.messages).toEqual(tight.messages);
    expect(generous.messages).toHaveLength(4);
    expect(generous.messages.at(-1)).toEqual(user("Follow-up question?"));

    const assistant = generous.messages[1];
    expect(assistant?.role).toBe("assistant");
    expect(assistant !== undefined && "structuredOutput" in assistant).toBe(
      false,
    );
    expect(assistant !== undefined && "thinking" in assistant).toBe(false);
    expect(assistant !== undefined && "metadata" in assistant).toBe(false);

    // Only the matched tool result survives; both leading and interior orphans are dropped.
    const toolMessages = generous.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toEqual([
      {
        role: "tool",
        toolCallId: "valid_call_1",
        content: "matched result",
      },
    ]);
  });
});
