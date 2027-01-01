import { EventType, type StreamChunk } from "@tanstack/ai";
import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH,
  CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS,
  chatLocalRunApprovalScopeSchema,
  type ChatLocalRunKnownApprovalScope,
  fitsLocalRunApproval,
  localRunApprovalListing,
  localRunApprovalPathsView,
} from "@stll/api-contract/chat-local-run-approval-paths";
import {
  spelledOutName,
  spelledOutValue,
} from "@stll/api-contract/chat-local-run-shown-text";
import {
  localRunProposedPlan,
  localRunToolView,
} from "@stll/api-contract/chat-local-run-steps";
import { repoRelativePath } from "@stll/portable-path";
import { assertProperty } from "@stll/property-testing";

import type { AcpClient } from "./acp/client";
import { ACP_AGENT_NOTIFICATIONS } from "./acp/protocol";
import { AcpTurnSession } from "./acp/turn";
import type { HarnessTurn } from "./adapter";
import {
  approvalPathNames,
  approvalScope,
  followedPath,
  type PathSystem,
  touchedPaths,
  touchedPattern,
} from "./approval-paths";
import type { ClaudeCliClient } from "./claude-code/cli-client";
import { ClaudeCodeTurnSession } from "./claude-code/turn";
import type { AppServerClient } from "./codex/app-server-client";
import { CodexTurnSession } from "./codex/turn";
import { type HarnessEvent, harnessSessionId } from "./events";
import { isPlacedByReader, runRelativePath } from "./step-output";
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
symlinkSync(FOLDER, WORKSPACE, "junction");
symlinkSync(OUTSIDE, path.join(FOLDER, "link"), "junction");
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
  /** What the harness offers to remember for the session. */
  suggestions?: readonly unknown[];
  /** The folder a change asks to open whole. */
  grantRoot?: string;
  /** The command asked about, for a harness that asks about one. */
  command?: string;
  /** What else the harness's request holds. */
  more?: Record<string, unknown>;
  /** The step's kind, the level and the session it is asked at, in ACP. */
  step?: {
    kind: "read" | "edit" | "move";
    approvals: "ask" | "auto";
    session: "main" | "child";
    /** Where the call names its files. */
    by: "location" | "input" | "diff";
  };
  /** The tool asked about, for a harness that asks about any. */
  tool?: { name: string; input: Record<string, unknown> };
};
const STELLA_TOOL = "remember";

type Drive = (call: Asked) => {
  turn: HarnessTurn;
  answers: unknown[];
  /** The call changes to `files` as its harness reports it, if it can. */
  change: ((files: readonly string[]) => void) | null;
  stop: () => void;
};

const claude: Drive = ({ opened, asked, suggestions = [], tool }) => {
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
    unaskedStellaTools: new Set(),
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
    tool_name: tool?.name ?? use.name,
    tool_use_id: use.id,
    input: tool?.input ?? { paths: asked },
    permission_suggestions: suggestions,
  });
  return {
    turn: session.turn(),
    answers,
    change: null,
    stop: () => {
      session.abandon();
    },
  };
};

const codex =
  (asks: "command" | "file_change" | "stella_tool"): Drive =>
  ({ opened, asked, cwd, grantRoot, command = "cat asked", more = {} }) => {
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
      requestWhile: unused,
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
    const changes = (files: readonly string[]) =>
      files.map((file) => ({ path: file, kind: { type: "add" }, diff: "x" }));
    const patch = (files: readonly string[]) => {
      session.handlers.notification("item/fileChange/patchUpdated", {
        ...target,
        changes: changes(files),
      });
    };
    const callStella = (files: readonly string[]) => {
      session.handlers.notification("item/started", {
        ...turn,
        item: {
          type: "mcpToolCall",
          id: target.itemId,
          server: "stella",
          tool: STELLA_TOOL,
          arguments: { files },
          status: "inProgress",
        },
      });
    };
    if (asks === "stella_tool") {
      callStella(opened);
      session.handlers.request(1, "mcpServer/elicitation/request", {
        ...turn,
        serverName: "stella",
        message: `Allow the stella MCP server to run tool "${STELLA_TOOL}"?`,
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          tool_name: STELLA_TOOL,
          tool_params: { files: asked },
        },
      });
    } else if (asks === "command") {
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
        ...more,
        command,
        cwd,
        commandActions: asked.map((file) => ({ type: "read", path: file })),
      });
    } else {
      session.handlers.notification("item/started", {
        ...turn,
        item: {
          type: "fileChange",
          id: target.itemId,
          changes: changes(opened),
          status: "inProgress",
        },
      });
      patch(asked);
      session.handlers.request(1, "item/fileChange/requestApproval", {
        ...target,
        ...more,
        grantRoot,
      });
    }
    return {
      turn: session.turn(),
      answers,
      change: { command: null, file_change: patch, stella_tool: callStella }[
        asks
      ],
      stop: () => {
        session.abandon();
      },
    };
  };

const acp: Drive = ({
  opened,
  asked,
  cwd,
  tool,
  step = { kind: "edit", approvals: "ask", session: "child", by: "location" },
}) => {
  const asking = step.session === "main" ? "main" : CHILD;
  const answers: unknown[] = [];
  const session = new AcpTurnSession({
    gracePeriodMs: 10,
    detached: () => undefined,
    displayName: "Agent",
    mcpNames: { stella: "stella", others: [] },
    policy: { approvals: step.approvals, network: "open", fs: "workspace" },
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
    ...(tool === undefined
      ? { title: "Change files", kind: step.kind }
      : { title: tool.name, kind: "other", rawInput: tool.input }),
  };
  const locations = (files: readonly string[]) =>
    files.map((file) => ({ path: file }));
  const named = {
    location: { locations: locations(asked) },
    input: { locations: [], rawInput: { paths: asked } },
    diff: {
      locations: [],
      content: asked.map((file) => ({
        type: "diff",
        path: file,
        oldText: "a",
        newText: "b",
      })),
    },
  };
  update(asking, {
    ...call,
    sessionUpdate: "tool_call",
    status: "pending",
    locations: locations(opened),
  });
  session.handlers.request(1, "session/request_permission", {
    sessionId: asking,
    toolCall: { ...call, ...named[step.by] },
    options: [
      { optionId: "yes", kind: "allow_once" },
      ...(tool === undefined
        ? []
        : [{ optionId: "always", kind: "allow_always" }]),
      { optionId: "no", kind: "reject_once" },
    ],
  });
  return {
    turn: session.turn(),
    answers,
    change: (files) => {
      update(asking, {
        toolCallId: call.toolCallId,
        sessionUpdate: "tool_call_update",
        locations: locations(files),
      });
    },
    stop: () => {
      session.abandon();
    },
  };
};

/** `turn` asked about its call, then answered once `meanwhile` ran. */
const answered = async (
  { turn, stop }: ReturnType<Drive>,
  decision: "approve" | "approve_for_session",
  meanwhile: () => void = () => undefined,
) => {
  const source = turn.events[Symbol.asyncIterator]();
  const events: HarnessEvent[] = [];
  for (;;) {
    const next = await source.next();
    if (next.done === true) {
      throw new Error(`The turn asked nothing: ${JSON.stringify(events)}`);
    }
    events.push(next.value);
    if (next.value.type === "approval.requested") {
      meanwhile();
      const taken = await turn.respond({
        type: "approval",
        requestId: next.value.request.requestId,
        decision,
      });
      expect(Result.isOk(taken)).toBe(true);
      break;
    }
  }
  // What the answer emitted is there already; the turn itself goes on.
  const after: HarnessEvent[] = [];
  for (;;) {
    const next = await source.next();
    if (next.done === true) {
      break;
    }
    after.push(next.value);
    if (next.value.type === "interaction.resolved") {
      break;
    }
  }
  stop();
  return { events, after };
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
        metadata: v.object({ scope: chatLocalRunApprovalScopeSchema }),
      }),
    ),
  }),
});

/** What the turn's approval leaves the computer with. */
const sentScope = async (
  events: readonly HarnessEvent[],
): Promise<ChatLocalRunKnownApprovalScope> => {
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
  const scope =
    pause?.success === true
      ? pause.output.outcome.interrupts[0]?.metadata.scope
      : undefined;
  if (scope?.type !== "known") {
    throw new Error("The approval said nothing of its scope");
  }
  return scope;
};
const sentPaths = async (events: readonly HarnessEvent[]) =>
  (await sentScope(events)).paths;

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
    "wide\u3000space.md",
    "wide space.md",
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

/**
 * How many files an approval is asked about, and in how many cases. Every
 * folder on the way to each file is looked up, so the long lists are split:
 * each test then ends in time where a lookup is slow.
 */
const LISTS = [
  { files: "1 to 4", minLength: 1, maxLength: 4, numRuns: 30 },
  { files: "51 to 57", minLength: 51, maxLength: 57, numRuns: 10 },
  { files: "58 to 64", minLength: 58, maxLength: 64, numRuns: 10 },
  { files: "65 to 70", minLength: 65, maxLength: 70, numRuns: 10 },
] as const;
const LISTS_BY_FOLDER = (["run", "child"] as const).flatMap((folder) =>
  LISTS.map((list) => ({ ...list, folder })),
);

describe.each(ADAPTERS)("an approval of $name", ({ name, drive, worksIn }) => {
  describe.each(LISTS_BY_FOLDER)(
    "$files files from the $folder folder, $numRuns cases",
    ({ folder, minLength, maxLength, numRuns }) => {
      test("names every file it lets the call touch, and no other", async () => {
        await assertProperty(
          "names every file it lets the call touch, and no other",
          fc.property(
            fc.array(file, { minLength: 1, maxLength: 3 }),
            fc.array(file, { minLength, maxLength }),
            async (opened, asked) => {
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
              expect(shown.map(meant).toSorted()).toEqual(
                [...decided].toSorted(),
              );
            },
          ),
          { numRuns },
        );
      });
    },
  );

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

/** Paths whose place only their reader knows. */
const placedByReader = fc
  .record({
    start: fc.oneof(
      fc.constantFrom(
        "~/",
        "~\\",
        "~root/",
        "~root",
        " ~/",
        "file:",
        "FILE:///",
      ),
      fc
        .tuple(
          fc.constantFrom("", " "),
          fc.stringMatching(/^[A-Za-z_]\w{0,8}$/u),
          fc.constantFrom("$A", `\${A}`, "$env:A", "%A%"),
          fc.constantFrom("/", "\\"),
        )
        .map(
          ([space, name, form, separator]) =>
            `${space}${form.replace("A", () => name)}${separator}`,
        ),
      fc.stringMatching(/^[a-z][a-z0-9+.-]{1,8}:\/\/$/u),
    ),
    rest: fc.array(
      fc.constantFrom("a.md", ".zshrc", ".ssh", "child", "..", "."),
      { maxLength: 4 },
    ),
  })
  .map(({ start, rest }) => `${start}${rest.join("/")}`);

/** The same with nothing after it. */
const placedByReaderAlone = fc.constantFrom(
  "~",
  "$HOME",
  `\${HOME}`,
  "$env:HOME",
  "%USERPROFILE%",
);

describe("a path only its reader can place", () => {
  /** That a step is asked about and not let through, with `given` as written. */
  const isAsked = async (drive: Drive, call: Asked, given: string) => {
    const { turn, answers, stop } = drive(call);
    // Let through or refused, it would have its answer by now.
    expect(answers).toEqual([]);
    const sent = await sentPaths(await untilAsked(turn));
    stop();
    expect(answers).toEqual([]);
    expect(sent).toContain(spelledOutName(given));
  };

  test("is asked about as written by every agent", async () => {
    await assertProperty(
      "is asked about as written by every agent",
      fc.property(
        fc.constantFrom(...ADAPTERS),
        fc.oneof(placedByReaderAlone, placedByReader),
        async ({ drive }, given) => {
          await isAsked(
            drive,
            { opened: ["a.md"], asked: [given], cwd: WORKSPACE },
            given,
          );
        },
      ),
    );
  });

  test.each([
    ["read", "ask", "main"],
    ["read", "ask", "child"],
    ["edit", "auto", "main"],
    ["edit", "auto", "child"],
    ["move", "auto", "main"],
    ["move", "auto", "child"],
  ] as const)(
    "asks for a %s in %s, %s session",
    async (kind, approvals, session) => {
      const given = "~/.zshrc";
      await isAsked(
        acp,
        {
          opened: ["a.md"],
          asked: kind === "move" ? ["a.md", given] : [given],
          cwd: path.join(WORKSPACE, "child"),
          step: { kind, approvals, session, by: "location" },
        },
        given,
      );
    },
  );

  test("is asked about in every kind of ACP step, at each level and session", async () => {
    await assertProperty(
      "is asked about in every kind of ACP step, at each level and session",
      fc.property(
        fc.record({
          kind: fc.constantFrom("read", "edit", "move"),
          approvals: fc.constantFrom("ask", "auto"),
          session: fc.constantFrom("main", "child"),
          by: fc.constantFrom("location", "input", "diff"),
        }),
        fc.oneof(placedByReaderAlone, placedByReader),
        async (step, given) => {
          await isAsked(
            acp,
            {
              opened: ["a.md"],
              asked: step.kind === "move" ? ["a.md", given] : [given],
              cwd: path.join(WORKSPACE, "child"),
              step,
            },
            given,
          );
        },
      ),
    );
  });

  test("is told from a folder of that name wherever a step or card names it", async () => {
    const inside = path.join(WORKSPACE, "~", "a.md");
    expect(runRelativePath(inside, WORKSPACE)).toBe("./~/a.md");
    const { turn, stop } = claude({
      opened: [inside],
      asked: [inside],
      cwd: WORKSPACE,
      tool: { name: "Read", input: { file_path: inside } },
    });
    const scope = await sentScope(await untilAsked(turn));
    stop();
    expect(scope.paths).toEqual(["./~/a.md"]);
    // The path is listed, so no field names it again.
    expect(scope.fields).toEqual([]);
  });

  test("is never a file or a pattern in the folder, on any system", () => {
    for (const disk of DISKS) {
      const system = systemOf(diskOf(disk));
      const cwd = `${disk.root}run`;
      const named = (given: string) =>
        approvalPathNames(touchedPaths([given], cwd, system), cwd, system);
      for (const given of [
        "~",
        "~/a",
        "~\\a",
        "~name/a",
        "~name",
        "~notes.txt",
        " ~name",
        "file:a",
        "xy://a",
        "$HOME",
        "$_a1/a",
        `\${HOME}/a`,
        "$env:HOME\\a",
        "%USERPROFILE%\\a",
        "%ProgramFiles(x86)%\\a",
        " $HOME/a",
      ]) {
        expect(touchedPaths([given], cwd, system)).toEqual([
          { type: "unplaced", path: given },
        ]);
        expect(touchedPattern(`${given}/*`, cwd, system)).toEqual({
          type: "unplaced",
          path: `${given}/*`,
        });
        expect(named(given)).toEqual([spelledOutName(given)]);
      }
      // Plain names, as Word gives its own files.
      for (const given of [
        "~$letter.docx",
        "a~/b",
        "file",
        "$letter.docx",
        "$5000 offer.docx",
        "$5/a",
        "50% share.docx",
        "100%.txt",
        "%.md",
        "%a/b",
        "a$HOME/b",
        "$RECYCLE.BIN",
      ]) {
        expect(touchedPaths([given], cwd, system)[0]?.type).toBe("located");
        expect(named(given)).toEqual([given]);
      }
      // A folder of that name reads as one in the run's folder.
      expect(named("./~/a")).toEqual(["./~/a"]);
      expect(named("./$HOME/a")).toEqual(["./$HOME/a"]);
      expect(named("./~notes.txt")).toEqual(["./~notes.txt"]);
    }
    expect(["C:\\run\\a", "C:/run/a", "C:a"].filter(isPlacedByReader)).toEqual(
      [],
    );
  });
});

describe.each(ADAPTERS)("an answer to an approval of $name", ({ drive }) => {
  const GIVEN_ANSWER = /"allow"|"accept"|"yes"/u;
  const REFUSED_ANSWER = /"deny"|"decline"|"no"/u;
  const refused = async (
    asked: ReturnType<Drive>,
    meanwhile: () => void,
    decision: "approve" | "approve_for_session" = "approve",
  ) => {
    const { after } = await answered(asked, decision, meanwhile);
    expect(JSON.stringify(asked.answers)).toMatch(REFUSED_ANSWER);
    expect(JSON.stringify(asked.answers)).not.toMatch(GIVEN_ANSWER);
    expect(after).toContainEqual({
      type: "notice",
      notice: { kind: "approval_changed" },
    });
    expect(after.at(-1)).toMatchObject({
      type: "interaction.resolved",
      closed: "withdrawn",
    });
  };

  test("reaches the call it was asked about", async () => {
    const asked = drive({ opened: ["a.md"], asked: ["b.md"], cwd: WORKSPACE });
    const { after } = await answered(asked, "approve");
    expect(JSON.stringify(asked.answers)).toMatch(GIVEN_ANSWER);
    expect(after.at(-1)).not.toHaveProperty("closed");
  });

  test("is not given to a call that names other files by then", async () => {
    const asked = drive({ opened: ["a.md"], asked: ["b.md"], cwd: WORKSPACE });
    const { change } = asked;
    if (change === null) {
      // The answer carries the call itself, or the request names all of it.
      asked.stop();
      return;
    }
    await refused(asked, () => {
      change(["b.md", "c.md"]);
    });
  });

  test("is not given to a call whose path leads elsewhere by then", async () => {
    const link = path.join(FOLDER, "moving");
    symlinkSync(path.join(FOLDER, "child"), link, "junction");
    try {
      await refused(
        drive({ opened: ["a.md"], asked: ["moving/b.md"], cwd: WORKSPACE }),
        () => {
          rmSync(link);
          symlinkSync(OUTSIDE, link, "junction");
        },
      );
    } finally {
      rmSync(link, { force: true });
    }
  });
});

describe("an answer to an approval of a stella tool", () => {
  const files = ["a.md"];
  const shownCall = (events: readonly HarnessEvent[]) => {
    const last = events.at(-1);
    return last?.type === "approval.requested" ? last.request : null;
  };

  test("in Codex is not given to a call with other arguments by then", async () => {
    const changing = (meanwhile: readonly string[]) => {
      const asked = codex("stella_tool")({
        opened: files,
        asked: files,
        cwd: WORKSPACE,
      });
      return {
        asked,
        done: answered(asked, "approve", () => asked.change?.(meanwhile)),
      };
    };
    const same = changing(files);
    const { events } = await same.done;
    expect(shownCall(events)).toMatchObject({
      kind: "mcp_tool",
      toolCall: { name: STELLA_TOOL, input: { files } },
      lasting: null,
    });
    expect(same.asked.answers).toEqual([
      { action: "accept", content: null, _meta: null },
    ]);

    const other = changing(["a.md", "b.md"]);
    const { after } = await other.done;
    expect(other.asked.answers).toEqual([
      { action: "decline", content: null, _meta: null },
    ]);
    expect(after).toContainEqual({
      type: "notice",
      notice: { kind: "approval_changed" },
    });
    expect(after.at(-1)).toMatchObject({ closed: "withdrawn" });
  });

  test("in Codex is not asked for a call other than the announced one", async () => {
    const { turn, answers, stop } = codex("stella_tool")({
      opened: files,
      asked: ["b.md"],
      cwd: WORKSPACE,
    });
    const events = await untilAsked(turn);
    stop();
    expect(events.at(-1)).toEqual({
      type: "notice",
      notice: { kind: "approval_not_shown" },
    });
    expect(answers).toEqual([
      { action: "decline", content: null, _meta: null },
    ]);
  });

  test("in Claude Code runs the arguments on the card, whatever the call opened with", async () => {
    const input = { files: ["b.md"] };
    const asked = claude({
      opened: files,
      asked: [],
      cwd: WORKSPACE,
      tool: { name: `mcp__stella__${STELLA_TOOL}`, input },
      suggestions: [
        {
          type: "addRules",
          behavior: "allow",
          destination: "session",
          rules: [{ toolName: `mcp__stella__${STELLA_TOOL}` }],
        },
      ],
    });
    const { events } = await answered(asked, "approve");
    expect(shownCall(events)).toMatchObject({
      kind: "mcp_tool",
      toolCall: { name: STELLA_TOOL, input },
      grants: [],
      options: [{ decision: "approve" }, { decision: "deny" }],
    });
    expect(asked.answers).toEqual([{ behavior: "allow", updatedInput: input }]);
  });
});

test("no harness offers an answer that outlasts one call of a stella tool", async () => {
  const input = { content: "Prefers short memos." };
  const call = { opened: [], asked: [], cwd: WORKSPACE };
  // Known to this build by its name, and not known yet.
  for (const tool of ["remember", "later_tool"]) {
    const name = `mcp__stella__${tool}`;
    const rules = [{ toolName: name }];
    const asks = [
      claude({
        ...call,
        tool: { name, input },
        suggestions: [
          {
            type: "addRules",
            behavior: "allow",
            destination: "session",
            rules,
          },
        ],
      }),
      acp({ ...call, tool: { name, input } }),
      acp({ ...call, tool: { name: `${tool} (stella MCP Server)`, input } }),
      acp({ ...call, tool: { name: tool, input } }),
      codex("stella_tool")(call),
    ];
    for (const { stop, turn } of asks) {
      const last = (await untilAsked(turn)).at(-1);
      stop();
      expect(last).toMatchObject({
        type: "approval.requested",
        request: {
          grants: [],
          lasting: null,
          options: [{ decision: "approve" }, { decision: "deny" }],
        },
      });
    }
  }
});

describe("what an approval allows beyond its one action", () => {
  const ASKED = { opened: ["a.md"], asked: ["a.md"], cwd: WORKSPACE };
  const RULE = {
    type: "addRules",
    behavior: "allow",
    destination: "localSettings",
    rules: [
      { toolName: "Bash", ruleContent: "git push:*" },
      { toolName: "WebSearch" },
    ],
  };
  const FOLDERS = {
    type: "addDirectories",
    directories: [OUTSIDE, "link"],
    destination: "localSettings",
  };

  test("is every rule and folder a session answer sends back, each named", async () => {
    const suggestions = [RULE, FOLDERS];
    const asked = claude({ ...ASKED, suggestions });
    const { events } = await answered(asked, "approve_for_session");
    const scope = await sentScope(events);
    expect(scope.paths).toEqual(["a.md"]);
    const by = "approve_for_session";
    expect(scope.grants).toEqual([
      { type: "rule", by, name: "Bash(git push:*)" },
      { type: "tool", by, name: "WebSearch" },
      { type: "folder", by, name: OUTSIDE },
    ]);
    expect(asked.answers).toMatchObject([
      {
        behavior: "allow",
        updatedPermissions: suggestions.map((suggestion) => ({
          ...suggestion,
          destination: "session",
        })),
      },
    ]);
  });

  test("leaves out of the card and the answer alike what it cannot name", async () => {
    const asked = claude({
      ...ASKED,
      suggestions: [
        RULE,
        { type: "setMode", mode: "acceptEdits" },
        { type: "removeRules", behavior: "deny", rules: RULE.rules },
        { ...RULE, behavior: "deny" },
        { ...RULE, rules: [{ ...RULE.rules[0], scope: "everywhere" }] },
      ],
    });
    const { events } = await answered(asked, "approve_for_session");
    expect((await sentScope(events)).grants).toHaveLength(2);
    expect(asked.answers).toEqual([
      {
        behavior: "allow",
        updatedInput: { paths: ["a.md"] },
        updatedPermissions: [{ ...RULE, destination: "session" }],
      },
    ]);
  });

  test("is not offered when it is too much to show, and the one action still is", async () => {
    const { turn, stop } = claude({
      ...ASKED,
      suggestions: [
        {
          ...RULE,
          rules: Array.from({ length: COUNT + 1 }, (_, index) => ({
            toolName: `tool-${String(index)}`,
          })),
        },
      ],
    });
    const asked = (await untilAsked(turn)).at(-1);
    stop();
    if (asked?.type !== "approval.requested") {
      throw new Error(`The turn asked nothing: ${JSON.stringify(asked)}`);
    }
    expect(asked.request.grants).toEqual([]);
    expect(asked.request.options.map(({ decision }) => decision)).toEqual([
      "approve",
      "deny",
    ]);
  });

  test("is a whole folder a change asks to open, apart from its files", async () => {
    const { turn, stop } = codex("file_change")({
      ...ASKED,
      grantRoot: OUTSIDE,
    });
    const scope = await sentScope(await untilAsked(turn));
    stop();
    expect(scope).toEqual({
      type: "known",
      paths: ["a.md"],
      command: null,
      fields: [
        {
          type: "change",
          kind: "add",
          path: "a.md",
          movedTo: null,
          content: "+x",
          hiddenLines: 0,
        },
      ],
      grants: [{ type: "folder", by: "approve", name: OUTSIDE }],
      lasting: { option: null },
    });
  });
});

describe("a command an approval runs", () => {
  const asks = async (command: string) => {
    const { turn, answers, stop } = codex("command")({
      opened: [],
      asked: [],
      cwd: WORKSPACE,
      command,
    });
    const events = await untilAsked(turn);
    stop();
    return { answers, events };
  };

  test("is carried whole, hidden characters spelled out", async () => {
    const command = `printf 'a  b'\n\t${"x".repeat(400)}\nrm -r \u202Edlo`;
    const { events } = await asks(command);
    expect((await sentScope(events)).command).toBe(
      command.replace("\u202E", "\\u{202e}"),
    );
  });

  test("is declined when it is too long to show", async () => {
    const { answers, events } = await asks(
      "x".repeat(CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH + 1),
    );
    expect(events.at(-1)).toEqual({
      type: "notice",
      notice: { kind: "approval_not_shown" },
    });
    expect(answers).toEqual([{ decision: "decline" }]);
  });
});

/** A value as the card reads it, shown whole. */
const shownValue = (name: string, value: string) => ({
  type: "value" as const,
  name,
  value,
  hiddenLines: 0,
});

describe("what a call was given", () => {
  const scopeOfTool = async (name: string, input: Record<string, unknown>) => {
    const { turn, stop } = claude({
      opened: [],
      asked: [],
      cwd: WORKSPACE,
      tool: { name, input },
    });
    const events = await untilAsked(turn);
    stop();
    const asked = events.at(-1);
    if (asked?.type !== "approval.requested") {
      throw new Error(`The turn asked nothing: ${JSON.stringify(asked)}`);
    }
    return { scope: await sentScope(events), call: asked.request.toolCall };
  };

  test("names the host a sandboxed command would reach", async () => {
    const { scope } = await scopeOfTool("SandboxNetworkAccess", {
      host: "files.example.com",
    });
    expect(scope.fields).toEqual([shownValue("host", "files.example.com")]);
  });

  test("shows a value that is empty where the step shows none", async () => {
    const { scope } = await scopeOfTool("SomeLaterTool", {
      target: null,
      filter: "",
      force: false,
      file_path: "a.md",
    });
    expect(scope.fields).toEqual([
      shownValue("target", "null"),
      shownValue("filter", '""'),
      shownValue("force", "false"),
      shownValue("file_path", "a.md"),
    ]);
  });

  test.each([
    { files: 5 },
    { paths: { recursive: true } },
    { paths: ["a.md", 5] },
  ])("shows a path field that holds more than paths: %j", async (more) => {
    const { scope } = await scopeOfTool("Grep", { pattern: "x", ...more });
    expect(scope.fields).toEqual(
      Object.entries(more).map(([name, value]) =>
        shownValue(name, JSON.stringify(value, null, 2)),
      ),
    );
  });

  test("shows each value its step draws once for another", async () => {
    const { scope } = await scopeOfTool("Grep", { pattern: "x", glob: "x" });
    expect(scope.fields).toEqual([shownValue("glob", "x")]);
  });

  test.each(["command", "file_change"] as const)(
    "holds what a later harness adds to its request about a %s",
    async (asks) => {
      const { turn, stop } = codex(asks)({
        opened: ["a.md"],
        asked: ["a.md"],
        cwd: WORKSPACE,
        more: {
          laterScope: { network: { enabled: true } },
          laterNothing: null,
        },
      });
      const { fields } = await sentScope(await untilAsked(turn));
      stop();
      expect(fields).toContainEqual(
        shownValue(
          "laterScope",
          JSON.stringify({ network: { enabled: true } }, null, 2),
        ),
      );
      expect(JSON.stringify(fields)).not.toContain("laterNothing");
    },
  );

  test("an approval holds all a native call was given", async () => {
    await assertProperty(
      "an approval holds all a native call was given",
      fc.property(
        fc.constantFrom(
          "SandboxNetworkAccess",
          "SomeLaterTool",
          "Bash",
          "Grep",
          "WebFetch",
          "WebSearch",
          "Agent",
        ),
        fc.dictionary(
          fc.constantFrom(
            "command",
            "pattern",
            "url",
            "query",
            "prompt",
            "description",
            "host",
            "file_path",
            "subagent_type",
            "later_field",
          ),
          fc.oneof(
            fc.stringMatching(/^[a-z][a-z ]{0,30}[a-z]$/u),
            fc.constantFrom(
              "two  spaces",
              "first line\nsecond line",
              `long ${"x".repeat(3000)}`,
            ),
          ),
          { minKeys: 1, maxKeys: 5 },
        ),
        async (name, input) => {
          const { scope, call } = await scopeOfTool(name, input);
          const step = {
            name: call.name,
            input: spelledOutValue(call.input),
          };
          const card = JSON.stringify([
            scope,
            localRunToolView({ ...step, output: undefined }),
            localRunProposedPlan(step),
          ]);
          for (const [field, value] of Object.entries(input)) {
            // A path is one line in its list, a line break in it spelled out.
            const drawn =
              field === "file_path"
                ? value.replaceAll("\n", () => String.raw`\u{a}`)
                : value;
            expect(card).toContain(JSON.stringify(drawn));
          }
        },
      ),
    );
  });

  test("is declined when it is too much to show", async () => {
    const { turn, answers, stop } = claude({
      opened: [],
      asked: [],
      cwd: WORKSPACE,
      tool: {
        name: "SomeLaterTool",
        input: {
          text: "x".repeat(CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters),
        },
      },
    });
    const events = await untilAsked(turn);
    stop();
    expect(events.at(-1)).toEqual({
      type: "notice",
      notice: { kind: "approval_not_shown" },
    });
    expect(answers).toMatchObject([{ behavior: "deny" }]);
  });
});

describe("what a change does to its files", () => {
  const changesOf = async (drive: ReturnType<Drive>) => {
    const { fields } = await sentScope(await untilAsked(drive.turn));
    drive.stop();
    return fields;
  };

  test("is an edit's own lines, and what it was given beside them", async () => {
    writeFileSync(path.join(FOLDER, "there.md"), "old");
    const input = {
      file_path: "there.md",
      old_string: "old\n",
      new_string: "new",
    };
    const ask = { opened: [], asked: [], cwd: WORKSPACE };
    expect(
      await changesOf(
        claude({
          ...ask,
          tool: { name: "Edit", input: { ...input, replace_all: true } },
        }),
      ),
    ).toEqual([
      {
        type: "change",
        kind: "update",
        path: "there.md",
        movedTo: null,
        content: "@@\n-old\n+new",
        hiddenLines: 0,
      },
      shownValue("replace_all", "true"),
    ]);
  });

  test.each([
    { file: "there.md", kind: "update" },
    { file: "not-there.md", kind: "add" },
  ])("is $kind for a write to $file", async ({ file: name, kind }) => {
    writeFileSync(path.join(FOLDER, "there.md"), "old");
    const fields = await changesOf(
      claude({
        opened: [],
        asked: [],
        cwd: WORKSPACE,
        tool: { name: "Write", input: { file_path: name, content: "a\nb" } },
      }),
    );
    expect(fields).toMatchObject([
      { type: "change", kind, path: name, content: "+a\n+b" },
    ]);
  });

  test("is asked about a file of any length, with the lines left out counted", async () => {
    const lines = Array.from(
      { length: 20_000 },
      (_, at) => `line ${String(at)}`,
    );
    const [change] = await changesOf(
      claude({
        opened: [],
        asked: [],
        cwd: WORKSPACE,
        tool: {
          name: "Write",
          input: { file_path: "long.md", content: `${lines.join("\n")}\n` },
        },
      }),
    );
    if (change?.type !== "change") {
      throw new Error("The write shows no change");
    }
    const shown = change.content.split("\n");
    expect(shown).toEqual(
      lines.slice(0, shown.length).map((line) => `+${line}`),
    );
    expect(shown.length).toBeGreaterThan(1000);
    expect(change.hiddenLines).toBe(lines.length - shown.length);
  });

  const lineCount = (text: string) =>
    text.length - text.replaceAll("\n", "").length + 1;

  test("a change shows every line or counts it, whatever else it changes", async () => {
    await assertProperty(
      "a change shows every line or counts it, whatever else it changes",
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              lines: fc.integer({ min: 1, max: 3000 }),
              width: fc.constantFrom(1, 40),
            }),
            fc.record({
              lines: fc.integer({ min: 1, max: 3 }),
              width: fc.constantFrom(0, 50_000),
            }),
          ),
          { minLength: 1, maxLength: 5 },
        ),
        (files) => {
          const contents = files.map(({ lines, width }) =>
            Array.from({ length: lines }, () => "x".repeat(width)).join("\n"),
          );
          const spots = files.map((_, at) => ({
            type: "located" as const,
            path: path.join(FOLDER, `${String(at)}.md`),
          }));
          const scope = approvalScope(
            {
              toolCall: { id: "call", name: "file_change", input: {} },
              paths: spots,
              fields: contents.flatMap((content, at) => {
                const place = spots[at];
                return place === undefined
                  ? []
                  : [
                      {
                        type: "change" as const,
                        kind: "delete" as const,
                        path: place,
                        movedTo: null,
                        content,
                      },
                    ];
              }),
              grants: [],
              lasting: null,
            },
            WORKSPACE,
          );
          expect(fitsLocalRunApproval(scope)).toBe(true);
          const { changes, paths } = localRunApprovalListing(scope);
          expect(paths).toEqual([]);
          expect(changes).toHaveLength(files.length);
          for (const [at, change] of changes.entries()) {
            const whole = contents[at] ?? "";
            const total = lineCount(whole);
            expect(change.kind).toBe("delete");
            if (change.hiddenLines === 0) {
              expect(change.content).toBe(whole);
              continue;
            }
            const start = change.content.replace(/…$/u, "");
            expect(whole.startsWith(start)).toBe(true);
            const wholeLines =
              change.content.endsWith("…") || change.content === ""
                ? 0
                : lineCount(change.content);
            expect(wholeLines + change.hiddenLines).toBeGreaterThanOrEqual(
              total,
            );
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("a pattern", () => {
  test("follows a link before a parent folder, and stays as asked where it cannot", () => {
    const up = path.dirname(OUTSIDE);
    expect(touchedPattern("link/../*.md", WORKSPACE)).toEqual({
      type: "pattern",
      path: path.join(up, "*.md"),
    });
    for (const unknown of ["missing/../*.md", "*/../../*.md"]) {
      const touched = touchedPattern(unknown, WORKSPACE);
      expect(touched).toEqual({ type: "unplaced", path: unknown });
      expect(approvalPathNames([touched], WORKSPACE)).toEqual([`…/${unknown}`]);
    }
  });
});

/**
 * A disk held in memory, under either system's path rules: which folders and
 * files exist below `root`, and where its links lead, each as the names on
 * the way to it.
 */
type Disk = {
  root: string;
  pathApi: PathSystem["pathApi"];
  entries: ReadonlyMap<string, readonly string[] | "real">;
};
const DISKS = [
  { root: "/", pathApi: path.posix },
  { root: "C:\\", pathApi: path.win32 },
  { root: "\\\\server\\share\\", pathApi: path.win32 },
] as const;
const key = (names: readonly string[]) => names.join("/");

/** Where `names` lead one after the other; `null` past what does not exist. */
const walked = (
  { entries }: Disk,
  names: readonly string[],
): { at: readonly string[]; missing: boolean } | null => {
  let at: readonly string[] = [];
  let missing = false;
  for (const name of names) {
    if (name === "..") {
      if (missing) {
        return null;
      }
      at = at.slice(0, -1);
      continue;
    }
    if (name === ".") {
      continue;
    }
    const next = [...at, name];
    const entry: readonly string[] | "real" | undefined = missing
      ? undefined
      : entries.get(key(next));
    missing = entry === undefined;
    at = entry === undefined || entry === "real" ? next : entry;
  }
  return { at, missing };
};

/** The disk as the walk under test reads it, refusing a path of no disk. */
const systemOf = (disk: Disk): PathSystem => ({
  pathApi: disk.pathApi,
  realPath: (given) => {
    if (!given.startsWith(disk.root)) {
      throw new Error(`${given} is not on ${disk.root}`);
    }
    const names = given
      .slice(disk.root.length)
      .split(disk.pathApi.sep)
      .filter((name) => name !== "");
    const found = walked(disk, names);
    return found === null || found.missing
      ? null
      : `${disk.root}${found.at.join(disk.pathApi.sep)}`;
  },
});

const diskOf = ({ root, pathApi }: (typeof DISKS)[number]): Disk => ({
  root,
  pathApi,
  entries: new Map<string, readonly string[] | "real">([
    ["run", "real"],
    ["run/a", "real"],
    ["run/a/b", "real"],
    ["run/out", ["other", "b"]],
    ["other", "real"],
    ["other/b", "real"],
    ["other/back", ["run"]],
  ]),
});

describe("a path", () => {
  test("an approval path leads where its system walks it", async () => {
    await assertProperty(
      "an approval path leads where its system walks it",
      fc.property(
        fc.constantFrom(...DISKS),
        fc.array(
          fc.constantFrom("run", "a", "b", "out", "other", "back", "..", "."),
          { maxLength: 8 },
        ),
        fc.array(fc.nat(1), { minLength: 8, maxLength: 8 }),
        fc.constantFrom("absolute", "relative"),
        (kind, names, separators, spelled) => {
          const disk = diskOf(kind);
          const system = systemOf(disk);
          const { root, pathApi } = disk;
          // Windows takes either separator, each as often as it likes.
          const written = names
            .map((name, index) =>
              index === 0
                ? name
                : `${separators[index] === 1 ? "/" : pathApi.sep}${name}`,
            )
            .join("");
          const cwd = `${root}run`;
          const given = spelled === "absolute" ? `${root}${written}` : written;
          const from = spelled === "absolute" ? names : ["run", ...names];
          const expected = walked(disk, from);
          const place =
            expected === null
              ? null
              : `${root}${expected.at.join(pathApi.sep)}`;
          if (given === "") {
            return;
          }
          expect(touchedPaths([given], cwd, system)).toEqual([
            place === null
              ? { type: "unplaced", path: given }
              : { type: "located", path: place },
          ]);
          const pattern = given.endsWith("/") ? `${given}*` : `${given}/*`;
          expect(touchedPattern(pattern, cwd, system)).toEqual(
            place === null
              ? { type: "unplaced", path: pattern }
              : { type: "pattern", path: pathApi.join(place, "*") },
          );
        },
      ),
    );
  });

  test("on Windows is named by its place, or as asked where that is unknown", () => {
    const system = systemOf(diskOf(DISKS[1]));
    const names = (given: string) =>
      approvalPathNames(
        touchedPaths([given], "C:\\run", system),
        "C:\\run",
        system,
      );
    expect(followedPath("C:\\work\\a.md", system)).toBe("C:\\work\\a.md");
    expect(names("C:\\run\\a\\x.md")).toEqual(["a/x.md"]);
    expect(names("a/../x.md")).toEqual(["x.md"]);
    expect(names("C:\\work\\a.md")).toEqual(["C:\\work\\a.md"]);
    // Each depends on a drive's or the process's current folder.
    expect(names("C:a.md")).toEqual(["C:a.md"]);
    expect(names("\\work\\a.md")).toEqual(["\\work\\a.md"]);
  });
});

describe("a name", () => {
  test("spells out every space but the plain one", () => {
    const spaces = Array.from({ length: 0x1_00_00 }, (_, code) =>
      String.fromCodePoint(code),
    ).filter((character) => /\p{Zs}/u.test(character) && character !== " ");
    expect(spaces.length).toBeGreaterThan(10);
    const named = approvalPathNames(
      ["a b.md", ...spaces.map((space) => `a${space}b.md`)].map((name) => ({
        type: "located",
        path: path.join(WORKSPACE, name),
      })),
      WORKSPACE,
    );
    expect(new Set(named).size).toBe(spaces.length + 1);
    expect(named.filter((name) => /\p{Zs}/u.test(name))).toHaveLength(1);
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
      requestWhile: unused,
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
    return { answers, events };
  };

  test("names each folder, pattern and whole disk it opens", async () => {
    const { events } = await permissionsAsked({
      read: ["child"],
      write: [OUTSIDE],
      entries: [
        { path: { type: "glob_pattern", pattern: "**/*.md" }, access: "read" },
        { path: { type: "special", value: { kind: "root" } }, access: "read" },
        {
          path: {
            type: "special",
            value: { kind: "project_roots", subpath: "~/a" },
          },
          access: "read",
        },
      ],
    });
    expect(await sentPaths(events)).toEqual([
      "child",
      OUTSIDE,
      path.parse(ROOT).root,
      "~/a",
      "**/*.md",
    ]);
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
