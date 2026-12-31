import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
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
  test("an approval's paths are shown whole or counted", async () => {
    await assertProperty(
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
  test("what fits on the computer is what its reader takes", async () => {
    const text = fc.string({ maxLength: 3 });
    const change = fc.record({
      type: fc.constant("change" as const),
      kind: fc.constantFrom("add" as const, "move" as const),
      path: text,
      movedTo: fc.option(text),
      content: text,
      hiddenLines: fc.nat(),
    });
    const value = fc.record({
      type: fc.constant("value" as const),
      name: text,
      value: text,
      hiddenLines: fc.nat(),
    });
    const grant = fc.record({
      type: fc.constantFrom("folder" as const, "rule" as const),
      by: fc.constant("approve" as const),
      name: text,
    });
    // Each list may be repeated past its bound.
    const times = fc.constantFrom(1, 1, 1, 100, 501);
    const repeated = <Item>(item: fc.Arbitrary<Item>) =>
      fc
        .tuple(fc.array(item, { maxLength: 3 }), times)
        .map(([items, count]) =>
          Array.from({ length: count }, () => items).flat(),
        );
    await assertProperty(
      "what fits on the computer is what its reader takes",
      fc.property(
        repeated(text),
        repeated(fc.oneof(change, value)),
        repeated(grant),
        (paths, fields, grants) => {
          const scope = scopeOf({ paths, fields, grants });
          expect(
            !fitsLocalRunApproval(scope) ||
              v.is(chatLocalRunApprovalScopeSchema, scope),
          ).toBe(true);
        },
      ),
    );
    const short = {
      type: "change",
      kind: "update",
      path: "a.md",
      movedTo: null,
      content: "+x",
      hiddenLines: 0,
    } as const;
    const { count } = CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS;
    const many = (length: number) =>
      scopeOf({ paths: ["a.md"], fields: Array.from({ length }, () => short) });
    expect(fitsLocalRunApproval(many(count))).toBe(true);
    expect(fitsLocalRunApproval(many(count + 1))).toBe(false);
  });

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
    } as const;
    const end = { status: "resolved", decision: "approve" } as const;
    expect(closedLocalRunRequest(pending, end)).toEqual(closed);
    // A stored one that kept more reads the same.
    expect(v.parse(chatLocalRunRequestSchema, { ...pending, ...end })).toEqual(
      closed,
    );
  });

  test("reads the permission an answer may be stored as, and an unknown kind of one as none", () => {
    const ask = {
      kind: "approval",
      message: "Search the web",
      reason: null,
      toolName: "web_search",
      input: { query: "weather" },
      approvalKind: null,
      decisions: ["approve"],
    };
    const read = (fields: Record<string, unknown>) =>
      v.parse(chatLocalRunRequestAskSchema, { ...ask, ...fields });
    const subject = { type: "web_search" };
    const known = { standingPermission: { harness: "antigravity", subject } };
    expect(read({ standingPermission: subject })).toMatchObject({
      standingPermission: null,
    });
    expect(
      read({ standingPermission: { harness: "other", subject } }),
    ).toMatchObject({ standingPermission: null });
    expect(read(known)).toMatchObject(known);
    expect(read({})).not.toHaveProperty("standingPermission");
    expect(
      read({
        standingPermission: {
          harness: "codex",
          subject: { type: "a_later_kind" },
        },
      }),
    ).toMatchObject({ standingPermission: null });
  });

  test("has a shortened command exactly when its first line is not all of it", () => {
    expect(isLocalRunCommandShortened("ls -la")).toBe(false);
    expect(isLocalRunCommandShortened("x".repeat(300))).toBe(false);
    expect(isLocalRunCommandShortened("x".repeat(301))).toBe(true);
    expect(isLocalRunCommandShortened("ls\nrm a.md")).toBe(true);
  });
});
