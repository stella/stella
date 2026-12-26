import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH } from "./chat-local-run-step-output";
import {
  CHAT_LOCAL_RUN_BROWSER_ACTIONS,
  CHAT_LOCAL_RUN_NEEDS_MEMBER,
  CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY,
  CHAT_LOCAL_RUN_TOOL_LIMITS,
  CHAT_LOCAL_RUN_TOOL_NAMES,
  CHAT_LOCAL_RUN_TOOL_STATUSES,
  chatLocalRunApprovalMessage,
  chatLocalRunParentCallId,
  chatLocalRunShownText,
  parseChatLocalRunToolCall,
  shownChatLocalRunToolResult,
} from "./chat-local-run-tool";

const text = fc.string({ unit: "binary", maxLength: 700 });

describe("what a local run's native step shows", () => {
  test("shown text is one line within its limit, and showing it again changes nothing", async () => {
    await assertProperty(
      "shown text is one line within its limit, and showing it again changes nothing",
      fc.property(text, fc.integer({ min: 2, max: 600 }), (raw, limit) => {
        const shown = chatLocalRunShownText(raw, limit);
        expect(shown.length).toBeLessThanOrEqual(limit);
        expect(shown).not.toMatch(/[\n\r\u2028\u2029]/u);
        expect(chatLocalRunShownText(shown, limit)).toBe(shown);
        // Nothing is shown that was not in the line it came from.
        const kept = shown.endsWith("…") ? shown.slice(0, -1) : shown;
        expect(raw.trimStart().startsWith(kept)).toBe(true);
      }),
    );
  });

  test("a heredoc shows the line that runs it, never the text it writes", () => {
    const call = parseChatLocalRunToolCall(
      CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution,
      {
        command: "cat > notes.md <<'EOF'\nPrivate settlement terms\nEOF",
      },
    );
    expect(call?.input).toEqual({ command: "cat > notes.md <<'EOF'…" });
  });

  test("a cut never leaves half of a character", () => {
    const shown = chatLocalRunShownText(`${"a".repeat(8)}😀😀`, 10);
    expect(shown).toBe(`${"a".repeat(8)}…`);
  });

  test("a call keeps only its schema's fields, and parsing what it kept gives the same call", async () => {
    const extra = fc.dictionary(
      fc.constantFrom(
        "output",
        "content",
        "diff",
        "old_string",
        "prompt",
        "report",
        "messages",
        // Where a step named its subagent before the link moved beside it.
        "parentCallId",
      ),
      fc.string(),
    );
    const calls = fc.oneof(
      fc.record({
        name: fc.constant(CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution),
        input: fc.record({ command: text }),
      }),
      fc.record({
        name: fc.constant(CHAT_LOCAL_RUN_TOOL_NAMES.webSearch),
        input: fc.record({ query: text }),
      }),
      fc.record({
        name: fc.constant(CHAT_LOCAL_RUN_TOOL_NAMES.unsupportedItem),
        input: fc.record({ itemType: text }),
      }),
      fc.record({
        name: fc.constant(CHAT_LOCAL_RUN_TOOL_NAMES.fileChange),
        input: fc.record({
          changes: fc.array(
            fc.oneof(
              fc.record({
                path: text,
                kind: fc.constantFrom("add", "delete", "update"),
              }),
              fc.record({
                path: text,
                kind: fc.constant("move"),
                movedTo: text,
              }),
            ),
            { maxLength: 80 },
          ),
        }),
      }),
      fc.record({
        name: fc.constant(CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool),
        input: fc.record({
          tool: text,
          detail: fc.oneof(
            fc.record({ kind: fc.constant("read"), path: text }),
            fc.record({ kind: fc.constant("image"), path: text }),
            fc.record({ kind: fc.constant("search"), pattern: text }),
            fc.record({ kind: fc.constant("fetch"), url: text }),
            fc.record(
              {
                kind: fc.constant("subagent"),
                description: text,
                agentType: text,
              },
              { requiredKeys: ["kind", "description"] },
            ),
            fc.record({
              kind: fc.constant("plan"),
              items: fc.array(text, { maxLength: 80 }),
            }),
          ),
        }),
      }),
    );
    await assertProperty(
      "a call keeps only its schema's fields, and parsing what it kept gives the same call",
      fc.property(calls, extra, (call, added) => {
        const parsed = parseChatLocalRunToolCall(call.name, {
          ...call.input,
          ...added,
        });
        if (parsed === null) {
          throw new Error("a well-formed call did not parse");
        }
        for (const key of Object.keys(added)) {
          expect(Object.keys(parsed.input)).not.toContain(key);
        }
        expect(Object.keys(parsed.input).toSorted()).toEqual(
          Object.keys(call.input).toSorted(),
        );
        if (
          parsed.name === CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool &&
          parsed.input.detail?.kind === "subagent"
        ) {
          expect(parsed.input.detail.description.length).toBeLessThanOrEqual(
            CHAT_LOCAL_RUN_TOOL_LIMITS.description,
          );
          expect(
            (parsed.input.detail.agentType ?? "").length,
          ).toBeLessThanOrEqual(CHAT_LOCAL_RUN_TOOL_LIMITS.name);
        }
        if (
          parsed.name === CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool &&
          parsed.input.detail?.kind === "image"
        ) {
          expect(parsed.input.detail.path.length).toBeLessThanOrEqual(
            CHAT_LOCAL_RUN_TOOL_LIMITS.path,
          );
        }
        expect(parseChatLocalRunToolCall(parsed.name, parsed.input)).toEqual(
          parsed,
        );
        if (parsed.name === CHAT_LOCAL_RUN_TOOL_NAMES.fileChange) {
          expect(parsed.input.changes.length).toBeLessThanOrEqual(
            CHAT_LOCAL_RUN_TOOL_LIMITS.files,
          );
          for (const change of parsed.input.changes) {
            // Only a move names a second path, and it always does.
            expect("movedTo" in change).toBe(change.kind === "move");
            if (change.kind === "move") {
              expect(change.movedTo.length).toBeLessThanOrEqual(
                CHAT_LOCAL_RUN_TOOL_LIMITS.path,
              );
            }
          }
        }
        if (parsed.name === CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution) {
          expect(parsed.input.command.length).toBeLessThanOrEqual(
            CHAT_LOCAL_RUN_TOOL_LIMITS.command,
          );
        }
      }),
    );
  });

  test("a move names both of its paths or is no change, and no other kind names a second one", async () => {
    await assertProperty(
      "a move names both of its paths or is no change, and no other kind names a second one",
      fc.property(
        fc.constantFrom("add", "delete", "update", "move"),
        fc.stringMatching(/^[a-z]{1,12}$/u),
        fc.option(fc.stringMatching(/^[a-z]{1,12}$/u), { nil: undefined }),
        (kind, path, movedTo) => {
          const input = {
            changes: [
              { path, kind, ...(movedTo === undefined ? {} : { movedTo }) },
            ],
          };
          const parsed = parseChatLocalRunToolCall(
            CHAT_LOCAL_RUN_TOOL_NAMES.fileChange,
            input,
          );
          if (kind !== "move") {
            // A stray second path is dropped, the change kept.
            expect(parsed?.input).toEqual({ changes: [{ path, kind }] });
          } else if (movedTo === undefined) {
            expect(parsed).toBeNull();
          } else {
            expect(parsed?.input).toEqual({
              changes: [{ path, kind, movedTo }],
            });
          }
        },
      ),
    );
  });

  test("a native tool whose detail does not parse keeps its name, and anything else keeps nothing", () => {
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool, {
        tool: "Read",
        detail: { kind: "read", path: 42, content: "Private text" },
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
      input: { tool: "Read" },
    });
    // A subagent's step keeps the few words of its task, never its prompt.
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool, {
        tool: "Agent",
        detail: {
          kind: "subagent",
          description: "Check the lease",
          agentType: "Explore",
          prompt: "Private text",
        },
      })?.input,
    ).toEqual({
      tool: "Agent",
      detail: {
        kind: "subagent",
        description: "Check the lease",
        agentType: "Explore",
      },
    });
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution, {
        output: "Private text",
      }),
    ).toBeNull();
  });

  test("a call names the subagent step that made it whole or not at all", async () => {
    await assertProperty(
      "a call names the subagent step that made it whole or not at all",
      fc.property(
        fc.oneof(
          fc.string({ minLength: 1, maxLength: 40 }),
          fc.constant(""),
          fc.string({
            minLength: CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH + 1,
            maxLength: CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH + 40,
          }),
          fc.anything(),
        ),
        (reported) => {
          const named = chatLocalRunParentCallId({
            [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: reported,
          });
          const namesStep =
            typeof reported === "string" &&
            reported !== "" &&
            reported.length <= CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH;
          // An id is never cut: it names its step, or the call names none.
          expect(named).toBe(namesStep ? reported : null);
        },
      ),
    );
    for (const metadata of [undefined, null, "call", {}, { parent: "call" }]) {
      expect(chatLocalRunParentCallId(metadata)).toBeNull();
    }
  });

  test("a native step's result keeps how it ended and never what it produced", async () => {
    await assertProperty(
      "a native step's result keeps how it ended and never what it produced",
      fc.property(
        fc.constantFrom(...Object.values(CHAT_LOCAL_RUN_TOOL_NAMES)),
        fc.constantFrom(...CHAT_LOCAL_RUN_TOOL_STATUSES),
        fc.option(fc.integer({ min: -255, max: 255 }), { nil: undefined }),
        text,
        fc.boolean(),
        (name, status, exitCode, produced, failed) => {
          const reported = JSON.stringify({
            status,
            ...(exitCode === undefined ? {} : { exit_code: exitCode }),
            changes: [{ path: "a.md", kind: "update", diff: produced }],
            aggregated_output: produced,
            content: produced,
          });
          const shown = shownChatLocalRunToolResult(name, reported, failed);
          const kept: unknown = JSON.parse(shown);
          expect(kept).toMatchObject({ status });
          expect(Object.keys(kept ?? {})).not.toContain("aggregated_output");
          expect(Object.keys(kept ?? {})).not.toContain("content");
          expect(shown).not.toContain("diff");
          expect(shownChatLocalRunToolResult(name, shown, failed)).toBe(shown);
        },
      ),
    );
  });

  test("a result that is not the step's keeps only whether it failed", () => {
    for (const content of ["1→Private settlement terms", '{"status":"done"}']) {
      expect(
        shownChatLocalRunToolResult(
          CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
          content,
          true,
        ),
      ).toBe(JSON.stringify({ status: "failed" }));
    }
    expect(
      shownChatLocalRunToolResult(
        CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution,
        JSON.stringify({ aggregated_output: "Private", status: "completed" }),
        false,
      ),
    ).toBe(JSON.stringify({ status: "completed" }));
  });

  test("an approval names a command by its shown line, and anything else by a shown reason or its tool", () => {
    expect(
      chatLocalRunApprovalMessage({
        toolName: CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution,
        input: { command: "cat > notes.md <<'EOF'\nPrivate terms\nEOF" },
        reason: "Private terms",
      }),
    ).toBe("cat > notes.md <<'EOF'…");
    expect(
      chatLocalRunApprovalMessage({
        toolName: CHAT_LOCAL_RUN_TOOL_NAMES.fileChange,
        input: { changes: [] },
        reason: "Edits notes\nPrivate terms",
      }),
    ).toBe("Edits notes…");
    expect(
      chatLocalRunApprovalMessage({
        toolName: "mcp__docs__read",
        input: { id: "1" },
        reason: null,
      }),
    ).toBe("Approval required to run mcp__docs__read");
  });
});

describe("a browser step on the member's computer", () => {
  test("keeps the kind of step and the opened address, never the page", () => {
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "open",
        url: "https://fixture-library.test/search",
        snapshot: { text: "Private page text" },
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "open", url: "https://fixture-library.test/search" },
    });
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "type",
        ref: "e:0:1.2",
        text: "Private query",
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "type" },
    });
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "click",
        url: "https://fixture-library.test/private",
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "click" },
    });
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "evaluate",
      }),
    ).toBeNull();
  });

  test("every kind of step is kept by its kind, whatever the agent passed", () => {
    for (const action of CHAT_LOCAL_RUN_BROWSER_ACTIONS) {
      expect(
        parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
          action,
          ref: "E4",
          key: "Enter",
          option: "Private option",
          tabId: 9,
          text: "Private query",
        }),
      ).toEqual({ name: CHAT_LOCAL_RUN_TOOL_NAMES.browser, input: { action } });
    }
  });

  test("a step the member was asked about keeps the question, never the typed text", () => {
    const asked = {
      url: "https://fixture-library.test/search",
      role: "searchbox",
      name: "Search decisions",
    };
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "type",
        asked: { ...asked, text: "Private query" },
        text: "Private query",
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "type", asked },
    });
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "press_key",
        asked: { ...asked, key: "Enter" },
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "press_key", asked: { ...asked, key: "Enter" } },
    });
    const longOption = "x".repeat(CHAT_LOCAL_RUN_TOOL_LIMITS.elementName + 50);
    const select = parseChatLocalRunToolCall(
      CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      { action: "select", asked: { ...asked, option: longOption } },
    );
    expect(select).toMatchObject({ input: { action: "select" } });
    expect(
      select?.name === CHAT_LOCAL_RUN_TOOL_NAMES.browser &&
        "asked" in select.input
        ? select.input.asked?.option?.length
        : null,
    ).toBe(CHAT_LOCAL_RUN_TOOL_LIMITS.elementName);
    // Neither the address an agent's own read passed nor a question that
    // does not parse is kept: the step keeps its kind.
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "press_key",
        asked: { ...asked, key: "F5" },
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "press_key" },
    });
    expect(
      parseChatLocalRunToolCall(CHAT_LOCAL_RUN_TOOL_NAMES.browser, {
        action: "go_back",
        asked,
      }),
    ).toEqual({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.browser,
      input: { action: "go_back" },
    });
  });

  test("a sign-in the member completes is kept as its own status", () => {
    const content = JSON.stringify({
      status: CHAT_LOCAL_RUN_NEEDS_MEMBER,
      message: "This page asks for a sign-in.",
      page: { text: "Private page text" },
    });
    expect(
      shownChatLocalRunToolResult(
        CHAT_LOCAL_RUN_TOOL_NAMES.browser,
        content,
        true,
      ),
    ).toBe(JSON.stringify({ status: CHAT_LOCAL_RUN_NEEDS_MEMBER }));
    expect(
      shownChatLocalRunToolResult(
        CHAT_LOCAL_RUN_TOOL_NAMES.browser,
        JSON.stringify({ text: "Private page text", title: "Library" }),
        false,
      ),
    ).toBe(JSON.stringify({ status: "completed" }));
  });
});
