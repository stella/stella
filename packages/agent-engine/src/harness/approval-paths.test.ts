import { EventType, type StreamChunk } from "@tanstack/ai";
import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS,
  chatLocalRunApprovalPathsSchema,
  localRunApprovalPathsView,
} from "@stll/api-contract/chat-local-run-approval-paths";
import { repoRelativePath } from "@stll/portable-path";
import { assertProperty } from "@stll/property-testing";

import type { AcpClient } from "./acp/client";
import { ACP_AGENT_NOTIFICATIONS } from "./acp/protocol";
import { AcpTurnSession } from "./acp/turn";
import type { HarnessTurn } from "./adapter";
import type { ClaudeCliClient } from "./claude-code/cli-client";
import { ClaudeCodeTurnSession } from "./claude-code/turn";
import type { AppServerClient } from "./codex/app-server-client";
import { CodexTurnSession } from "./codex/turn";
import { type HarnessEvent, harnessSessionId } from "./events";
import { harnessEventsToChunks } from "./stream-chunks";

/**
 * What an approval shows against what its answer lets run, for each adapter:
 * a call opens naming some files, the harness asks about others, and the
 * names the card draws are resolved back and compared with the asked ones.
 */

const ROOT = realpathSync.native(
  mkdtempSync(path.join(tmpdir(), "approval-paths-")),
);
const FOLDER = path.join(ROOT, "run");
const OUTSIDE = path.join(ROOT, "outside");
/** The run's folder as it is given: through a link. */
const WORKSPACE = path.join(ROOT, "given");
mkdirSync(path.join(FOLDER, "child", "deep"), { recursive: true });
mkdirSync(OUTSIDE);
symlinkSync(FOLDER, WORKSPACE);
symlinkSync(OUTSIDE, path.join(FOLDER, "link"));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const RUN = "00000000-0000-4000-8000-000000000001";
const CHILD = "child";
const background = {
  keep: async () => await Promise.resolve(null),
  stopBackground: async () => {
    await Promise.resolve();
  },
};
const NO_RETRY = {
  maxAttempts: 0,
  baseDelayMs: 0,
  maxDelayMs: 0,
  sleep: async () => {
    await Promise.resolve();
  },
};
const unused = () => {
  throw new Error("The turn does not use this");
};
const EXITED = {
  exited: Promise.withResolvers<never>().promise,
  closeInput: () => undefined,
  kill: async () => await Promise.resolve({ exitCode: 0, signal: null }),
};

type Asked = {
  /** The files the call opened with. */
  opened: readonly string[];
  /** The files it asks about. */
  asked: readonly string[];
  /** The folder the call works in, as the harness names it. */
  cwd: string;
};
type Drive = (call: Asked) => {
  turn: HarnessTurn;
  answers: unknown[];
  stop: () => void;
};

const claude: Drive = ({ opened, asked }) => {
  const answers: unknown[] = [];
  const session = new ClaudeCodeTurnSession({
    workspaceDir: WORKSPACE,
    gracePeriodMs: 10,
    detached: () => undefined,
    stellaServer: "stella",
    sandboxNetworkHosts: new Set<string>(),
    network: "open",
    skillPluginDir: null,
    approvedPlanMode: null,
    background,
  });
  const client: ClaudeCliClient = {
    ...EXITED,
    request: unused,
    sendUser: unused,
    respond: (_id, answer) => {
      answers.push(answer);
    },
    respondError: unused,
  };
  session.attach(client);
  session.begin({
    sessionId: harnessSessionId("session-1"),
    continuation: { type: "fresh" },
    unavailable: [],
  });
  const use = {
    id: "use-1",
    name: "mcp__files__change",
    input: { paths: opened },
  };
  session.handlers.message("assistant", {
    type: "assistant",
    uuid: "entry-1",
    parent_tool_use_id: null,
    message: { id: "msg-1", content: [{ type: "tool_use", ...use }] },
  });
  session.handlers.controlRequest("ask-1", "can_use_tool", {
    subtype: "can_use_tool",
    tool_name: use.name,
    tool_use_id: use.id,
    input: { paths: asked },
  });
  return {
    turn: session.turn(),
    answers,
    stop: () => {
      session.abandon();
    },
  };
};

const codex =
  (asks: "command" | "file_change"): Drive =>
  ({ opened, asked, cwd }) => {
    const answers: unknown[] = [];
    const session = new CodexTurnSession({
      workspaceDir: WORKSPACE,
      gracePeriodMs: 10,
      detached: () => undefined,
      stellaServer: "stella",
      browserServers: new Set(),
      capacityRetry: NO_RETRY,
      background,
    });
    const client: AppServerClient = {
      ...EXITED,
      pid: 1,
      request: unused,
      notify: unused,
      respond: (_id, answer) => {
        answers.push(answer);
      },
      respondError: unused,
      missedDeadline: () => false,
    };
    session.attach(client);
    const turn = { threadId: "thread", turnId: "turn" };
    session.begin({
      ...turn,
      startedAt: 1,
      continuation: { type: "fresh" },
    });
    const target = { ...turn, itemId: "item-1" };
    if (asks === "command") {
      session.handlers.notification("item/started", {
        ...turn,
        item: {
          type: "commandExecution",
          id: target.itemId,
          command: "cat opened",
          status: "inProgress",
        },
      });
      session.handlers.request(1, "item/commandExecution/requestApproval", {
        ...target,
        command: "cat asked",
        cwd,
        commandActions: asked.map((file) => ({ type: "read", path: file })),
      });
    } else {
      const changes = (files: readonly string[]) =>
        files.map((file) => ({ path: file, kind: { type: "add" }, diff: "x" }));
      session.handlers.notification("item/started", {
        ...turn,
        item: {
          type: "fileChange",
          id: target.itemId,
          changes: changes(opened),
          status: "inProgress",
        },
      });
      session.handlers.notification("item/fileChange/patchUpdated", {
        ...target,
        changes: changes(asked),
      });
      session.handlers.request(1, "item/fileChange/requestApproval", target);
    }
    return {
      turn: session.turn(),
      answers,
      stop: () => {
        session.abandon();
      },
    };
  };

const acp: Drive = ({ opened, asked, cwd }) => {
  const answers: unknown[] = [];
  const session = new AcpTurnSession({
    gracePeriodMs: 10,
    detached: () => undefined,
    displayName: "Agent",
    mcpNames: { stella: "stella", others: [] },
    policy: { approvals: "ask", network: "open", fs: "workspace" },
    workspaceDir: WORKSPACE,
    unreadablePaths: [],
    onPromptError: () => undefined,
  });
  const client: AcpClient = {
    ...EXITED,
    pid: 1,
    request: async () => await Promise.resolve(Result.ok({})),
    notify: () => undefined,
    respond: (_id, answer) => {
      answers.push(answer);
    },
    respondError: unused,
    stderrBytesSeen: () => 0,
    stderrSince: () => "",
  };
  session.attach(client);
  session.begin("main", { type: "fresh" });
  const update = (sessionId: string, fields: Record<string, unknown>) => {
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId,
      update: fields,
    });
  };
  update("main", { sessionUpdate: "subagent_update", sessionId: CHILD, cwd });
  const call = {
    toolCallId: "call-1",
    title: "Change files",
    kind: "edit",
  };
  const locations = (files: readonly string[]) =>
    files.map((file) => ({ path: file }));
  update(CHILD, {
    ...call,
    sessionUpdate: "tool_call",
    status: "pending",
    locations: locations(opened),
  });
  session.handlers.request(1, "session/request_permission", {
    sessionId: CHILD,
    toolCall: { ...call, locations: locations(asked) },
    options: [
      { optionId: "yes", kind: "allow_once" },
      { optionId: "no", kind: "reject_once" },
    ],
  });
  return {
    turn: session.turn(),
    answers,
    stop: () => {
      session.abandon();
    },
  };
};

const ADAPTERS = [
  { name: "Claude Code", drive: claude, worksIn: "run" },
  { name: "Codex, a command", drive: codex("command"), worksIn: "any" },
  { name: "Codex, a file change", drive: codex("file_change"), worksIn: "run" },
  { name: "ACP", drive: acp, worksIn: "any" },
] as const;

/** The turn's events until it asks, or says it could not. */
const untilAsked = async (turn: HarnessTurn) => {
  const events: HarnessEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    if (event.type === "approval.requested" || event.type === "notice") {
      break;
    }
  }
  return events;
};

const interruptSchema = v.object({
  outcome: v.object({
    interrupts: v.array(
      v.object({
        metadata: v.object({ paths: chatLocalRunApprovalPathsSchema }),
      }),
    ),
  }),
});

/** The paths the turn's approval leaves the computer with. */
const sentPaths = async (
  events: readonly HarnessEvent[],
): Promise<readonly string[]> => {
  async function* source() {
    for (const event of events) {
      yield await Promise.resolve(event);
    }
  }
  const chunks: StreamChunk[] = [];
  let ids = 0;
  for await (const chunk of harnessEventsToChunks(source(), {
    harness: "codex",
    model: "model",
    runId: RUN,
    threadId: "thread",
    workspaceDir: WORKSPACE,
    generateId: () => String((ids += 1)),
    now: () => 0,
  })) {
    chunks.push(chunk);
  }
  const pause = chunks
    .filter((chunk) => chunk.type === EventType.RUN_FINISHED)
    .map((chunk) => v.safeParse(interruptSchema, chunk))
    .find(({ success }) => success);
  return pause?.success === true
    ? pause.output.outcome.interrupts.flatMap(({ metadata }) => metadata.paths)
    : [];
};

/** The file a shown name means: its spellings undone, read from the folder. */
const meant = (name: string) => {
  const plain = name.replaceAll(
    /(\\+)u\{(?:([0-9a-f]+)\})?/gu,
    (whole: string, run: string, code: string | undefined) => {
      const kept = "\\".repeat(Math.floor(run.length / 2));
      return run.length % 2 === 1 && code !== undefined
        ? kept + String.fromCodePoint(Number.parseInt(code, 16))
        : kept + whole.slice(run.length);
    },
  );
  // A doubled run before a spelled-out character shares its last backslash
  // with the spelling, so both are undone in the one step above.
  return path.isAbsolute(plain) ? plain : path.join(FOLDER, plain);
};

const segment = fc.oneof(
  fc.stringMatching(/^[a-z]{1,8}\.md$/u),
  fc.constantFrom(
    "smlouva č. 1.pdf",
    "עברית.docx",
    "a\u202Eb.md",
    "a\\u{202e}b.md",
    "a\\\u202Eb.md",
    "line\nbreak.md",
    "…",
    "back\\slash.md",
    "zero\u200Bwidth.md",
    "zerowidth.md",
    "child",
  ),
  fc.integer({ min: 100, max: 200 }).map((length) => "n".repeat(length)),
);

const PLACES = {
  run: FOLDER,
  child: path.join(FOLDER, "child"),
  linked: OUTSIDE,
  outside: OUTSIDE,
} as const;
const GIVEN = {
  run: WORKSPACE,
  child: path.join(WORKSPACE, "child"),
  linked: path.join(WORKSPACE, "link"),
  outside: OUTSIDE,
} as const;

/** A file by where it is, and how the harness spells it from `cwd`. */
const file = fc.record({
  place: fc.constantFrom("run", "child", "linked", "outside"),
  parts: fc.array(segment, { minLength: 1, maxLength: 4 }),
  spelled: fc.constantFrom("absolute", "relative"),
});
type GeneratedFile = {
  place: keyof typeof PLACES;
  parts: string[];
  spelled: "absolute" | "relative";
};
const places = (files: readonly GeneratedFile[]) =>
  files.map(({ place, parts }) => path.join(PLACES[place], ...parts));
const spellings = (files: readonly GeneratedFile[], cwd: "run" | "child") =>
  files.map(({ place, parts, spelled }) =>
    spelled === "absolute"
      ? path.join(GIVEN[place], ...parts)
      : path.join(repoRelativePath(PLACES[cwd], PLACES[place]), ...parts),
  );

const COUNT = CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count;

describe.each(ADAPTERS)("an approval of $name", ({ name, drive, worksIn }) => {
  test("names every file it lets the call touch, and no other", async () => {
    await assertProperty(
      `an approval names every file it lets the call touch: ${name}`,
      fc.asyncProperty(
        fc.array(file, { minLength: 1, maxLength: 3 }),
        fc.oneof(
          fc.array(file, { minLength: 1, maxLength: 4 }),
          fc.array(file, { minLength: 51, maxLength: 70 }),
        ),
        fc.constantFrom("run", "child"),
        async (opened, asked, folder) => {
          const cwd = worksIn === "run" ? "run" : folder;
          const { turn, stop } = drive({
            opened: spellings(opened, cwd),
            asked: spellings(asked, cwd),
            cwd: GIVEN[cwd],
          });
          const sent = await sentPaths(await untilAsked(turn));
          stop();
          const decided = new Set(places(asked));
          // A command that works in another folder names that folder too.
          if (name === "Codex, a command" && cwd === "child") {
            decided.add(PLACES.child);
          }
          const first = localRunApprovalPathsView(sent, "first");
          expect(first.shown.length + first.more).toBe(sent.length);
          const { shown, more } = localRunApprovalPathsView(sent, "all");
          expect(more).toBe(0);
          expect(new Set(shown).size).toBe(shown.length);
          expect(shown.map(meant).toSorted()).toEqual([...decided].toSorted());
        },
      ),
    );
  });

  test("is not asked when it could not name every file", async () => {
    const tooMany = Array.from(
      { length: COUNT + 1 },
      (_, index) => `file-${String(index)}.md`,
    );
    const tooLong = Array.from({ length: 200 }, (_, index) =>
      path.join("d".repeat(200), `${String(index)}.md`),
    );
    for (const asked of [tooMany, tooLong]) {
      const { turn, answers, stop } = drive({
        opened: ["a.md"],
        asked,
        cwd: WORKSPACE,
      });
      const events = await untilAsked(turn);
      stop();
      expect(events.at(-1)).toEqual({
        type: "notice",
        notice: { kind: "approval_not_shown" },
      });
      expect(JSON.stringify(answers)).toMatch(/deny|decline|"no"/u);
    }
  });
});

describe("an approval of a changed call", () => {
  test("shows the input the answer sends back, not the one the call opened with", async () => {
    const { turn, answers, stop } = claude({
      opened: ["a.md"],
      asked: ["b.md"],
      cwd: WORKSPACE,
    });
    const asked = (await untilAsked(turn)).at(-1);
    if (asked?.type !== "approval.requested") {
      throw new Error(`The turn asked nothing: ${JSON.stringify(asked)}`);
    }
    expect(asked.request.toolCall.input).toEqual({ paths: ["b.md"] });
    await turn.respond({
      type: "approval",
      requestId: asked.request.requestId,
      decision: "approve",
    });
    stop();
    expect(answers).toMatchObject([
      { behavior: "allow", updatedInput: asked.request.toolCall.input },
    ]);
  });

  test("shows the part of a command it asks about", async () => {
    const { turn, stop } = codex("command")({
      opened: [],
      asked: [],
      cwd: WORKSPACE,
    });
    const asked = (await untilAsked(turn)).at(-1);
    stop();
    expect(asked).toMatchObject({
      type: "approval.requested",
      request: { toolCall: { input: { command: "cat asked" } } },
    });
  });
});

describe("a request for more access", () => {
  const permissionsAsked = async (fileSystem: unknown) => {
    const answers: unknown[] = [];
    const session = new CodexTurnSession({
      workspaceDir: WORKSPACE,
      gracePeriodMs: 10,
      detached: () => undefined,
      stellaServer: "stella",
      browserServers: new Set(),
      capacityRetry: NO_RETRY,
      background,
    });
    session.attach({
      ...EXITED,
      pid: 1,
      request: unused,
      notify: unused,
      respond: (_id, answer) => {
        answers.push(answer);
      },
      respondError: unused,
      missedDeadline: () => false,
    });
    const turn = { threadId: "thread", turnId: "turn" };
    session.begin({ ...turn, startedAt: 1, continuation: { type: "fresh" } });
    session.handlers.request(1, "item/permissions/requestApproval", {
      ...turn,
      itemId: "item-1",
      cwd: WORKSPACE,
      permissions: { fileSystem },
    });
    const events = await untilAsked(session.turn());
    session.abandon();
    return { answers, events, sent: await sentPaths(events) };
  };

  test("names each folder, pattern and whole disk it opens", async () => {
    const { sent } = await permissionsAsked({
      read: ["child"],
      write: [OUTSIDE],
      entries: [
        { path: { type: "glob_pattern", pattern: "**/*.md" }, access: "read" },
        { path: { type: "special", value: { kind: "root" } }, access: "read" },
      ],
    });
    expect(sent).toEqual(["child", OUTSIDE, path.parse(ROOT).root, "**/*.md"]);
  });

  test("is declined when a part of it has no name to show", async () => {
    const { answers, events } = await permissionsAsked({
      entries: [
        {
          path: { type: "special", value: { kind: "elsewhere" } },
          access: "write",
        },
      ],
    });
    expect(events.at(-1)).toEqual({
      type: "notice",
      notice: { kind: "approval_not_shown" },
    });
    expect(answers).toEqual([{ permissions: {}, scope: "turn" }]);
  });
});
