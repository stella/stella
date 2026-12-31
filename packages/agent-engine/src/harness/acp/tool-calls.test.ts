import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { touchedPaths } from "../approval-paths";
import type { StellaTools } from "../stella-tools";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import {
  type AcpToolCallState,
  boundedTail,
  givenChanges,
  harnessToolCall,
  mcpToolOfTitle,
  mergeToolCall,
  toolCallChanged,
  toolCallPaths,
  withPathsIn,
} from "./tool-calls";
import { permissionDisposition } from "./turn";

const STELLA_TOOLS = {
  all: new Set(["read_document", "save_document"]),
  reads: new Set(["read_document"]),
};
const NAMES = { stella: "stella", others: ["stella_browser"] };

const started = mergeToolCall(null, {
  toolCallId: "call-1",
  title: "Read a.txt",
  kind: "read",
  status: "pending",
  rawInput: { path: "a.txt" },
  locations: [{ path: "a.txt" }],
});

describe("ACP tool call updates", () => {
  test("an update without a title keeps the title", () => {
    const next = mergeToolCall(started, {
      toolCallId: "call-1",
      status: "in_progress",
    });
    expect(next.title).toBe("Read a.txt");
    expect(next.status).toBe("in_progress");
    const blank = mergeToolCall(started, { toolCallId: "call-1", title: "  " });
    expect(blank.title).toBe("Read a.txt");
  });

  test("the agent's name for the tool is kept, and a new one is a change", () => {
    const named = mergeToolCall(started, {
      toolCallId: "call-1",
      name: "view_file",
    });
    expect(toolCallChanged(started, named)).toBe(true);
    expect(mergeToolCall(named, { toolCallId: "call-1" }).name).toBe(
      "view_file",
    );
  });

  test("an update that only moves the locations is a change", () => {
    const moved = mergeToolCall(started, {
      toolCallId: "call-1",
      locations: [{ path: "b.txt", line: 3 }],
    });
    expect(toolCallChanged(started, moved)).toBe(true);
    const same = mergeToolCall(started, {
      toolCallId: "call-1",
      locations: [{ path: "a.txt" }],
    });
    expect(toolCallChanged(started, same)).toBe(false);
  });

  test("an empty input keeps the input; a new one is merged in", () => {
    expect(
      mergeToolCall(started, { toolCallId: "call-1", rawInput: {} }).rawInput,
    ).toEqual({ path: "a.txt" });
    expect(
      mergeToolCall(started, { toolCallId: "call-1", rawInput: { limit: 5 } })
        .rawInput,
    ).toEqual({ path: "a.txt", limit: 5 });
  });

  test("null clears content and locations; absent keeps them", () => {
    const cleared = mergeToolCall(started, {
      toolCallId: "call-1",
      locations: null,
    });
    expect(cleared.locations).toEqual([]);
    expect(mergeToolCall(started, { toolCallId: "call-1" }).locations).toEqual(
      started.locations,
    );
  });

  test("a later content list replaces the earlier one", () => {
    const first = mergeToolCall(started, {
      toolCallId: "call-1",
      content: [{ type: "content", content: { type: "text", text: "one" } }],
    });
    const second = mergeToolCall(first, {
      toolCallId: "call-1",
      content: [{ type: "content", content: { type: "text", text: "two" } }],
    });
    expect(second.content).toEqual([
      { type: "content", content: { type: "text", text: "two" } },
    ]);
  });
});

describe("ACP tool names", () => {
  test.each([
    ["mcp__stella__list_matters", "stella", "list_matters"],
    ["Running mcp_stella_list_matters", "stella", "list_matters"],
    ["Run mcp_stella_list_matters?", "stella", "list_matters"],
    ["stella__list_matters", "stella", "list_matters"],
    ["stella/list_matters", "stella", "list_matters"],
    ["list_matters (stella MCP Server)", "stella", "list_matters"],
    ["mcp__stella_browser__open", "stella_browser", "open"],
  ])("%s names %s's %s", (title, server, tool) => {
    expect(mcpToolOfTitle(title, NAMES)).toEqual({ server, tool });
  });

  test("a title of another server or none is no MCP call", () => {
    expect(mcpToolOfTitle("mcp__github__search", NAMES)).toBeNull();
    expect(mcpToolOfTitle("Read stella/notes.md now", NAMES)).toBeNull();
  });

  test("a call without a kind is a native tool under its title", () => {
    const call: AcpToolCallState = {
      ...started,
      kind: null,
      title: "Thinking",
    };
    expect(harnessToolCall(call, NAMES)).toEqual({
      id: "call-1",
      name: HARNESS_TOOL_NAMES.nativeTool,
      input: { tool: "Thinking" },
    });
  });

  test("a fetch with a query and no address is a web search", () => {
    const call: AcpToolCallState = {
      ...started,
      kind: "fetch",
      title: "Searching the web",
      rawInput: { query: "lease law" },
      locations: [],
    };
    expect(harnessToolCall(call, NAMES)).toEqual({
      id: "call-1",
      name: HARNESS_TOOL_NAMES.webSearch,
      input: { query: "lease law" },
    });
  });
});

describe("what a call asks to do to its files", () => {
  const call = (fields: Record<string, unknown>) =>
    mergeToolCall(null, { toolCallId: "call-1", title: "Tidy up", ...fields });
  const diff = { type: "diff", path: "/run/a.md", newText: "new" };

  test("a delete reads as one, with or without what it removes", () => {
    const locations = [{ path: "/run/a.md" }];
    expect(givenChanges(call({ kind: "delete", locations }))).toMatchObject([
      { kind: "delete", path: "/run/a.md", content: "" },
    ]);
    expect(
      givenChanges(call({ kind: "delete", rawInput: { path: "/run/a.md" } })),
    ).toMatchObject([{ kind: "delete", path: "/run/a.md" }]);
    expect(
      givenChanges(
        call({
          kind: "delete",
          content: [{ ...diff, oldText: "old", newText: "" }],
        }),
      ),
    ).toMatchObject([{ kind: "delete", content: "@@\n-old" }]);
  });

  test("a diff is a change whatever the call's title names it as", () => {
    expect(
      givenChanges(
        call({ title: "mcp__stella__search", kind: "other", content: [diff] }),
      ),
    ).toMatchObject([{ kind: "add", content: "+new" }]);
  });

  test("a move names each of its files, and a read changes none", () => {
    const locations = [{ path: "/run/a.md" }, { path: "/run/b.md" }];
    expect(givenChanges(call({ kind: "move", locations }))).toMatchObject([
      { kind: "move", path: "/run/a.md" },
      { kind: "move", path: "/run/b.md" },
    ]);
    expect(givenChanges(call({ kind: "read", locations }))).toBeNull();
  });
});

describe("bounded output", () => {
  test("keeps the tail and never starts inside a surrogate pair", () => {
    expect(boundedTail("abcdef", 3)).toBe("def");
    const emoji = "x😀y";
    // The tail of 3 units starts on the pair's low half: it is dropped.
    expect(boundedTail(emoji, 2)).toBe("y");
    expect(boundedTail(emoji, 3)).toBe("😀y");
  });
});

test("a path its reader places stays as written in a child's folder", () => {
  const placed = withPathsIn(
    {
      ...started,
      title: "Read files",
      rawInput: { paths: ["~/a.md", "b.md"] },
      locations: [
        { path: "~/a.md" },
        { path: "file:///c.md" },
        { path: "d.md" },
      ],
    },
    path.resolve("/runs/child"),
    NAMES,
  );
  expect(placed.rawInput).toEqual({
    paths: ["~/a.md", path.resolve("/runs/child/b.md")],
  });
  expect(placed.locations.map((location) => location.path)).toEqual([
    "~/a.md",
    "file:///c.md",
    path.resolve("/runs/child/d.md"),
  ]);
});

describe("permission answers", () => {
  const workspaceDir = "/runs/chat-1";
  const policy = {
    network: "open",
    fs: "workspace",
    approvals: "ask",
  } as const;
  const call = (kind: string, paths: readonly string[]): AcpToolCallState => ({
    ...started,
    kind,
    rawInput: undefined,
    locations: paths.map((file) => ({ path: file })),
  });
  const disposition = (
    candidate: AcpToolCallState,
    approvals: "ask" | "auto" = "ask",
    stellaTools: StellaTools = STELLA_TOOLS,
  ) =>
    permissionDisposition({
      call: candidate,
      touched: touchedPaths(toolCallPaths(candidate), workspaceDir),
      policy: { ...policy, approvals },
      workspaceDir,
      unreadablePaths: ["/runs", "/secrets"],
      mcpNames: NAMES,
      stellaTools,
    });

  test("reads inside the run's folder are allowed", () => {
    expect(disposition(call("read", ["notes.md"]))).toBe("allow");
    expect(disposition(call("search", ["/runs/chat-1/docs"]))).toBe("allow");
  });

  test("anything touching an unreadable path is refused", () => {
    expect(disposition(call("read", ["/secrets/key"]))).toBe("deny");
    expect(disposition(call("edit", ["/runs/chat-2/a.md"]))).toBe("deny");
  });

  test("writes inside the folder ask at Ask and pass at Auto", () => {
    expect(disposition(call("edit", ["a.md"]))).toBe("ask");
    expect(disposition(call("edit", ["a.md"]), "auto")).toBe("allow");
  });

  test("fetching from the web asks at Ask and passes at Auto", () => {
    expect(disposition(call("fetch", []))).toBe("ask");
    expect(disposition(call("fetch", []), "auto")).toBe("allow");
  });

  test("a read that names no path asks", () => {
    expect(disposition(call("read", []))).toBe("ask");
  });

  test("of MCP tools, only a stella tool known to read is allowed", () => {
    const titled = (title: string, kind = "other") =>
      disposition({ ...call(kind, []), title }, "auto");
    expect(titled("mcp__stella__read_document")).toBe("allow");
    expect(titled("Running mcp_stella_read_document")).toBe("allow");
    // A call without a kind is of the kind ACP gives it by default.
    expect(
      disposition({
        ...call("other", []),
        kind: null,
        title: "mcp__stella__read_document",
      }),
    ).toBe("allow");
    expect(titled("mcp__stella__save_document")).toBe("ask");
    expect(titled("mcp__stella_browser__read_document")).toBe("ask");
    // A command or a file step whose text spells a tool's name is not one.
    for (const kind of ["execute", "read", "edit", "fetch"]) {
      expect(titled("stella/read_document", kind)).toBe("ask");
    }
  });

  test("a title that is only a stella tool's name asks, whatever its kind", () => {
    const titled = (title: string, kind: string) =>
      disposition({ ...call(kind, ["a.md"]), title }, "auto");
    for (const kind of ["edit", "read", "fetch", "other"]) {
      for (const title of [
        "save_document",
        "Running save_document",
        "`save_document`?",
        "read_document",
      ]) {
        expect(titled(title, kind)).toBe("ask");
      }
    }
    // Any other title is judged by its kind.
    expect(titled("save_document_draft.md", "edit")).toBe("allow");
  });

  test("with no list of stella's tools, a title that could name one asks", () => {
    const titled = (title: string, kind: string) =>
      disposition({ ...call(kind, ["a.md"]), title }, "auto", {
        all: null,
        reads: new Set(),
      });
    for (const kind of ["edit", "read", "fetch", "other"]) {
      expect(titled("save_document", kind)).toBe("ask");
    }
    expect(titled("Edit a.md", "edit")).toBe("allow");
  });

  test("a read's path in its input counts like its locations", () => {
    expect(
      disposition({ ...call("read", []), rawInput: { path: "/secrets/key" } }),
    ).toBe("deny");
  });

  test("a move is judged by both of its paths", () => {
    expect(disposition(call("move", ["a.md", "b/a.md"]), "auto")).toBe("allow");
    expect(disposition(call("move", ["a.md", "b/a.md"]))).toBe("ask");
    for (const outside of ["/etc/a.md", "/srv/a.md"]) {
      expect(disposition(call("move", ["a.md", outside]), "auto")).toBe("ask");
      expect(disposition(call("move", [outside, "a.md"]), "auto")).toBe("ask");
    }
    expect(disposition(call("move", ["a.md", "/secrets/a.md"]), "auto")).toBe(
      "deny",
    );
    // One place named, however often: where the file goes is unknown.
    expect(disposition(call("move", ["a.md"]), "auto")).toBe("ask");
    expect(
      disposition(call("move", ["a.md", `${workspaceDir}/a.md`]), "auto"),
    ).toBe("ask");
  });

  test("a file only a change's diff names counts like its locations", () => {
    const changing = (file: string): AcpToolCallState => ({
      ...call("edit", ["a.md"]),
      content: [{ type: "diff", path: file, oldText: "x", newText: "y" }],
    });
    expect(disposition(changing("b.md"), "auto")).toBe("allow");
    expect(disposition(changing("/etc/hosts"), "auto")).toBe("ask");
    expect(disposition(changing("/secrets/key"), "auto")).toBe("deny");
  });

  test("commands and steps outside the folder always ask", () => {
    expect(disposition(call("execute", []), "auto")).toBe("ask");
    expect(disposition(call("read", ["/etc/hosts"]), "auto")).toBe("ask");
    expect(disposition(call("edit", []), "auto")).toBe("ask");
  });

  test("a relative path with no known folder asks, unless another path is refused", () => {
    const unplaced = (candidate: AcpToolCallState) =>
      permissionDisposition({
        call: candidate,
        touched: touchedPaths(toolCallPaths(candidate), null),
        policy,
        workspaceDir,
        unreadablePaths: ["/secrets"],
        mcpNames: NAMES,
        stellaTools: STELLA_TOOLS,
      });
    expect(unplaced(call("read", ["notes.md"]))).toBe("ask");
    expect(unplaced(call("read", ["notes.md", "/secrets/key"]))).toBe("deny");
  });

  test("a link in the folder is judged by where it leads", () => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-acp-link-"));
    try {
      const chat = path.join(root, "chat-1");
      const other = path.join(root, "chat-2");
      mkdirSync(chat);
      mkdirSync(other);
      symlinkSync(other, path.join(chat, "elsewhere"));
      const linked = call("read", [path.join(chat, "elsewhere", "secret.txt")]);
      expect(
        permissionDisposition({
          call: linked,
          touched: touchedPaths(toolCallPaths(linked), chat),
          policy,
          workspaceDir: chat,
          unreadablePaths: [root],
          mcpNames: NAMES,
          stellaTools: STELLA_TOOLS,
        }),
      ).toBe("deny");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
