import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH,
  CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS,
  CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN,
  chatLocalRunApprovalPathsSchema,
  chatLocalRunApprovalScopeSchema,
  type ChatLocalRunKnownApprovalScope,
  fitsLocalRunApproval,
  isLocalRunCommandShortened,
  localRunApprovalListing,
  localRunApprovalPathsView,
} from "./chat-local-run-approval-paths";
import {
  chatLocalRunRequestAskSchema,
  chatLocalRunRequestSchema,
  closedLocalRunRequest,
} from "./chat-local-run-request";

const scopeOf = (
  part: Partial<ChatLocalRunKnownApprovalScope>,
): ChatLocalRunKnownApprovalScope => ({
  type: "known",
  paths: [],
  command: null,
  fields: [],
  grants: [],
  lasting: null,
  ...part,
});

describe("the paths an approval names", () => {
  test("an approval's paths are shown whole or counted", () => {
    assertProperty(
      "an approval's paths are shown whole or counted",
      fc.property(fc.array(fc.string({ minLength: 1 })), (paths) => {
        const first = localRunApprovalPathsView(paths, "first");
        expect(first.shown).toEqual(
          paths.slice(0, CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN),
        );
        expect(first.shown.length + first.more).toBe(paths.length);
        expect(localRunApprovalPathsView(paths, "all")).toEqual({
          shown: paths,
          more: 0,
        });
      }),
    );
  });

  test("what fits on the computer is read back whole; more is refused, never cut", () => {
    const { count, characters } = CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS;
    const most = Array.from({ length: count }, (_, index) => String(index));
    expect(fitsLocalRunApproval(scopeOf({ paths: most }))).toBe(true);
    expect(v.parse(chatLocalRunApprovalPathsSchema, most)).toEqual(most);
    for (const tooMuch of [
      [...most, "one more"],
      ["x".repeat(2 * characters + 1)],
    ]) {
      expect(fitsLocalRunApproval(scopeOf({ paths: tooMuch }))).toBe(false);
      expect(v.is(chatLocalRunApprovalPathsSchema, tooMuch)).toBe(false);
    }
  });
});

describe("all an approval allows", () => {
  const folder = { type: "folder", by: "approve", name: "/a" } as const;

  test("counts its paths and grants together, and its command", () => {
    const { count } = CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS;
    const paths = Array.from({ length: count }, (_, index) => String(index));
    const longest = "x".repeat(CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH);
    const most = scopeOf({
      paths: paths.slice(1),
      grants: [folder],
      command: longest,
    });
    expect(fitsLocalRunApproval(most)).toBe(true);
    expect(v.parse(chatLocalRunApprovalScopeSchema, most)).toEqual(most);
    expect(fitsLocalRunApproval({ ...most, paths })).toBe(false);
    expect(fitsLocalRunApproval({ ...most, command: `${longest}x` })).toBe(
      false,
    );
  });

  test("lists each file once: a changed one with its change", () => {
    const moved = {
      type: "change",
      kind: "move",
      path: "a.md",
      movedTo: "b.md",
      content: "",
      hiddenLines: 0,
    } as const;
    expect(
      localRunApprovalListing(
        scopeOf({ paths: ["a.md", "b.md", "c.md"], fields: [moved] }),
      ),
    ).toEqual({ changes: [moved], values: [], paths: ["c.md"] });
  });

  test("is unknown, never empty, for an ask that does not say", () => {
    const ask = {
      kind: "approval",
      message: "Changes files",
      reason: null,
      toolName: "file_change",
      input: {},
      approvalKind: null,
      decisions: ["approve"],
    };
    expect(v.parse(chatLocalRunRequestAskSchema, ask)).toMatchObject({
      scope: { type: "unknown" },
    });
  });

  test("is gone once the request closed, with all else the call was given", () => {
    const pending = {
      requestId: "00000000-0000-7000-8000-0000000000a1",
      toolCallId: "call-1",
      status: "pending" as const,
      ask: v.parse(chatLocalRunRequestAskSchema, {
        kind: "approval",
        message: "cat > a.md…",
        reason: "Writes the draft",
        toolName: "command_execution",
        toolNamedBy: "harness",
        input: { command: "cat > a.md…" },
        scope: scopeOf({ paths: ["a.md"], command: "cat > a.md\ntext" }),
        approvalKind: "command",
        decisions: ["approve"],
      }),
    };
    const closed = {
      requestId: pending.requestId,
      toolCallId: pending.toolCallId,
      ask: { kind: "approval", approvalKind: "command" },
      status: "resolved",
      decision: "approve",
    };
    const end = { status: "resolved", decision: "approve" } as const;
    expect(closedLocalRunRequest(pending, end)).toEqual(closed);
    // A stored one that kept more reads the same.
    expect(v.parse(chatLocalRunRequestSchema, { ...pending, ...end })).toEqual(
      closed,
    );
  });

  test("has a shortened command exactly when its first line is not all of it", () => {
    expect(isLocalRunCommandShortened("ls -la")).toBe(false);
    expect(isLocalRunCommandShortened("x".repeat(300))).toBe(false);
    expect(isLocalRunCommandShortened("x".repeat(301))).toBe(true);
    expect(isLocalRunCommandShortened("ls\nrm a.md")).toBe(true);
  });
});
