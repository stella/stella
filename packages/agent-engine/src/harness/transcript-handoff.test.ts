import type { ModelMessage } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { CHAT_LOCAL_RUN_STEER_TOOL } from "@stll/api-contract/chat-run-target";
import { assertProperty } from "@stll/property-testing";

import { buildTurnParts, buildTurnPrompt } from "./transcript-handoff";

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

  test("history stays within budget, keeps the newest turn and the request", () => {
    assertProperty(
      "history stays within budget, keeps the newest turn and the request",
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 30_000 }), {
          minLength: 1,
          maxLength: 30,
        }),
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
          expect(text).toContain(`turn ${texts.length - 1}: `);
        },
      ),
      { numRuns: 40 },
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
