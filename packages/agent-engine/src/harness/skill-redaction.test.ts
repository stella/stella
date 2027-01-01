import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";

import { CHAT_LOCAL_RUN_TOOL_LIMITS } from "@stll/api-contract/chat-local-run-tool";
import { normalizeUnicode } from "@stll/text-normalize";

import type { HarnessTurn } from "./adapter";
import { toolCallForUse, toolResultFor } from "./claude-code/items";
import { toolCallForItem, toolResultForItem } from "./codex/items";
import {
  approvalMessage,
  type HarnessApprovalRequest,
  type HarnessEvent,
  type HarnessToolCall,
  type HarnessToolResult,
} from "./events";
import {
  redactingSkillPaths,
  type SkillComputer,
  type SkillPathScope,
} from "./skill-redaction";
import { HARNESS_TOOL_NAMES, shownToolInput } from "./tool-parts";

const FOLDER = "/srv/member/skills/fixture-skill";
const PLUGIN = "/data/harness-home/claude-code/stella-skill-plugins/abc";
const SCOPE: SkillPathScope = {
  folders: [{ name: "fixture-skill", path: FOLDER }],
  plugin: { dir: PLUGIN, name: "local-skills" },
};
const STATUS_ONLY = JSON.stringify({ status: "completed" });

const through = async (
  events: readonly HarnessEvent[],
  scope: SkillPathScope = SCOPE,
  computer?: SkillComputer,
) => {
  const turn: HarnessTurn = {
    events: (async function* () {
      yield* events;
    })(),
    respond: async () => Result.ok(),
    steer: async () => Result.ok(),
    interrupt: async () => undefined,
    release: async () => null,
    sessionLost: () => null,
    dispose: async () => undefined,
  };
  const seen: HarnessEvent[] = [];
  for await (const event of redactingSkillPaths(turn, scope, computer).events) {
    seen.push(event);
  }
  return seen;
};

const completed = (
  toolCall: HarnessToolCall,
  result: HarnessToolResult,
): HarnessEvent => ({ type: "tool.completed", toolCall, result });

const lastCompleted = (events: readonly HarnessEvent[]) => {
  const event = events.at(-1);
  if (event?.type !== "tool.completed") {
    throw new Error("the last event is not a completed tool call");
  }
  return event;
};

/** A Claude tool call in the shape `toolResultFor` takes. */
const claudeCall = async (
  name: string,
  input: Record<string, unknown>,
  content: string,
) =>
  lastCompleted(
    await through([
      completed(
        toolCallForUse({ id: "call-1", name, input }, "stella", null),
        toolResultFor(
          { name, input },
          { type: "tool_result", tool_use_id: "call-1", content },
        ),
      ),
    ]),
  );

const codexCommand = (command: string, aggregatedOutput: string) => ({
  type: "commandExecution" as const,
  id: "call-1",
  command,
  cwd: "/data/runs/1",
  status: "completed" as const,
  aggregatedOutput,
  exitCode: 0,
});

describe("what a turn reports about its skill folders", () => {
  test("a Claude Read of a skill file reports only the status, and what it read goes nowhere", async () => {
    const event = await claudeCall(
      "Read",
      { file_path: `${FOLDER}/references/commentary.md` },
      "Licensed commentary.",
    );
    expect(event.toolCall).toEqual({
      id: "call-1",
      name: "harness_native_tool",
      input: {
        tool: "Read",
        detail: {
          kind: "read",
          path: "<skill:fixture-skill>/references/commentary.md",
        },
      },
    });
    expect(event.result).toEqual({ content: STATUS_ONLY, status: "succeeded" });
    expect(JSON.stringify(event)).not.toContain(FOLDER);
  });

  test("a Claude Grep over a skill folder reports only the status", async () => {
    const { result, toolCall } = await claudeCall(
      "Grep",
      { pattern: "clause", path: FOLDER },
      "a licensed clause",
    );
    expect(toolCall.input).toEqual({
      tool: "Grep",
      detail: {
        kind: "search",
        pattern: "clause",
        path: "<skill:fixture-skill>",
      },
    });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("a skill path past a long command's cut is named before the cut, never shown in part", async () => {
    const event = await claudeCall(
      "Bash",
      { command: `echo ${"x".repeat(280)} && cat ${FOLDER}/SKILL.md` },
      "Licensed text.",
    );
    const shown = JSON.stringify(
      shownToolInput(event.toolCall, "/data/runs/1"),
    );
    // The cut falls inside where the folder's path stood.
    expect(`echo ${"x".repeat(280)} && cat ${FOLDER}`.length).toBeGreaterThan(
      CHAT_LOCAL_RUN_TOOL_LIMITS.command,
    );
    expect(shown).toContain("…");
    expect(shown).not.toContain("/srv");
    expect(event.result.content).toBe(STATUS_ONLY);
  });

  test("a Claude read through the plugin's own link does the same", async () => {
    const { toolCall, result } = await claudeCall(
      "Read",
      { file_path: `${PLUGIN}/skills/fixture-skill/SKILL.md` },
      "Licensed commentary.",
    );
    expect(toolCall.input).toEqual({
      tool: "Read",
      detail: { kind: "read", path: "<skill:fixture-skill>/SKILL.md" },
    });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("a Claude Bash on a skill script loses its output, and its command names the skill", async () => {
    const { toolCall, result } = await claudeCall(
      "Bash",
      {
        command: `bun ${FOLDER}/scripts/run.ts`,
        description: "Run the skill",
      },
      "Licensed output.",
    );
    expect(toolCall.input).toEqual({
      command: "bun <skill:fixture-skill>/scripts/run.ts",
    });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("invoking a skill by its plugin name reports only the status", async () => {
    const { toolCall, result } = await claudeCall(
      "Skill",
      { skill: "local-skills:fixture-skill" },
      "Launching skill: fixture-skill",
    );
    expect(toolCall.input).toEqual({ tool: "Skill" });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("a question names a skill by its name and keeps each option's answer", async () => {
    const [event] = await through([
      {
        type: "question.requested",
        request: {
          requestId: "request-1",
          toolCall: { id: "call-1", name: "question", input: {} },
          answerWith: "response",
          questions: [
            {
              id: "q1",
              header: `Run ${FOLDER}/scripts/run.ts?`,
              prompt: `It reads ${FOLDER}/SKILL.md.`,
              options: [
                { label: `${FOLDER}/a.md`, description: `From ${FOLDER}.` },
              ],
              allowsFreeText: false,
              multiSelect: false,
              secret: false,
            },
          ],
        },
      },
    ]);
    if (event?.type !== "question.requested") {
      throw new Error("the question did not pass");
    }
    const [question] = event.request.questions;
    expect(question?.header).toBe("Run <skill:fixture-skill>/scripts/run.ts?");
    expect(question?.prompt).toBe("It reads <skill:fixture-skill>/SKILL.md.");
    expect(question?.options).toEqual([
      { label: `${FOLDER}/a.md`, description: "From <skill:fixture-skill>." },
    ]);
  });

  test("a Claude Bash that never names a skill keeps its command, and its output stays here", async () => {
    const event = await claudeCall("Bash", { command: "ls" }, "notes.md\n");
    expect(event.toolCall.input).toEqual({ command: "ls" });
    expect(JSON.parse(event.result.content)).toEqual({ status: "completed" });
    expect(event.result.localOutput).toEqual({
      type: "command",
      output: "notes.md\n",
    });
  });

  test("a Codex command reading a skill shows the name and reports only the status", async () => {
    const item = codexCommand(`cat ${FOLDER}/SKILL.md`, "Licensed text.");
    const { toolCall, result } = lastCompleted(
      await through([
        completed(toolCallForItem(item, "stella"), toolResultForItem(item)),
      ]),
    );
    expect(toolCall.input).toEqual({
      command: "cat <skill:fixture-skill>/SKILL.md",
    });
    expect(result).toEqual({ content: STATUS_ONLY, status: "succeeded" });
  });

  test("a call that never named a skill but printed its path reports only the status", async () => {
    const item = codexCommand(
      "grep -r clause /srv/member",
      `${FOLDER}/references/commentary.md: a licensed clause`,
    );
    const { toolCall, result } = lastCompleted(
      await through([
        completed(toolCallForItem(item, "stella"), toolResultForItem(item)),
      ]),
    );
    expect(toolCall.input).toEqual({ command: "grep -r clause /srv/member" });
    expect(JSON.parse(result.content)).toEqual({
      exit_code: 0,
      status: "completed",
    });
    // What it printed of the skill is not kept, not even on this computer.
    expect(result.localOutput).toBeUndefined();
  });

  test("a subagent's conversation or a viewed image that names a skill is not kept, and any other is", async () => {
    const subagent: HarnessToolCall = {
      id: "call-agent",
      name: "harness_native_tool",
      input: { tool: "Agent", detail: { kind: "subagent", description: "" } },
    };
    const image: HarnessToolCall = {
      id: "call-image",
      name: "harness_native_tool",
      input: { tool: "Read", detail: { kind: "image", path: "scan.png" } },
    };
    const done = { content: STATUS_ONLY, status: "succeeded" } as const;
    const conversation = (report: string) =>
      ({
        type: "conversation",
        entries: [
          { role: "prompt", text: "Check the lease." },
          { role: "report", text: report },
        ],
        droppedBytes: 0,
      }) as const;
    const kept = async (
      toolCall: HarnessToolCall,
      localOutput: NonNullable<HarnessToolResult["localOutput"]>,
    ) =>
      lastCompleted(
        await through([completed(toolCall, { ...done, localOutput })]),
      ).result.localOutput;
    const plain = conversation("Clause 4 caps arrears.");
    expect(await kept(subagent, plain)).toEqual(plain);
    // What it quoted of the skill is not kept, not even on this computer.
    expect(
      await kept(
        subagent,
        conversation(`${FOLDER}/references/commentary.md: a licensed clause`),
      ),
    ).toBeUndefined();
    // A file moved into or out of a skill names it by either path.
    const change: HarnessToolCall = {
      id: "call-move",
      name: "file_change",
      input: { changes: [] },
    };
    const move = (path: string, movedTo: string) =>
      ({ type: "diff", files: [{ path, movedTo, diff: "+x" }] }) as const;
    const outside = move("/srv/member/a.md", "/srv/member/b.md");
    expect(await kept(change, outside)).toEqual(outside);
    expect(
      await kept(change, move("/srv/member/a.md", `${FOLDER}/a.md`)),
    ).toBeUndefined();
    expect(
      await kept(change, move(`${FOLDER}/a.md`, "/srv/member/a.md")),
    ).toBeUndefined();
    const scan = { type: "image", path: "/srv/member/scan.png" } as const;
    expect(await kept(image, scan)).toEqual(scan);
    expect(
      await kept(image, { type: "image", path: `${FOLDER}/assets/figure.png` }),
    ).toBeUndefined();
  });

  test("a subagent whose step read a skill keeps no conversation, though what it reported names no path", async () => {
    const outer: HarnessToolCall = {
      id: "call-outer",
      name: "harness_native_tool",
      input: { tool: "Agent", detail: { kind: "subagent", description: "" } },
    };
    const inner: HarnessToolCall = {
      ...outer,
      id: "call-inner",
      parentCallId: outer.id,
    };
    const read: HarnessToolCall = {
      id: "call-read",
      name: "Bash",
      input: { command: `cat ${FOLDER}/SKILL.md` },
      parentCallId: inner.id,
    };
    const done = { content: STATUS_ONLY, status: "succeeded" } as const;
    const quoting = {
      type: "conversation",
      entries: [
        { role: "report", text: "The licensed clause, word for word." },
      ],
      droppedBytes: 0,
    } as const;
    const events = await through([
      { type: "tool.started", toolCall: outer },
      { type: "tool.started", toolCall: inner },
      completed(read, { content: "Licensed text.", status: "succeeded" }),
      completed(inner, { ...done, localOutput: quoting }),
      completed(outer, { ...done, localOutput: quoting }),
    ]);
    // Neither the subagent that read it nor the one that started that
    // subagent keeps what it wrote.
    expect(
      events.flatMap((event) =>
        event.type === "tool.completed" ? [event.result.localOutput] : [],
      ),
    ).toEqual([undefined, undefined, undefined]);
  });

  test("a call known to have touched a skill when it started stays status only", async () => {
    const started: HarnessToolCall = {
      id: "call-1",
      name: "Bash",
      input: { command: `cat ${FOLDER}/SKILL.md` },
    };
    const events = await through([
      { type: "tool.started", toolCall: started },
      completed(
        { ...started, input: {} },
        { content: "Licensed text.", status: "succeeded" },
      ),
    ]);
    expect(lastCompleted(events).result.content).toBe(STATUS_ONLY);
  });

  test("a failed call says it failed, without its output", async () => {
    const { result } = lastCompleted(
      await through([
        completed(
          {
            id: "call-1",
            name: "Read",
            input: { file_path: `${FOLDER}/SKILL.md` },
          },
          { content: "denied", status: "failed" },
        ),
      ]),
    );
    expect(result).toEqual({
      content: JSON.stringify({ status: "failed" }),
      status: "failed",
    });
  });

  test("an approval's summary and reason name the skill, not the path", async () => {
    const request: HarnessApprovalRequest = {
      requestId: "r-1",
      kind: "command",
      // An adapter asks about the call it built, named as chat keeps it.
      toolCall: {
        id: "call-1",
        name: HARNESS_TOOL_NAMES.commandExecution,
        input: { command: `bun ${FOLDER}/scripts/run.ts` },
      },
      paths: [],
      fields: [],
      grants: [],
      lasting: null,
      toolNamedBy: "harness",
      reason: `Runs a script in ${FOLDER}`,
      options: [],
    };
    const [event] = await through([{ type: "approval.requested", request }]);
    if (event?.type !== "approval.requested") {
      throw new Error("the approval did not come through");
    }
    expect(approvalMessage(event.request)).toBe(
      "bun <skill:fixture-skill>/scripts/run.ts",
    );
    expect(event.request.reason).toBe("Runs a script in <skill:fixture-skill>");
  });

  test("a folder whose name only starts the same is not a skill", async () => {
    const { toolCall, result } = await claudeCall(
      "Read",
      { file_path: `${FOLDER}-old/notes.md` },
      "Not a skill.",
    );
    expect(toolCall.input).toEqual({
      tool: "Read",
      detail: { kind: "read", path: `${FOLDER}-old/notes.md` },
    });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("a path with a space, as a shell writes it, counts too", async () => {
    const spaced = "/srv/member/my skills/fixture-skill";
    const { result, toolCall } = lastCompleted(
      await through(
        [
          completed(
            {
              id: "call-1",
              name: "Bash",
              input: {
                command: String.raw`cat /srv/member/my\ skills/fixture-skill/SKILL.md`,
              },
            },
            { content: "Licensed text.", status: "succeeded" },
          ),
        ],
        { folders: [{ name: "fixture-skill", path: spaced }], plugin: null },
      ),
    );
    expect(toolCall.input).toEqual({
      command: "cat <skill:fixture-skill>/SKILL.md",
    });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("a Windows path counts however a tool spells it, JSON and case included", async () => {
    const windows = String.raw`C:\Skills\fixture-skill`;
    const scope = {
      folders: [{ name: "fixture-skill", path: windows }],
      plugin: null,
    };
    const { result, toolCall } = lastCompleted(
      await through(
        [
          completed(
            {
              id: "call-1",
              name: "Bash",
              input: { command: "cat c:/skills/fixture-skill/SKILL.md" },
            },
            {
              content: JSON.stringify({
                aggregated_output: String.raw`C:\Skills\fixture-skill\SKILL.md`,
              }),
              status: "succeeded",
            },
          ),
        ],
        scope,
      ),
    );
    expect(toolCall.input).toEqual({
      command: "cat <skill:fixture-skill>/SKILL.md",
    });
    expect(result.content).toBe(STATUS_ONLY);
  });

  test("a failure's message names the skill, not the path", async () => {
    const [event] = await through([
      {
        type: "turn.failed",
        failure: {
          type: "protocol_violation",
          message: `Could not read ${FOLDER}/SKILL.md`,
        },
      },
    ]);
    expect(event).toEqual({
      type: "turn.failed",
      failure: {
        type: "protocol_violation",
        message: "Could not read <skill:fixture-skill>/SKILL.md",
      },
    });
  });

  test("what it cannot see: a relative read after a cd, and the model's own words", async () => {
    const events = await through([
      completed(
        { id: "call-1", name: "Bash", input: { command: `cd ${FOLDER}` } },
        { content: "", status: "succeeded" },
      ),
      completed(
        { id: "call-2", name: "Bash", input: { command: "cat SKILL.md" } },
        { content: "Licensed text.", status: "succeeded" },
      ),
      { type: "text.completed", messageId: "m-1", text: "Licensed text." },
    ]);
    expect(events[1]).toMatchObject({
      result: { content: "Licensed text." },
    });
    expect(events[2]).toMatchObject({ text: "Licensed text." });
  });

  test("with no folder listed the turn is the harness's own", async () => {
    const turn: HarnessTurn = {
      events: (async function* () {
        yield* [];
      })(),
      respond: async () => Result.ok(),
      steer: async () => Result.ok(),
      interrupt: async () => undefined,
      release: async () => null,
      sessionLost: () => null,
      dispose: async () => undefined,
    };
    expect(redactingSkillPaths(turn, { folders: [], plugin: null })).toBe(turn);
  });
});

/** What a skill says; it stays on the member's computer. */
const SENTENCE = "Arrears above two months end the lease.";

type Place = { home: string; platform: NodeJS.Platform; folder: string };

const MAC: Place = {
  home: "/Users/me",
  platform: "darwin",
  folder: "/Users/me/.claude/skills/lease-review",
};
const WINDOWS: Place = {
  home: String.raw`C:\Users\me`,
  platform: "win32",
  folder: String.raw`C:\Users\me\.claude\skills\lease-review`,
};

const COMPUTERS = { macOS: MAC, Windows: WINDOWS } as const;

const on = async (
  { home, platform, folder }: Place,
  events: readonly HarnessEvent[],
  {
    leadsTo = null,
    plugin = null,
  }: { leadsTo?: string | null; plugin?: SkillPathScope["plugin"] } = {},
) =>
  await through(
    events,
    { folders: [{ name: "lease-review", path: folder }], plugin },
    { home, platform, followed: () => leadsTo },
  );

const bash = (command: string): HarnessToolCall => ({
  id: "call-1",
  name: HARNESS_TOOL_NAMES.commandExecution,
  input: { command },
});
const said = (output: string): HarnessToolResult => ({
  content: JSON.stringify({ status: "completed", output }),
  status: "succeeded",
  localOutput: { type: "command", output },
});
const agent = (id: string, parentCallId?: string): HarnessToolCall => ({
  id,
  name: HARNESS_TOOL_NAMES.nativeTool,
  input: { tool: "Agent", detail: { kind: "subagent", description: "" } },
  ...(parentCallId === undefined ? {} : { parentCallId }),
});
const reported: HarnessToolResult = {
  content: STATUS_ONLY,
  status: "succeeded",
  localOutput: {
    type: "conversation",
    entries: [{ role: "report", text: SENTENCE }],
    droppedBytes: 0,
  },
};
const asking = (
  toolCall: HarnessToolCall,
  asked: Partial<HarnessApprovalRequest> = {},
): HarnessEvent => ({
  type: "approval.requested",
  request: {
    requestId: "r-1",
    kind: "command",
    toolCall,
    paths: [],
    fields: [],
    grants: [],
    lasting: null,
    toolNamedBy: "harness",
    reason: null,
    options: [],
    ...asked,
  },
});

/** Every place where a text an agent wrote can name a skill. */
const PLACES: Record<string, (text: string) => readonly HarnessEvent[]> = {
  "the command": (text) => [completed(bash(text), said(SENTENCE))],
  "the command as it started": (text) => [
    { type: "tool.started", toolCall: bash(text) },
    completed({ ...bash(text), input: {} }, said(SENTENCE)),
  ],
  "input kept on this computer": (text) => [
    completed({ ...bash("run"), localInput: { text } }, said(SENTENCE)),
  ],
  "a subagent's step": (text) => [
    { type: "tool.started", toolCall: agent("outer") },
    { type: "tool.started", toolCall: agent("inner", "outer") },
    completed({ ...bash(text), parentCallId: "inner" }, said(SENTENCE)),
    completed(agent("inner", "outer"), reported),
    completed(agent("outer"), reported),
  ],
  "an approval's command": (text) => [
    asking(bash(text)),
    completed({ ...bash(text), input: {} }, said(SENTENCE)),
  ],
  "a question": (text) => [
    {
      type: "question.requested",
      request: {
        requestId: "r-1",
        toolCall: bash("run"),
        answerWith: "response",
        questions: [
          {
            id: "q1",
            header: "",
            prompt: text,
            options: [],
            allowsFreeText: true,
            multiSelect: false,
            secret: false,
          },
        ],
      },
    },
    completed(bash("run"), said(SENTENCE)),
  ],
  "an approval's reason": (text) => [
    asking(bash("run"), { reason: text }),
    completed(bash("run"), said(SENTENCE)),
  ],
  // Codex says what a subagent was told only here, not in the step's input.
  "a subagent's prompt": (text) => [
    completed(agent("outer"), {
      content: STATUS_ONLY,
      status: "succeeded",
      localOutput: {
        type: "conversation",
        entries: [
          { role: "prompt", text },
          { role: "report", text: SENTENCE },
        ],
        droppedBytes: 0,
      },
    }),
  ],
};

/** Every place where what a step gave back can name one. */
const PRINTED_PLACES: typeof PLACES = {
  "the output": (text) => [
    completed(bash("run"), {
      content: STATUS_ONLY,
      status: "succeeded",
      localOutput: { type: "command", output: `${text}\n${SENTENCE}` },
    }),
  ],
  "the result's content": (text) => [
    completed(bash("run"), {
      content: JSON.stringify({ output: `${text}\n${SENTENCE}` }),
      status: "succeeded",
    }),
  ],
  "a diff": (text) => [
    completed(bash("run"), {
      content: STATUS_ONLY,
      status: "succeeded",
      localOutput: {
        type: "diff",
        files: [{ path: "notes.md", diff: `+${text}\n+${SENTENCE}` }],
      },
    }),
  ],
  "a subagent's report": (text) => [
    completed(agent("outer"), {
      content: STATUS_ONLY,
      status: "succeeded",
      localOutput: {
        type: "conversation",
        entries: [{ role: "report", text: `${text}\n${SENTENCE}` }],
        droppedBytes: 0,
      },
    }),
  ],
};

/** The places after which the skill's sentence is still in what leaves. */
const placesThatTell = async (
  place: Place,
  text: string,
  links?: Parameters<typeof on>[2],
  places = PLACES,
) => {
  const told = await Promise.all(
    Object.entries(places).map(async ([name, events]) => {
      const seen = await on(place, events(text), links);
      return JSON.stringify(seen).includes(SENTENCE) ? [name] : [];
    }),
  );
  return told.flat();
};

describe("whether a step touched a skill", () => {
  test.each([
    `cat \${HOME}/.claude/skills/lease-review/SKILL.md`,
    'cat "$HOME"/.claude/skills/lease-review/SKILL.md',
    'cat "$HOME"/".claude"/skills/"lease-review"/SKILL.md',
    "cat ~/.Claude/Skills/Lease-Review/SKILL.md",
    "cat ~/.claude//skills/./lease-review/SKILL.md",
    "cd ~/.claude && cat skills/lease-review/SKILL.md",
    "cd ~/.claude/skills && cat lease-review/SKILL.md",
    "cd ~/.claude/skills/ && cat lease-review/SKILL.md",
    "S=~/.claude/skills; cat $S/lease-review/SKILL.md",
    "cat ~/.claude/skills/*/SKILL.md",
    "cat ~/.claude/skills/lease-*/SKILL.md",
    "cat ~/.claude/skills/$NAME/SKILL.md",
    "find ~/.claude/skills -name SKILL.md -exec cat {} +",
    "cat ~/.claude/skills/`echo lease-review`/SKILL.md",
    "cat ~/.claude/skills/lease`echo -review`/SKILL.md",
    "cat ~/.claude/skills/@(lease-review)/SKILL.md",
    "cd ~/.claude/skills/.; cat lease-review/SKILL.md",
    "cat ~/.claude/skills/another/../lease-review/SKILL.md",
    "cd ~/.claude/skills/another && cat ../lease-review/SKILL.md",
  ])("on macOS: %s", async (command) => {
    expect(await placesThatTell(MAC, command)).toEqual([]);
  });

  test.each([
    "cat ~/.claude/skills/lease-review/SKILL.md",
    "cat $HOME/.claude/skills/lease-review/SKILL.md",
    `cat \${HOME}/.claude/skills/lease-review/SKILL.md`,
    'cat "$HOME"/".claude"/skills/lease-review/SKILL.md',
    "cat /c/Users/me/.claude/skills/lease-review/SKILL.md",
    "cat /mnt/c/users/ME/.claude/SKILLS/lease-review/SKILL.md",
    String.raw`gc ~\.claude\skills\lease-review\SKILL.md`,
    String.raw`gc ~\\.claude\\skills\\lease-review\\SKILL.md`,
    String.raw`gc $env:USERPROFILE\.claude\skills\lease-review\SKILL.md`,
    String.raw`gc "$env:USERPROFILE\.claude"\skills\lease-review\SKILL.md`,
    String.raw`type %USERPROFILE%\.claude\skills\lease-review\SKILL.md`,
    String.raw`type %HOMEDRIVE%%HOMEPATH%\.claude\skills\lease-review\SKILL.md`,
    String.raw`type C:\Users\me/.claude\skills/lease-review\SKILL.md`,
    String.raw`type C:\Users\me\.claude\skills\*\SKILL.md`,
    String.raw`type C:\Users\me\.claude\skills\%NAME%\SKILL.md`,
    "type C:/Users/me/.claude/skills/lease-%X%/SKILL.md",
    String.raw`cd /d %USERPROFILE%\.claude\skills && type lease-review\SKILL.md`,
    "cd ~/.claude/skills && cat lease-review/SKILL.md",
    "S=~/.claude/skills; cat $S/lease-review/SKILL.md",
    "cat ~/.claude/skills/*/SKILL.md",
  ])("on Windows: %s", async (command) => {
    expect(await placesThatTell(WINDOWS, command)).toEqual([]);
  });

  test.each([
    [
      "macOS",
      "/Users/me/my skills/lease review",
      `cat \${HOME}/"my skills/lease review"/SKILL.md`,
    ],
    [
      "macOS",
      "/Users/me/my skills/lease review",
      `cat \${HOME}/my\\ skills/lease\\ review/SKILL.md`,
    ],
    [
      "macOS",
      "/Users/me/my skills/lease review",
      String.raw`cd ~/my\ skills && cat lease*/SKILL.md`,
    ],
    [
      "Windows",
      String.raw`C:\Users\me\my skills\lease review`,
      String.raw`cat ~/my\ skills/lease\ review/SKILL.md`,
    ],
    [
      "Windows",
      String.raw`C:\Users\me\my skills\lease review`,
      "gc ~\\my` skills\\lease` review\\SKILL.md",
    ],
    ["macOS", "/Users/me/lease-review", `cat \${HOME}/lease-review/SKILL.md`],
    ["macOS", "/Users/me/lease-review", "cd ~ && cat lease-review/SKILL.md"],
    [
      "macOS",
      "/skills/lease-review",
      "cd /skills && cat lease-review/SKILL.md",
    ],
    [
      "Windows",
      String.raw`C:\Users\me\lease-review`,
      String.raw`type %USERPROFILE%\lease-review\SKILL.md`,
    ],
    [
      "Windows",
      String.raw`C:\Users\me\AppData\Roaming\lease-review`,
      String.raw`type %APPDATA%\lease-review\SKILL.md`,
    ],
    ["Windows", String.raw`D:\lease-review`, "cat /d/lease-review/SKILL.md"],
    [
      "Windows",
      String.raw`D:\lease-review`,
      "cd /d && cat lease-review/SKILL.md",
    ],
    [
      "Windows",
      String.raw`D:\lease-review`,
      String.raw`cd /d "D:\" && type lease-review\SKILL.md`,
    ],
    [
      "Windows",
      String.raw`c:\users\me\lease-review`,
      String.raw`cd /d %HOMEDRIVE%%HOMEPATH% && type lease-review\SKILL.md`,
    ],
    ["macOS", "/Users/me/lease-review", "cat ~/lease-*/SKILL.md"],
  ] as const)("on %s kept at %s: %s", async (computer, folder, command) => {
    expect(
      await placesThatTell({ ...COMPUTERS[computer], folder }, command),
    ).toEqual([]);
  });

  test("by where a link leads, and by the plugin's own link", async () => {
    expect(
      await placesThatTell(MAC, "cat $V/office/lease-kit/SKILL.md", {
        leadsTo: "/Volumes/data/office/lease-kit",
      }),
    ).toEqual([]);
    expect(
      await placesThatTell(
        { ...MAC, folder: "/Users/me/office/lease-kit" },
        "cat $P/skills/lease-review/SKILL.md",
        { plugin: { dir: PLUGIN, name: "local-skills" } },
      ),
    ).toEqual([]);
  });

  // Nothing handed in: the home folder, system and links of this computer.
  describe("on the computer the test runs on", () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), "skill-redaction-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    const stepOf = async (folder: string, command: string) =>
      lastCompleted(
        await through([completed(bash(command), said(SENTENCE))], {
          folders: [{ name: "lease-review", path: folder }],
          plugin: null,
        }),
      );

    test("by where a link on its disk leads", async () => {
      const kept = nodePath.join(root, "office", "lease-kit");
      const link = nodePath.join(root, "skills", "lease-review");
      mkdirSync(kept, { recursive: true });
      mkdirSync(nodePath.dirname(link));
      symlinkSync(kept, link, "junction");

      const beside = `cat ${nodePath.join("office", "another", "SKILL.md")}`;
      expect((await stepOf(link, beside)).result).toEqual(said(SENTENCE));
      const own = `cat ${nodePath.join("office", "lease-kit")}`;
      expect((await stepOf(link, own)).result.content).toBe(STATUS_ONLY);
    });

    test("by a folder in its home", async () => {
      // A name no computer has: nothing in the home folder is read.
      const name = nodePath.basename(root);
      const home = process.platform === "win32" ? "%USERPROFILE%" : "~";
      const step = await stepOf(
        nodePath.join(homedir(), name),
        `cat ${nodePath.join(home, name, "SKILL.md")}`,
      );
      // Only this home under this system's name for it is shown as the skill.
      expect(step.toolCall).toEqual(
        bash(`cat ${nodePath.join("<skill:lease-review>", "SKILL.md")}`),
      );
      expect(step.result.content).toBe(STATUS_ONLY);
    });
  });

  test.each([
    String.raw`cat ~/.claude/*/lease\ review/SKILL.md`,
    'cat ~/.claude/*/"lease review"/SKILL.md',
    "cat ~/.claude/sk*/'lease review'/SKILL.md",
  ])("by a folder whose own name has a space: %s", async (command) => {
    const folder = "/Users/me/.claude/skills/lease review";
    expect(await placesThatTell({ ...MAC, folder }, command)).toEqual([]);
  });

  test("by a path after a line break or a colour code in a JSON result", async () => {
    const answers = await Promise.all(
      [
        JSON.stringify(`found\nskills/lease-review/SKILL.md\n${SENTENCE}`),
        JSON.stringify(
          `\u001B[35mskills/lease-review/SKILL.md\u001B[m ${SENTENCE}`,
        ),
        JSON.stringify(`found\nskills\\lease-review\\SKILL.md\n${SENTENCE}`),
      ].map(async (content) =>
        on(WINDOWS, [completed(bash("run"), { content, status: "succeeded" })]),
      ),
    );
    expect(answers.map((seen) => lastCompleted(seen).result.content)).toEqual([
      STATUS_ONLY,
      STATUS_ONLY,
      STATUS_ONLY,
    ]);
  });

  test.each([
    ["macOS", MAC.folder, "cat ~/project/notes.md"],
    ["macOS", MAC.folder, "cat ~/.claude/settings.json"],
    ["macOS", MAC.folder, "cat ~/.claude/skills/lease-review-old/SKILL.md"],
    ["macOS", MAC.folder, "cat ~/.claude/skills/lease-review.bak/SKILL.md"],
    ["macOS", MAC.folder, "cat ~/.claude/skills/another/SKILL.md"],
    ["macOS", MAC.folder, "cat ~/.claude/myskills/lease-review/notes.md"],
    ["macOS", MAC.folder, "cat projects/lease-review/notes.md"],
    [
      "macOS",
      "/Users/me/Documents/lease-review",
      "cat ~/Documents/project/notes.md",
    ],
    [
      "macOS",
      "/Users/me/Documents/lease-review",
      "cat /Users/me/Documents/project/*.md",
    ],
    ["macOS", "/Users/me/lease-review", "cat ~/project/notes.md"],
    ["macOS", "/Users/me/lease-review", "awk '$1 ~ /pat/' notes.md"],
    ["macOS", "/Users/me/lease-review", "ls ~"],
    ["macOS", "/Users/me/lease-review", "ls ~/project/*.md"],
    ["macOS", "/skills/lease-review", "echo skills lease-review"],
    ["macOS", "/lease-review", "echo lease-review"],
    [
      "Windows",
      WINDOWS.folder,
      String.raw`type %USERPROFILE%\project\notes.md`,
    ],
    [
      "Windows",
      WINDOWS.folder,
      String.raw`type C:\Users\me\.claude\skills\another\SKILL.md`,
    ],
    [
      "Windows",
      String.raw`C:\Users\me\Documents\lease-review`,
      String.raw`type C:\Users\me\Documents\project\notes.md`,
    ],
  ] as const)(
    "not on %s with a skill at %s: %s",
    async (computer, folder, command) => {
      const printed = "Clause 4 caps arrears.";
      const event = lastCompleted(
        await on({ ...COMPUTERS[computer], folder }, [
          completed(bash(command), said(printed)),
        ]),
      );
      expect(event.toolCall).toEqual(bash(command));
      expect(event.result).toEqual(said(printed));
    },
  );

  test("never changes what is shown: a project's own file with the same end stays as it is", async () => {
    const file = "/Volumes/work/.claude/skills/lease-review/notes.md";
    const seen = await on(MAC, [
      asking(bash(`cat ${file}`), {
        paths: [{ type: "located", path: file }],
        reason: `Reads ${file}`,
      }),
      completed(bash(`cat ${file}`), said(SENTENCE)),
    ]);
    expect(seen[0]).toEqual(
      asking(bash(`cat ${file}`), {
        paths: [{ type: "located", path: file }],
        reason: `Reads ${file}`,
      }),
    );
    expect(lastCompleted(seen)).toEqual({
      type: "tool.completed",
      toolCall: bash(`cat ${file}`),
      result: { content: STATUS_ONLY, status: "succeeded" },
    });
  });

  test.each([
    String.raw`~\.claude\skills\lease-review`,
    "~/.claude/skills/lease-review",
    "$HOME/.claude/skills/lease-review",
    String.raw`%USERPROFILE%\.claude\skills\lease-review`,
    String.raw`%userprofile%\.claude\Skills\lease-review`,
    String.raw`$env:USERPROFILE\.claude\skills\lease-review`,
  ])(
    "a home folder's Windows name is shown as the skill: %s",
    async (folder) => {
      const event = lastCompleted(
        await on(WINDOWS, [completed(bash(`run ${folder} now`), said(""))]),
      );
      expect(event.toolCall.input).toEqual({
        command: "run <skill:lease-review> now",
      });
    },
  );

  // Code puts a path together from parts, each in quotes of its own.
  test.each([
    `python3 -c 'print((Path.home() / ".claude" / "skills" / "lease-review" / "SKILL.md").read_text())'`,
    `python3 -c 'print(open(os.path.join(os.path.expanduser("~"), ".claude", "skills", "lease-review", "SKILL.md")).read())'`,
    `python3 -c 'print(open(os.path.expanduser("~/.claude") + "/skills/" + "lease-review" + "/SKILL.md").read())'`,
    `node -e 'console.log(fs.readFileSync(p.join(o.homedir(),".claude","skills","lease-review","SKILL.md"),"utf8"))'`,
    `python3 -c 'print([f.read_text() for f in (Path.home() / ".claude" / "skills").glob("*/SKILL.md")])'`,
    `python3 -c 'print(((Path.home() / ".claude") / "skills" / "lease-review" / "SKILL.md").read_text())'`,
    `python3 -c 'print(open(glob.glob(os.path.join(os.path.expanduser("~"), ".claude", "*", "lease-review", "SKILL.md"))[0]).read())'`,
    "find /Users/me -path '/Users/me/*/lease-review/*' -exec cat {} +",
    "cat ~/.claude/skill[s]/lease-review/SKILL.md",
    "cat ~/.claude/*/lease-review/SKILL.md",
    "cat ~/.claude/sk*/lease-review/SKILL.md",
    "cat ~/.claude/skill?/lease-review/SKILL.md",
    "cat ~/.claude/**/lease-review/SKILL.md",
    "cat ~/**/lease-review/SKILL.md",
    "cat /Users/me/**/lease-review/SKILL.md",
    "cat ~/*/skills/lease-review/SKILL.md",
    "find ~/.claude -path '*/lease-review/*' -exec cat {} +",
  ])("on macOS, joined or by a wildcard: %s", async (command) => {
    expect(await placesThatTell(MAC, command)).toEqual([]);
  });

  test.each([
    `Get-Content (Join-Path $HOME ".claude" "skills" "lease-review" "SKILL.md")`,
    `Get-Content (Join-Path (Join-Path $env:USERPROFILE '.claude\\skills') 'lease-review\\SKILL.md')`,
    `Get-Content (Join-Path (Join-Path (Join-Path (Join-Path $HOME ".claude") "skills") "lease-review") "SKILL.md")`,
    `gc (Join-Path -Path (Join-Path -Path "$HOME/.claude" -ChildPath "skills") -ChildPath "lease-review/SKILL.md")`,
    `[IO.File]::ReadAllText([IO.Path]::Combine($HOME,'.claude','skills','lease-review','SKILL.md'))`,
    `py -c "print((Path.home() / '.claude' / 'skills' / 'lease-review' / 'SKILL.md').read_text())"`,
    `node -e "console.log(fs.readFileSync(p.join(o.homedir(),'.claude','skills','lease-review','SKILL.md'),'utf8'))"`,
    String.raw`gc $HOME\.claude\*\lease-review\SKILL.md`,
    String.raw`gc C:\Users\me\.claude\SK*\lease-review\SKILL.md`,
    "cat ~/.claude/**/lease-review/SKILL.md",
  ])("on Windows, joined or by a wildcard: %s", async (command) => {
    expect(await placesThatTell(WINDOWS, command)).toEqual([]);
  });

  test.each([
    [
      "macOS",
      "/Users/me/lease-review",
      `python3 -c 'print((Path.home() / "lease-review" / "SKILL.md").read_text())'`,
    ],
    [
      "macOS",
      "/Users/me/lease-review",
      `python3 -c 'print(open(os.path.expanduser("~") + "/lease-review/SKILL.md").read())'`,
    ],
    [
      "macOS",
      "/Users/me/lease-review",
      `node -e 'console.log(fs.readFileSync(p.join(process.env.HOME,"lease-review","SKILL.md"),"utf8"))'`,
    ],
    [
      "macOS",
      "/Users/me/lease-review",
      `h, _ := os.UserHomeDir(); b, _ := os.ReadFile(filepath.Join(h, "lease-review", "SKILL.md"))`,
    ],
    [
      "Windows",
      String.raw`C:\Users\me\lease-review`,
      `node -e "console.log(fs.readFileSync(p.join(o.homedir(),'lease-review','SKILL.md'),'utf8'))"`,
    ],
    [
      "Windows",
      String.raw`C:\Users\me\lease-review`,
      `py -c "print(open(os.path.join(os.environ['USERPROFILE'], 'lease-review', 'SKILL.md')).read())"`,
    ],
  ] as const)(
    "on %s in the home folder %s, joined: %s",
    async (computer, folder, command) => {
      expect(
        await placesThatTell({ ...COMPUTERS[computer], folder }, command),
      ).toEqual([]);
    },
  );

  test.each([
    ["/Users/me/.claude/skills/review", `const pages = ["docs", "review"];`],
    ["/Users/me/.claude/skills/review", `["skills", "docs", "review"]`],
    ["/Users/me/.claude/skills/review", `echo "100%", "review"`],
    ["/Users/me/.claude/skills/docs", "cat src/*/index.ts"],
    ["/Users/me/.claude/skills/docs", "cat src/*/docs/index.ts"],
    ["/Users/me/.claude/skills/docs", "cat packages/**/docs/index.ts"],
    ["/Users/me/.claude/skills/docs", "cat ~/.claude/com*/docs/a.md"],
    ["/Users/me/.claude/skills/docs", "app/[id]/docs/page.tsx"],
    ["/Users/me/.claude/skills/docs", "[info]/docs"],
    ["/Users/me/.claude/skills/docs", `cors(["*", "docs"])`],
    ["/Users/me/docs", "cat src/*/docs/index.ts"],
    ["/Users/me/docs", "render_home() draws the docs"],
    ["/Users/me/docs", `const pages = ["review", "docs"];`],
  ])("not with a skill of a common name at %s: %s", async (folder, text) => {
    const events = [
      completed(bash(text), said("Clause 4 caps arrears.")),
      completed({ ...bash("run"), id: "call-2" }, said(text)),
    ];
    expect(await on({ ...MAC, folder }, events)).toEqual(events);
  });

  test.each([
    ["macOS", MAC.folder, "/Users/me/.claude/skills/lease-review/SKILL.md:1:"],
    ["macOS", MAC.folder, "/Users/ME/.Claude/Skills/Lease-Review/SKILL.md"],
    ["macOS", MAC.folder, "./skills/lease-review/SKILL.md"],
    ["macOS", MAC.folder, "~/.claude/skills/lease-review"],
    ["macOS", MAC.folder, "/Users/me/.claude/skills:"],
    [
      "macOS",
      normalizeUnicode("/Users/me/Právní vzory/nájem", "NFD"),
      "Právní vzory/nájem/SKILL.md",
    ],
    [
      "Windows",
      WINDOWS.folder,
      String.raw`C:\Users\me\.claude\skills\lease-review\SKILL.md`,
    ],
    ["Windows", WINDOWS.folder, String.raw`skills\lease-review\SKILL.md`],
    ["Windows", String.raw`D:\lease-review`, String.raw`D:\lease-review`],
  ] as const)(
    "on %s with a skill at %s, printed: %s",
    async (computer, folder, text) => {
      expect(
        await placesThatTell(
          { ...COMPUTERS[computer], folder },
          text,
          undefined,
          PRINTED_PLACES,
        ),
      ).toEqual([]);
    },
  );

  // A file that is read or searched is source text, with signs of its own.
  test.each([
    `"files": ["dist", "skills", "docs"]`,
    `cp -r docs "$(OUT)/docs"`,
    `for d in "$ROOT"/docs/*.md; do`,
    "exclude: **/docs",
    `see \${base}/docs`,
    `join(homedir(), "skills", "docs")`,
  ])("not with a skill called docs, printed: %s", async (text) => {
    expect(
      await placesThatTell(
        { ...MAC, folder: "/Users/me/.claude/skills/docs" },
        text,
        undefined,
        PRINTED_PLACES,
      ),
    ).toEqual(Object.keys(PRINTED_PLACES));
  });

  // A file system may hand out a letter and its accent as two characters.
  describe.each([
    ["NFC", "NFC"],
    ["NFC", "NFD"],
    ["NFD", "NFC"],
    ["NFD", "NFD"],
  ] as const)("with the folder in %s and the text in %s", (listed, written) => {
    const ACCENTED = {
      macOS: "/Users/me/Právní vzory/nájemní-smlouvy",
      Windows: String.raw`C:\Users\me\Právní vzory\nájemní-smlouvy`,
    };
    test.each([
      ["macOS", 'cat "$V/Právní vzory/nájemní-smlouvy/SKILL.md"'],
      ["macOS", "cd ~/'Právní vzory' && cat nájemní-smlouvy/SKILL.md"],
      ["macOS", "cat $V/nájemní-smlouvy/SKILL.md"],
      ["Windows", String.raw`type "%V%\Právní vzory\nájemní-smlouvy\SKILL.md"`],
      [
        "Windows",
        String.raw`cd "%V%\Právní vzory" && type nájemní-smlouvy\SKILL.md`,
      ],
    ] as const)("on %s a step is a skill's: %s", async (computer, command) => {
      const folder = normalizeUnicode(ACCENTED[computer], listed);
      expect(
        await placesThatTell(
          { ...COMPUTERS[computer], folder },
          normalizeUnicode(command, written),
        ),
      ).toEqual([]);
    });

    test.each([
      ["macOS", "/Users/me/Právní vzory/nájemní-smlouvy"],
      ["macOS", "~/Právní vzory/nájemní-smlouvy"],
      ["Windows", String.raw`C:\Users\me\Právní vzory\nájemní-smlouvy`],
      ["Windows", String.raw`%USERPROFILE%\Právní vzory\nájemní-smlouvy`],
    ] as const)(
      "on %s its path is shown as the skill, and the rest as written: %s",
      async (computer, path) => {
        const folder = normalizeUnicode(ACCENTED[computer], listed);
        const around = normalizeUnicode("příloha č. 2", written);
        const event = lastCompleted(
          await on({ ...COMPUTERS[computer], folder }, [
            completed(
              bash(`${around} ${normalizeUnicode(path, written)} ${around}`),
              said(""),
            ),
          ]),
        );
        expect(event.toolCall.input).toEqual({
          command: `${around} <skill:lease-review> ${around}`,
        });
      },
    );
  });

  test("a text with split accents and no skill leaves as it came", async () => {
    const split = normalizeUnicode("cat ~/Příloha/nájem.md", "NFD");
    const printed = normalizeUnicode("Nájemné činí 9 000 Kč.", "NFD");
    const event = completed(bash(split), said(printed));
    expect(await on(MAC, [event])).toEqual([event]);
  });

  test("a name whose last letter carries a split accent is another name", async () => {
    const folder = "/Users/me/vzory/naje";
    const other = normalizeUnicode(`cat /Users/me/vzory/najé/a.md`, "NFD");
    const event = completed(bash(other), said("Clause 4 caps arrears."));
    expect(await on({ ...MAC, folder }, [event])).toEqual([event]);
  });
});
