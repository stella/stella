import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { deferred, settledWithin, withFakeServer } from "@stll/test-kit";

import { FAKE_FUTURE_RESET } from "../../../scripts/fake-codex-app-server";
import {
  FAKE_STELLA_SERVER,
  type FakeStellaCall,
} from "../../../scripts/fake-stella-turn";
import {
  type LocalProvider,
  type ProviderReply,
  type ProviderRequest,
  withLocalProvider,
} from "../../../scripts/local-provider";
import {
  codexOnPath,
  codexRequired,
  LOCAL_MODEL,
  LOOPBACK_ONLY,
  runCodex,
  writeLocalCodexConfig,
} from "../../../scripts/real-codex";
import type {
  HarnessLiveSession,
  HarnessTurn,
  HarnessTurnInput,
} from "../adapter";
import {
  approvalMessage,
  type HarnessApprovalRequest,
  type HarnessEvent,
} from "../events";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import { createCodexHarnessAdapter } from "./adapter";

/**
 * Whole turns of the pinned Codex through the adapter, with a scripted model
 * on 127.0.0.1 (`scripts/local-provider.ts`). They show that this release
 * still does what the adapter counts on: only the model's choices are
 * scripted, and each test reads what the adapter reports and what became of
 * the run's folder. Nothing signs in, every home is a new empty folder, and
 * any other host is out of reach.
 *
 * CI installs the pinned release and the suite fails there without it.
 * Anywhere else it runs when that release is on PATH, and is skipped, saying
 * why, when it is not.
 */

const PINS_PATH = path.join(
  import.meta.dir,
  "../../../../../apps/desktop/src-tauri/harness/pins.json",
);

type PinnedCodex =
  | { status: "installed"; executable: string }
  | { status: "missing"; reason: string };

const findPinnedCodex = (): PinnedCodex => {
  const pinned = v.parse(
    v.looseObject({ codex: v.string() }),
    JSON.parse(readFileSync(PINS_PATH, "utf-8")),
  ).codex;
  if (codexOnPath === null) {
    return { status: "missing", reason: `Codex ${pinned} is not on PATH` };
  }
  const reported = runCodex("--version").stdout.toString().trim();
  return reported === `codex-cli ${pinned}`
    ? { status: "installed", executable: codexOnPath }
    : {
        status: "missing",
        reason: `PATH has ${reported}, the pinned release is ${pinned}`,
      };
};

const pinnedCodex = findPinnedCodex();
const skipReason =
  pinnedCodex.status === "missing" && !codexRequired
    ? pinnedCodex.reason
    : null;

// timeout: Each test starts a real Codex process, which takes seconds on a busy computer.
setDefaultTimeout(60_000);
/** Below the test's own budget, so a hang is reported by what was awaited. */
const HANG_GUARD_MS = 30_000;

const MCP_TOKEN = "run-token-123";
/** The namespace Codex offers the stella server's tools in. */
const STELLA_NAMESPACE = `mcp__${FAKE_STELLA_SERVER}`;

const LEASE = "Rent: 900 EUR\nTerm: 2 years\n";
const RAISED_LEASE = "Rent: 950 EUR\nTerm: 2 years\n";
const OTHER_CHAT = "Settlement: 12000 EUR\n";
const DONE = {
  type: "answer",
  text: "That is everything for these leases.",
} as const satisfies ProviderReply;

const running: HarnessTurn[] = [];
const kept: HarnessLiveSession[] = [];
const roots: string[] = [];
const backgroundErrors: unknown[] = [];
afterEach(async () => {
  for (const turn of running.splice(0)) {
    await turn.dispose();
  }
  for (const session of kept.splice(0)) {
    await session.end();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  expect(backgroundErrors.splice(0)).toEqual([]);
});

const listMatters = {
  id: "call-list-matters",
  tool: "list_matters",
  arguments: { query: "lease" },
  output: { items: [{ ref: "matter-1", name: "Lease dispute" }] },
} as const satisfies FakeStellaCall;

const RpcSchema = v.looseObject({
  id: v.optional(v.union([v.string(), v.number()])),
  method: v.string(),
  params: v.optional(
    v.looseObject({ protocolVersion: v.optional(v.string()) }),
  ),
});

/** The run's stella server: one tool that only reads, behind the run's token. */
const stellaServer = (calls: unknown[]) => async (request: Request) => {
  if (request.headers.get("authorization") !== `Bearer ${MCP_TOKEN}`) {
    return new Response(null, { status: 401 });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405 });
  }
  const { id, method, params } = v.parse(RpcSchema, await request.json());
  if (id === undefined) {
    return new Response(null, { status: 202 });
  }
  const answer = (result: object) =>
    Response.json({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return answer({
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: FAKE_STELLA_SERVER, version: "1.0.0" },
      });
    case "tools/list":
      return answer({
        tools: [
          {
            name: listMatters.tool,
            description: "List the matters the member may open.",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
            },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    case "tools/call":
      calls.push(params);
      return answer({
        content: [{ type: "text", text: JSON.stringify(listMatters.output) }],
      });
    default:
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32_601, message: `No ${method} here` },
      });
  }
};

/**
 * Codex's Linux sandbox starts Codex again inside itself, so the run must be
 * able to read its program; those of macOS and Windows, for which stella
 * installs Codex, do not.
 */
const sandboxTools = (executable: string) =>
  process.platform === "linux" ? [path.dirname(executable)] : [];

type Computer = {
  provider: LocalProvider;
  /** The run's folder, holding the lease. */
  workspaceDir: string;
  /** Another chat's folder, which the run may neither read nor write. */
  otherChatDir: string;
  /** What the run asked of the stella server's tools. */
  stellaCalls: readonly unknown[];
  /** Settles once Codex answered the first steer: it holds the message. */
  steerAnswered: Promise<void>;
  startTurn: (overrides?: Partial<HarnessTurnInput>) => Promise<HarnessTurn>;
};

type Script =
  | readonly ProviderReply[]
  | ((folders: { otherChatDir: string }) => readonly ProviderReply[]);

/** Tells from the protocol log when Codex answered the first `turn/steer`. */
const steerWatch = () => {
  const answered = deferred();
  let requestId: string | undefined;
  const log = (line: string) => {
    requestId ??= / out method=turn\/steer (id=\d+) /u.exec(line)?.[1];
    if (requestId !== undefined && line.includes(` in ${requestId} `)) {
      answered.resolve();
    }
  };
  return { answered: answered.promise, log };
};

/**
 * A computer with the pinned Codex, new homes and `script` as its model. A
 * turn the model had no capacity for tries again once `nextTry` settles.
 */
const onComputer = async (
  script: Script,
  body: (computer: Computer) => Promise<void>,
  {
    nextTry = Promise.resolve(),
    features = [],
  }: { nextTry?: Promise<void>; features?: readonly string[] } = {},
) => {
  const { executable } =
    pinnedCodex.status === "installed"
      ? pinnedCodex
      : panic(`CI installs the pinned Codex, but ${pinnedCodex.reason}`);
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "stella-real-codex-")),
  );
  roots.push(root);
  const folder = (name: string) => {
    const created = path.join(root, name);
    mkdirSync(created);
    return created;
  };
  const home = folder("home");
  const codexHome = folder("codex-home");
  const workspaceDir = folder("chat");
  const otherChatDir = folder("other-chat");
  const cacheDir = folder("cache");
  writeFileSync(path.join(workspaceDir, "lease.txt"), LEASE);
  writeFileSync(path.join(otherChatDir, "settlement.txt"), OTHER_CHAT);
  const stellaCalls: unknown[] = [];
  const steer = steerWatch();

  await withFakeServer(stellaServer(stellaCalls), async (stella) => {
    await withLocalProvider(
      typeof script === "function" ? script({ otherChatDir }) : script,
      async (provider) => {
        writeLocalCodexConfig(codexHome, provider.baseUrl, features);
        const adapter = createCodexHarnessAdapter({
          launch: { executable, args: ["app-server"] },
          protocolLog: {
            type: "redacted",
            log: steer.log,
            fingerprintKey: new Uint8Array(32),
          },
          codexHome,
          environment: {
            HOME: home,
            PATH: process.env["PATH"] ?? "",
            ...LOOPBACK_ONLY,
          },
          clientVersion: "0.0.1",
          gracePeriodMs: 5000,
          requestTimeoutMs: HANG_GUARD_MS,
          capacityRetry: {
            maxAttempts: 1,
            baseDelayMs: 0,
            maxDelayMs: 0,
            sleep: async () => {
              await nextTry;
            },
          },
          onBackgroundError: (error) => {
            backgroundErrors.push(error);
          },
        });
        await body({
          provider,
          workspaceDir,
          otherChatDir,
          stellaCalls,
          steerAnswered: steer.answered,
          startTurn: async (overrides) => {
            const started = await adapter.startTurn({
              runId: "run-1",
              threadId: "stella-thread-1",
              workspaceDir,
              cacheDir,
              // As the desktop names them: everything but the run's own.
              unreadablePaths: [root],
              model: LOCAL_MODEL,
              reasoningEffort: null,
              instructions: "Use the stella MCP server.",
              policy: { network: "open", fs: "workspace", approvals: "ask" },
              mcp: {
                serverName: FAKE_STELLA_SERVER,
                url: `${stella.baseUrl}/mcp`,
                token: MCP_TOKEN,
              },
              stellaTools: async () =>
                Result.ok({ all: new Set(), reads: new Set() }),
              browser: null,
              transcript: [{ role: "user", content: "Find the leases." }],
              inputFiles: [],
              continuation: { type: "fresh" },
              skillFolders: [],
              networkHosts: [],
              toolPath: sandboxTools(executable),
              ...overrides,
            });
            if (Result.isError(started)) {
              throw started.error;
            }
            running.push(started.value);
            return started.value;
          },
        });
      },
    );
  });
};

type Attended = {
  onText?: (delta: string) => Promise<void> | void;
  onApproval?: (request: HarnessApprovalRequest) => Promise<void>;
  onNotice?: () => Promise<void>;
};

/**
 * The turn's events to its end. A request nobody is there to answer fails the
 * test by what it asked, as the turn would wait on it for ever.
 */
const eventsOf = async (
  turn: HarnessTurn,
  { onText, onApproval, onNotice }: Attended = {},
) => {
  const events: HarnessEvent[] = [];
  try {
    for await (const event of turn.events) {
      events.push(event);
      if (event.type === "text.delta") {
        await onText?.(event.delta);
      }
      if (event.type === "notice") {
        await onNotice?.();
      }
      if (event.type === "approval.requested") {
        await (onApproval?.(event.request) ??
          panic(`The turn asked for ${approvalMessage(event.request)}`));
      }
    }
  } finally {
    await turn.dispose();
  }
  return events;
};

const ofType = <TType extends HarnessEvent["type"]>(
  events: readonly HarnessEvent[],
  type: TType,
) =>
  events.filter(
    (event): event is Extract<HarnessEvent, { type: TType }> =>
      event.type === type,
  );

const COMPLETED = {
  type: "turn.completed" as const,
  usage: expect.objectContaining({
    inputTokens: expect.any(Number),
    outputTokens: expect.any(Number),
  }),
  boundary: expect.any(String),
};

/** Every text of a model request's conversation, in order. */
const textsOf = (request: ProviderRequest | undefined) =>
  (request?.input ?? []).flatMap((item) => {
    const parsed = v.safeParse(
      v.looseObject({
        content: v.array(v.looseObject({ text: v.optional(v.string()) })),
      }),
      item,
    );
    return parsed.success
      ? parsed.output.content.map(({ text }) => text ?? "")
      : [];
  });

const command = (cmd: string) =>
  ({
    type: "call",
    tool: { namespace: null, name: "exec_command" },
    input: { cmd },
  }) as const satisfies ProviderReply;

/** Codex applies a patch a command asks for itself, as a file change. */
const raiseRent = command(
  [
    "apply_patch <<'PATCH'",
    "*** Begin Patch",
    "*** Update File: lease.txt",
    "@@",
    "-Rent: 900 EUR",
    "+Rent: 950 EUR",
    "*** End Patch",
    "PATCH",
  ].join("\n"),
);

const ANNEX_REPORT = "The annex ends the lease on 31 March.";
/** How each version of Codex's subagent tools starts an agent. */
const SPAWN_V1 = {
  tool: { namespace: "multi_agent_v1", name: "spawn_agent" },
  input: { message: "Read the annex." },
} as const;
const SPAWN_V2 = {
  tool: { namespace: "collaboration", name: "spawn_agent" },
  input: {
    task_name: "annex",
    message: "Read the annex.",
    fork_turns: "none",
  },
} as const;

const FULL_AUTO = {
  policy: { network: "open", fs: "workspace", approvals: "full_auto" },
} as const satisfies Partial<HarnessTurnInput>;

describe.skipIf(skipReason !== null)(
  `the pinned Codex on a local provider${skipReason === null ? "" : ` (skipped: ${skipReason})`}`,
  () => {
    test("streams its answer while the model still writes it, to the turn's end", async () => {
      const answer = "The lease of the garage ends in March.";
      const rest = deferred();
      await onComputer(
        [{ type: "answer", text: answer, heldUntil: rest.promise }],
        async ({ provider, startTurn }) => {
          const turn = await startTurn();
          const firstWord = deferred<string>();
          const collected = eventsOf(turn, { onText: firstWord.resolve });
          const turnsEnd = collected.then(
            (events) => `the turn's end: ${JSON.stringify(events.at(-1))}`,
          );
          // The reply goes on only once its first word came through.
          expect(
            await settledWithin(Promise.race([firstWord.promise, turnsEnd]), {
              description: "the first word of a reply still being written",
              timeoutMs: HANG_GUARD_MS,
            }),
          ).toBe("The ");
          rest.resolve();
          const events = await collected;

          expect(events[0]).toEqual({
            type: "session.started",
            sessionId: expect.any(String),
            continuation: { type: "fresh" },
          });
          expect(
            ofType(events, "text.delta")
              .map(({ delta }) => delta)
              .join(""),
          ).toBe(answer);
          expect(ofType(events, "text.completed")).toEqual([
            expect.objectContaining({ text: answer }),
          ]);
          expect(events.at(-1)).toEqual(COMPLETED);
          expect(textsOf(provider.requests[0])).toEqual(
            expect.arrayContaining([
              expect.stringContaining("Use the stella MCP server."),
              expect.stringContaining("Find the leases."),
            ]),
          );
        },
      );
    });

    test("edits a file in the run's folder and reports the change", async () => {
      await onComputer(
        [raiseRent, DONE],
        async ({ workspaceDir, startTurn }) => {
          const events = await eventsOf(await startTurn(FULL_AUTO));

          expect(ofType(events, "tool.completed")).toEqual([
            expect.objectContaining({
              toolCall: expect.objectContaining({
                name: HARNESS_TOOL_NAMES.fileChange,
                input: {
                  changes: [
                    {
                      path: path.join(workspaceDir, "lease.txt"),
                      kind: "update",
                    },
                  ],
                },
              }),
              result: expect.objectContaining({
                status: "succeeded",
                localOutput: {
                  type: "diff",
                  files: [
                    {
                      path: path.join(workspaceDir, "lease.txt"),
                      diff: expect.stringContaining(
                        "-Rent: 900 EUR\n+Rent: 950 EUR\n",
                      ),
                    },
                  ],
                },
              }),
            }),
          ]);
          expect(events.at(-1)).toEqual(COMPLETED);
          expect(readdirSync(workspaceDir)).toEqual(["lease.txt"]);
          expect(
            readFileSync(path.join(workspaceDir, "lease.txt"), "utf-8"),
          ).toBe(RAISED_LEASE);
        },
      );
    });

    test("runs a command in the run's folder, out of reach of another chat's", async () => {
      await onComputer(
        ({ otherChatDir }) => [
          command(
            [
              `cat '${otherChatDir}/settlement.txt'`,
              `cp lease.txt '${otherChatDir}/lease.txt'`,
              "cp lease.txt copy.txt",
              // Last, as Codex drops the output of a command that fails.
              "cat lease.txt",
            ].join("\n"),
          ),
          DONE,
        ],
        async ({ workspaceDir, otherChatDir, startTurn }) => {
          const events = await eventsOf(await startTurn(FULL_AUTO));

          const [step, ...others] = ofType(events, "tool.completed");
          expect(others).toEqual([]);
          expect(step?.toolCall.name).toBe(HARNESS_TOOL_NAMES.commandExecution);
          expect(JSON.parse(step?.result.content ?? "")).toEqual({
            status: "completed",
            exit_code: 0,
          });
          const output =
            step?.result.localOutput?.type === "command"
              ? step.result.localOutput.output
              : panic("The command reported no output");
          expect(output).toContain(LEASE);
          expect(output).not.toContain(OTHER_CHAT.trim());
          expect(events.at(-1)).toEqual(COMPLETED);
          expect(readdirSync(workspaceDir).toSorted()).toEqual([
            "copy.txt",
            "lease.txt",
          ]);
          expect(readdirSync(otherChatDir)).toEqual(["settlement.txt"]);
        },
      );
    });

    describe.each([
      {
        action: "a command",
        call: command("rm lease.txt"),
        kind: "command",
        changed: null,
      },
      {
        action: "a file change",
        call: raiseRent,
        kind: "file_change",
        changed: RAISED_LEASE,
      },
    ] as const)("asks before $action", ({ call, kind, changed }) => {
      test.each([
        { decision: "approve", after: changed, status: "succeeded" },
        { decision: "deny", after: LEASE, status: "failed" },
      ] as const)(
        "and does as told: $decision",
        async ({ decision, after, status }) => {
          await onComputer(
            [call, DONE],
            async ({ workspaceDir, startTurn }) => {
              const lease = () =>
                readdirSync(workspaceDir).includes("lease.txt")
                  ? readFileSync(path.join(workspaceDir, "lease.txt"), "utf-8")
                  : null;
              const turn = await startTurn();
              const whenAsked: (string | null)[] = [];
              const events = await eventsOf(turn, {
                onApproval: async ({ requestId }) => {
                  whenAsked.push(lease());
                  const answered = await turn.respond({
                    type: "approval",
                    requestId,
                    decision,
                  });
                  expect(Result.isOk(answered)).toBe(true);
                },
              });

              // Asked once, with nothing done yet.
              expect(whenAsked).toEqual([LEASE]);
              expect(
                ofType(events, "approval.requested").map(
                  ({ request }) => request.kind,
                ),
              ).toEqual([kind]);
              expect(lease()).toBe(after);
              expect(
                ofType(events, "tool.completed").map(
                  ({ result }) => result.status,
                ),
              ).toEqual([status]);
              // A refusal ends the step, not the turn.
              expect(events.at(-1)).toEqual(COMPLETED);
            },
          );
        },
      );
    });

    test("calls a stella tool with the model's arguments and hands back its result", async () => {
      await onComputer(
        [
          {
            type: "call",
            tool: { namespace: STELLA_NAMESPACE, name: listMatters.tool },
            input: listMatters.arguments,
          },
          DONE,
        ],
        async ({ provider, stellaCalls, startTurn }) => {
          const events = await eventsOf(await startTurn());

          expect(stellaCalls).toEqual([
            expect.objectContaining({
              name: listMatters.tool,
              arguments: listMatters.arguments,
            }),
          ]);
          expect(ofType(events, "tool.completed")).toEqual([
            {
              type: "tool.completed",
              toolCall: expect.objectContaining({
                name: listMatters.tool,
                input: listMatters.arguments,
                servedBy: "stella",
              }),
              result: {
                content: JSON.stringify(listMatters.output),
                status: "succeeded",
              },
            },
          ]);
          expect(events.at(-1)).toEqual(COMPLETED);
          // The model reads the result before it answers.
          expect(JSON.stringify(provider.requests[1]?.input.at(-1))).toContain(
            "Lease dispute",
          );
        },
      );
    });

    test("a resumed session still holds what the earlier turn said in it", async () => {
      const first = "Two leases, both for the garage.";
      await onComputer(
        [{ type: "answer", text: first }, DONE],
        async ({ provider, startTurn }) => {
          const before = await eventsOf(await startTurn());
          const sessionId =
            ofType(before, "session.started").at(0)?.sessionId ??
            panic("The first turn started no session");
          const after = await eventsOf(
            await startTurn({
              continuation: { type: "resume", sessionId },
              transcript: [
                { role: "user", content: "Find the leases." },
                // Worded otherwise: only the session holds the answer.
                { role: "assistant", content: "(the chat's own record)" },
                { role: "user", content: "Which ends first?" },
              ],
            }),
          );

          expect(ofType(after, "session.started")).toEqual([
            {
              type: "session.started",
              sessionId,
              continuation: { type: "resumed" },
            },
          ]);
          expect(after.at(-1)).toEqual(COMPLETED);
          const read = textsOf(provider.requests[1]);
          expect(read).toContain(first);
          expect(read.at(-1)).toBe("Which ends first?");
          expect(read.join("\n")).not.toContain("(the chat's own record)");
        },
      );
    });

    // The reply the message arrives in is held: let go once the message was
    // handed over, it may end first; never let go, Codex leaves it unfinished.
    test.each([
      { reply: "goes on", released: true },
      { reply: "stays unfinished", released: false },
    ])(
      "a message steers the running turn while its reply $reply, and is answered after it",
      async ({ released }) => {
        const rest = deferred();
        await onComputer(
          [
            {
              type: "answer",
              text: "Reading every lease.",
              heldUntil: rest.promise,
            },
            DONE,
          ],
          async ({ provider, startTurn, steerAnswered }) => {
            const turn = await startTurn();
            const events = await eventsOf(turn, {
              onText: async () => {
                const steered = await turn.steer({
                  inputId: "input-1",
                  text: "Only the garage.",
                });
                expect(Result.isOk(steered)).toBe(true);
                // Let go before Codex holds the message, the reply could end
                // the turn first.
                await steerAnswered;
                if (released) {
                  rest.resolve();
                }
              },
            });

            expect(textsOf(provider.requests[0])).not.toContain(
              "Only the garage.",
            );
            expect(textsOf(provider.requests[1]).at(-1)).toBe(
              "Only the garage.",
            );
            const taken = events.findIndex(
              ({ type }) => type === "input.settled",
            );
            expect(events[taken]).toEqual({
              type: "input.settled",
              inputId: "input-1",
              status: "accepted",
            });
            // Codex may still leave a reply that goes on. Either way it ends
            // before the message, with every word that was shown.
            const before = events.slice(0, taken);
            const shown = ofType(before, "text.delta")
              .map(({ delta }) => delta)
              .join("");
            expect("Reading every lease.").toStartWith(shown);
            expect(shown).not.toBe("");
            expect(ofType(before, "text.completed")).toEqual([
              expect.objectContaining({ text: shown }),
            ]);
            const after = events.slice(taken);
            expect(
              ofType(after, "text.completed").map(({ text }) => text),
            ).toEqual([DONE.text]);
            expect(events.at(-1)).toEqual(COMPLETED);
          },
        );
      },
    );

    const ANNEX = { inputId: "input-1", text: "Also check the annex." };

    test("a message Codex holds as the model is at capacity is answered once", async () => {
      const capacity = deferred();
      await onComputer(
        [{ type: "overloaded", heldUntil: capacity.promise }, DONE],
        async ({ provider, startTurn, steerAnswered }) => {
          const turn = await startTurn();
          const collected = eventsOf(turn);
          await turn.steer(ANNEX);
          await steerAnswered;
          capacity.resolve();
          const events = await collected;
          expect(ofType(events, "input.settled")).toEqual([
            {
              type: "input.settled",
              inputId: ANNEX.inputId,
              status: "accepted",
            },
          ]);
          expect(
            textsOf(provider.requests.at(-1)).filter(
              (text) => text === ANNEX.text,
            ),
          ).toHaveLength(1);
          expect(events.at(-1)).toEqual(COMPLETED);
        },
      );
    });

    test("a message sent between two tries of a model at capacity is handed back, and the turn goes on without it", async () => {
      const nextTry = deferred();
      await onComputer(
        [{ type: "overloaded" }, DONE],
        async ({ provider, startTurn }) => {
          const turn = await startTurn();
          const events = await eventsOf(turn, {
            onNotice: async () => {
              await turn.steer(ANNEX);
              nextTry.resolve();
            },
          });
          expect(events.map(({ type }) => type).slice(1, 3)).toEqual([
            "notice",
            "input.settled",
          ]);
          expect(events[2]).toMatchObject({ status: "rejected" });
          expect(textsOf(provider.requests.at(-1))).not.toContain(ANNEX.text);
          expect(events.at(-1)).toEqual(COMPLETED);
        },
        { nextTry: nextTry.promise },
      );
    });

    test("a used-up plan ends the turn as a usage limit with its reset", async () => {
      await onComputer(
        [{ type: "usage_limit", resetsAt: FAKE_FUTURE_RESET }],
        async ({ startTurn }) => {
          const events = await eventsOf(await startTurn());
          expect(events.at(-1)).toEqual({
            type: "turn.failed",
            failure: {
              type: "usage_limit",
              message: expect.stringContaining("usage limit"),
              resetsAt: new Date(FAKE_FUTURE_RESET * 1000).toISOString(),
            },
          });
        },
      );
    });

    test("a reply cut off midway fails the turn after the words that came", async () => {
      await onComputer(
        [{ type: "cut_off", text: "The first lease ends" }],
        async ({ startTurn }) => {
          const events = await eventsOf(await startTurn());
          expect(
            ofType(events, "text.delta")
              .map(({ delta }) => delta)
              .join(""),
          ).toBe("The first lease ends");
          expect(ofType(events, "text.completed")).toEqual([]);
          expect(events.at(-1)).toEqual({
            type: "turn.failed",
            failure: expect.objectContaining({ type: "provider_error" }),
          });
        },
      );
    });

    test.each([
      { version: "v1", features: [], tool: SPAWN_V1 },
      { version: "v2", features: ["multi_agent_v2"], tool: SPAWN_V2 },
    ])(
      "a subagent ($version) left at work goes on after the turn, and the next turn reads its report",
      async ({ features, tool }) => {
        const rest = deferred();
        // Only the parent's requests hold the member's message.
        const answering = "Find the leases.";
        await onComputer(
          [
            { type: "call", ...tool, answering },
            { type: "answer", text: "An agent reads the annex.", answering },
            { type: "answer", text: ANNEX_REPORT, heldUntil: rest.promise },
            // Codex may hand the report over only after the first reply.
            {
              type: "call",
              tool: { namespace: STELLA_NAMESPACE, name: listMatters.tool },
              input: listMatters.arguments,
              answering,
            },
            { ...DONE, answering },
          ],
          async ({ provider, startTurn }) => {
            const turn = await startTurn();
            const events: HarnessEvent[] = [];
            for await (const event of turn.events) {
              events.push(event);
            }
            expect(events.at(-1)).toEqual(COMPLETED);
            const live =
              (await turn.release()) ?? panic("The turn kept no process");
            kept.push(live);
            expect(live.backgroundTasks).toBe(1);

            const ended = deferred<number>();
            live.watch(ended.resolve);
            rest.resolve();
            expect(
              await settledWithin(ended.promise, {
                description: "the end of the subagent's work",
                timeoutMs: HANG_GUARD_MS,
              }),
            ).toBe(0);
            // Its report is in the process alone, so the process stays.
            expect(live.status).toBe("open");

            const next = await eventsOf(
              await startTurn({
                transcript: [{ role: "user", content: "What did it find?" }],
                continuation: { type: "live", session: live },
              }),
            );
            expect(next.at(-1)).toEqual(COMPLETED);
            expect(JSON.stringify(provider.requests.at(-1)?.input)).toContain(
              ANNEX_REPORT,
            );
          },
          { features },
        );
      },
    );
  },
);
