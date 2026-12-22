import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  codexItemHandling,
  givenChanges,
  toolCallForItem,
  toolResultForItem,
} from "./items";
import { CODEX_ITEM_TYPES, CodexItemSchema } from "./protocol";

describe("Codex item handling", () => {
  test("the kinds stella shows are exactly the kinds it parses", () => {
    const shown = CODEX_ITEM_TYPES.filter(
      (type) => codexItemHandling(type) !== "ignore",
    );
    const parsed = CodexItemSchema.options.map(
      (option) => option.entries.type.literal,
    );
    expect(new Set(shown)).toEqual(new Set(parsed));
  });
});

describe("a Codex file change", () => {
  const fileChange = (change: { kind: unknown; diff: string }) => {
    const item = v.parse(CodexItemSchema, {
      type: "fileChange",
      id: "call-edit",
      changes: [{ path: "/run/drafts/lease.md", ...change }],
      status: "completed",
    });
    if (item.type !== "fileChange") {
      throw new Error("a file change parsed as another item");
    }
    const { content, localOutput } = toolResultForItem(item);
    return {
      input: toolCallForItem(item, "stella").input,
      result: JSON.parse(content),
      localOutput,
    };
  };
  const moved = {
    path: "/run/drafts/lease.md",
    kind: "move",
    movedTo: "/run/final/lease.md",
  };

  test("an update that names a new path is a move, with the old and the new path", () => {
    const { input, result, localOutput } = fileChange({
      kind: { type: "update", move_path: "/run/final/lease.md" },
      diff: "@@ -1 +1 @@\n-old\n+new\n\n\nMoved to: /run/final/lease.md",
    });
    expect(input).toEqual({ changes: [moved] });
    expect(result).toEqual({ changes: [moved], status: "completed" });
    expect(localOutput).toEqual({
      type: "diff",
      files: [
        {
          path: "/run/drafts/lease.md",
          movedTo: "/run/final/lease.md",
          diff: "@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
    });
  });

  test.each([
    { kind: { type: "add" }, asks: "add", diff: "text", content: "+text" },
    {
      kind: { type: "delete" },
      asks: "delete",
      diff: "text",
      content: "-text",
    },
    {
      kind: { type: "update" },
      asks: "update",
      diff: "@@\n+x",
      content: "@@\n+x",
    },
  ])(
    "asks to $asks a file with its contents",
    ({ kind, asks, diff, content }) => {
      const item = v.parse(CodexItemSchema, {
        type: "fileChange",
        id: "call-edit",
        changes: [{ path: "a.md", kind, diff }],
        status: "inProgress",
      });
      if (item.type !== "fileChange") {
        throw new Error("a file change parsed as another item");
      }
      expect(givenChanges(item)).toEqual([
        { path: "a.md", kind: asks, content, drawn: [] },
      ]);
    },
  );

  test("a move that changes no text keeps both paths and an empty diff", () => {
    expect(
      fileChange({
        kind: { type: "update", move_path: "/run/final/lease.md" },
        diff: "\n\nMoved to: /run/final/lease.md",
      }).localOutput,
    ).toEqual({
      type: "diff",
      files: [
        {
          path: "/run/drafts/lease.md",
          movedTo: "/run/final/lease.md",
          diff: "",
        },
      ],
    });
  });

  test("an update with no new path, null or absent, stays an update", () => {
    for (const kind of [
      { type: "update" },
      { type: "update", move_path: null },
    ]) {
      const { input, localOutput } = fileChange({ kind, diff: "+x" });
      expect(input).toEqual({
        changes: [{ path: "/run/drafts/lease.md", kind: "update" }],
      });
      expect(localOutput).toEqual({
        type: "diff",
        files: [{ path: "/run/drafts/lease.md", diff: "+x" }],
      });
    }
  });
});
