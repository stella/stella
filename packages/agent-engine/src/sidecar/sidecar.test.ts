import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { harnessSessionIdEvent } from "@stll/api-contract/agent-harness";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import {
  DESKTOP_RUNNER_REQUEST_EVENT,
  desktopRunnerRequestEventSchema,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_LOCAL_RUN_STEPS_AWAITED_EVENT,
  chatLocalRunStepsAwaitedSchema,
} from "@stll/api-contract/chat-local-run-step-content";
import { parseChatLocalRunConversation } from "@stll/api-contract/chat-local-run-step-output";
import { CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY } from "@stll/api-contract/chat-local-run-tool";
import { DESKTOP_RUNNER_INPUT_EVENT } from "@stll/api-contract/desktop-runner";
import { repoRelativePath } from "@stll/portable-path";
import { settledWithin, waitFor } from "@stll/test-kit";

import {
  AGY_CLI_VERSION,
  FAKE_ACP_MODEL,
  FAKE_ACP_SESSION,
  type FakeAcpScenario,
} from "../../scripts/fake-acp-agent";
import {
  FAKE_CLAUDE_VERSION,
  FAKE_STRUCTURED_ANSWER,
  type FakeScenarioName,
} from "../../scripts/fake-claude-code-cli";
import {
  FAKE_CODEX_VERSION,
  FAKE_FORKED_THREAD_ID,
  FAKE_OUTDATED_VERSION,
  FAKE_PRIVATE_TEXT,
  FAKE_RESUMED_THREAD_ID,
  FAKE_THREAD_ID,
  type FakeScenario,
} from "../../scripts/fake-codex-app-server";
import { readCompleteLines } from "../../scripts/fake-harness-peer";
import { bundledHarnessCompatibility } from "../harness/compatibility";
import { HARNESS_CONTINUATION_EVENT } from "../harness/stream-chunks";
import { PROTOCOL_LOG_OFF } from "../protocol-log";
import type { LocalBrowserMcp } from "./browser/mcp-server";
import {
  APPROVAL_DECISION,
  type ApprovalTicket,
  type BrowserApprovalRequest,
} from "./browser/tools";
import {
  HOLDER_ENDPOINT_FILE,
  HOLDER_LOG_FILE,
  HOLDER_SECRET_FILE,
  startHolderServer,
  SUN_PATH_BYTES,
} from "./holder-server";
import { SidecarHost } from "./host";
import {
  SIDECAR_PROTOCOL,
  type SidecarHostOutput,
  type SidecarMessage,
  sidecarMessageSchema,
  type SidecarRunMessage,
} from "./protocol";
import { stepOutputPath } from "./step-outputs";

/**
 * The holder as the desktop runs it: a process serving the protocol on a
 * real Unix socket, starting `fake-codex-app-server.ts` or
 * `fake-claude-code-cli.ts` where the managed CLI would be. Clients connect, drop and reconnect as a desktop
 * would. Limits and timers that take minutes in production are exercised
 * on an in-process holder with small values, over the same socket.
 * Nothing reaches a model provider.
 */

const MAIN = path.join(import.meta.dir, "main.ts");
const FAKE_SERVER = path.join(
  import.meta.dir,
  "../../scripts/fake-codex-app-server.ts",
);
const FAKE_CLAUDE = path.join(
  import.meta.dir,
  "../../scripts/fake-claude-code-cli.ts",
);
const FAKE_ACP = path.join(import.meta.dir, "../../scripts/fake-acp-agent.ts");
const API_ORIGIN = "https://api.example.test";
const RUN_TOKEN = "run-token-1";
/** A launch with nothing added: the harness's managed home only. */
const PLAIN_LAUNCH = {
  configOverrides: [],
  environment: {},
  removedEnvironment: [],
  clientName: null,
  processGrant: false,
};
const WAIT_MS = 10_000;

// timeout: each test starts real processes, the holder and the fake harness.
setDefaultTimeout(30_000);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

/** Wait for another process to write a file, its only readiness signal. */
const untilWritten = async (file: string, stillRunning: () => boolean) => {
  await waitFor(
    () => (existsSync(file) || !stillRunning() ? true : undefined),
    {
      description: `${file} to be written`,
      intervalMs: 10,
      timeoutMs: WAIT_MS,
    },
  );
};

type Place = {
  root: string;
  dir: string;
  endpoint: string;
  fakeLog: string;
  secret: () => string;
  /** What either fake harness received; Claude's messages carry a `type`. */
  received: () => {
    method?: string;
    params?: unknown;
    result?: unknown;
    type?: string;
    request?: { subtype?: string; servers?: unknown };
  }[];
  /** How each fake harness process started, in order. */
  startups: () => unknown[];
  log: () => string;
};

/** Every line the fake harnesses logged, parsed. */
const fakeEntries = (fakeLog: string): Record<string, unknown>[] =>
  readCompleteLines(fakeLog).map((line) => {
    const entry: Record<string, unknown> = JSON.parse(line);
    return entry;
  });

const place = (): Place => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-holder-"));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const dir = path.join(root, "1.4.0");
  const fakeLog = path.join(root, "fake.log");
  return {
    root,
    dir,
    endpoint: path.join(root, "stella-holder-1.4.0.sock"),
    fakeLog,
    secret: () => readFileSync(path.join(dir, HOLDER_SECRET_FILE), "utf-8"),
    received: () =>
      readCompleteLines(fakeLog).flatMap((line) => {
        const entry: {
          received?: ReturnType<Place["received"]>[number];
        } = JSON.parse(line);
        return entry.received === undefined ? [] : [entry.received];
      }),
    startups: () =>
      fakeEntries(fakeLog).flatMap(({ startup }) =>
        startup === undefined ? [] : [startup],
      ),
    log: () => readFileSync(path.join(dir, HOLDER_LOG_FILE), "utf-8"),
  };
};

type HolderProcess = Place & { exited: Promise<number> };

/** The holder as `main.ts`, the way the desktop starts it. */
const spawnHolder = async (
  at: Place = place(),
  environment: Readonly<Record<string, string>> = {},
): Promise<HolderProcess> => {
  const child = Bun.spawn(
    [process.execPath, MAIN, "--dir", at.dir, "--endpoint", at.endpoint],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: {
        PATH: process.env["PATH"] ?? "",
        FAKE_HARNESS_LOG: at.fakeLog,
        OPENAI_API_KEY: "inherited-key",
        ...environment,
      },
    },
  );
  cleanups.unshift(() => {
    child.kill();
  });
  await untilWritten(
    path.join(at.dir, HOLDER_SECRET_FILE),
    () => child.exitCode === null,
  );
  return { ...at, exited: child.exited };
};

type Client = {
  send: (message: object | string) => void;
  /** Every message so far, in order. */
  messages: SidecarMessage[];
  waitFor: <T extends SidecarMessage>(
    predicate: (message: SidecarMessage) => message is T,
  ) => Promise<T>;
  close: () => void;
  /** Settles when the holder closed the connection. */
  ended: Promise<null>;
};

const connect = async (endpoint: string): Promise<Client> => {
  const socket = net.connect(endpoint);
  cleanups.unshift(() => {
    socket.destroy();
  });
  const { promise: connected, resolve: onConnect } =
    Promise.withResolvers<null>();
  socket.once("connect", () => {
    onConnect(null);
  });
  await connected;
  const { promise: ended, resolve: onEnd } = Promise.withResolvers<null>();
  socket.once("close", () => {
    onEnd(null);
  });
  socket.on("error", () => {
    socket.destroy();
  });
  const messages: SidecarMessage[] = [];
  /** Pending waits; each returns `true` once its message arrived. */
  const waiters = new Set<(message: SidecarMessage) => boolean>();
  const decoder = new TextDecoder();
  let buffer = "";
  socket.on("data", (bytes: Buffer) => {
    buffer += decoder.decode(bytes, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const message = v.parse(
        sidecarMessageSchema,
        JSON.parse(buffer.slice(0, newline)),
      );
      messages.push(message);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      for (const waiter of waiters) {
        if (waiter(message)) {
          waiters.delete(waiter);
        }
      }
    }
  });
  return {
    messages,
    ended,
    send: (message) => {
      socket.write(
        `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
      );
    },
    waitFor: async <T extends SidecarMessage>(
      predicate: (message: SidecarMessage) => message is T,
    ) => {
      const found = messages.find(predicate);
      if (found !== undefined) {
        return found;
      }
      const { promise, resolve } = Promise.withResolvers<T>();
      waiters.add((message) => {
        if (!predicate(message)) {
          return false;
        }
        resolve(message);
        return true;
      });
      return await settledWithin(promise, {
        description: "a holder message",
        timeoutMs: WAIT_MS,
      });
    },
    close: () => {
      socket.destroy();
    },
  };
};

/** The managed CLI's place: a script that starts the fake on a scenario. */
const fakeCodex = (root: string, scenario: FakeScenario) => {
  const executable = path.join(root, `codex-${scenario}`);
  writeFileSync(
    executable,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SERVER}" "${scenario}" "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return executable;
};

/** The managed Claude Code CLI's place, the same way. */
const fakeClaude = (root: string, scenario: FakeScenarioName) => {
  const executable = path.join(root, `claude-${scenario}`);
  writeFileSync(
    executable,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "${scenario}" "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return executable;
};

/** The member's own Antigravity CLI, known by its name, the same way. */
const fakeAgy = (root: string, scenario: FakeAcpScenario) => {
  const folder = path.join(root, scenario);
  mkdirSync(folder, { recursive: true });
  const executable = path.join(folder, "agy");
  writeFileSync(
    executable,
    `#!/bin/sh\n[ "$1" = --version ] && echo "${AGY_CLI_VERSION}" && exit\nexec "${process.execPath}" "${FAKE_ACP}" "${scenario}" "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return executable;
};

const is =
  <K extends SidecarMessage["type"]>(type: K, runId?: string) =>
  (message: SidecarMessage): message is Extract<SidecarMessage, { type: K }> =>
    message.type === type &&
    (runId === undefined || ("runId" in message && message.runId === runId));

/** The `harness.process` report for a run or probe id. */
const processOf =
  (id: string) =>
  (
    message: SidecarMessage,
  ): message is Extract<SidecarMessage, { type: "harness.process" }> =>
    message.type === "harness.process" && message.id === id;

const helloMessage = (
  at: Place,
  resume: { runId: string; afterSeq: number }[] = [],
) => ({
  type: "hello",
  protocol: SIDECAR_PROTOCOL,
  secret: at.secret(),
  appVersion: "1.4.0",
  apiOrigin: API_ORIGIN,
  resume,
});

/** Connect and authenticate as the desktop. */
const desktop = async (
  at: Place,
  resume: { runId: string; afterSeq: number }[] = [],
) => {
  const client = await connect(at.endpoint);
  client.send(helloMessage(at, resume));
  const hello = await client.waitFor(is("hello"));
  return { client, hello };
};

type RunLaunch = {
  harness: "codex" | "claude-code";
  executable: string;
  model: string;
};

const startRun = (
  client: Client,
  at: Place,
  launch: RunLaunch,
  overrides: object = {},
) => {
  const runId = crypto.randomUUID();
  const configDir = path.join(at.root, `${launch.harness}-home`);
  const workspaceDir = path.join(at.root, "workspace");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  client.send({
    type: "run.start",
    runId,
    threadId: "thread-1",
    attachments: [],
    skillFolders: [],
    toolPath: [],
    unreadablePaths: [path.join(at.root, "runs")],
    ...launch,
    configDir,
    launch: PLAIN_LAUNCH,
    workspaceDir,
    cacheDir: path.join(at.root, "agent-package-cache"),
    stepOutputDir: path.join(at.root, "runs", "chat.step-outputs"),
    instructions: "Use the stella MCP server.",
    messages: [{ role: "user", content: "Find the lease decision." }],
    session: { type: "fresh" },
    reasoningEffort: null,
    policy: { network: "open", fs: "workspace", approvals: "ask" },
    mcp: {
      serverName: "stella",
      url: `${API_ORIGIN}/mcp`,
      token: RUN_TOKEN,
      expiresAt: "2026-10-28T12:00:00.000Z",
    },
    ...overrides,
  });
  return runId;
};

/** Every entry under `dir` by relative path, with each file's text. */
const treeOf = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
      const at = path.join(entry.parentPath, entry.name);
      return [
        repoRelativePath(dir, at),
        entry.isFile() ? readFileSync(at, "utf-8") : entry.isDirectory(),
      ] as const;
    }),
  );

const runStart = (
  client: Client,
  at: Place,
  scenario: FakeScenario,
  overrides: object = {},
) =>
  startRun(
    client,
    at,
    {
      harness: "codex",
      executable: fakeCodex(at.root, scenario),
      model: "gpt-test",
    },
    overrides,
  );

const claudeRunStart = (
  client: Client,
  at: Place,
  scenario: FakeScenarioName,
) =>
  startRun(client, at, {
    harness: "claude-code",
    executable: fakeClaude(at.root, scenario),
    model: "sonnet",
  });

const runMessages = (client: Client, runId: string): SidecarRunMessage[] =>
  client.messages.flatMap((message) =>
    (message.type === "run.event" ||
      message.type === "run.approval_request" ||
      message.type === "run.finished") &&
    message.runId === runId
      ? [message]
      : [],
  );

const seqs = (client: Client, runId: string) =>
  runMessages(client, runId).map(({ seq }) => seq);

const chunksOf = (client: Client, runId: string) =>
  runMessages(client, runId).flatMap((message) =>
    message.type === "run.event" ? [message.chunk] : [],
  );

const range = (from: number, to: number) =>
  Array.from(
    { length: Math.max(0, to - from + 1) },
    (_, index) => from + index,
  );

describe("harness holder over its socket", () => {
  test("closes a connection without the secret, and never answers it", async () => {
    const holder = await spawnHolder();
    const cases = [
      { ...helloMessage(holder), secret: "0".repeat(64) },
      { type: "run.cancel", runId: crypto.randomUUID() },
      "{not json",
    ];
    for (const line of cases) {
      const stranger = await connect(holder.endpoint);
      stranger.send(line);
      await stranger.ended;
      expect(stranger.messages).toEqual([]);
    }
    // The holder still serves its desktop.
    const { hello } = await desktop(holder);
    expect(hello).toEqual({
      type: "hello",
      protocol: SIDECAR_PROTOCOL,
      sidecarVersion: "0.0.0",
      mode: "serving",
      runs: [],
    });
  });

  test("answers another protocol with a rejection and keeps running", async () => {
    const holder = await spawnHolder();
    const older = await connect(holder.endpoint);
    older.send({ ...helloMessage(holder), protocol: SIDECAR_PROTOCOL - 1 });
    expect(await older.waitFor(is("rejected"))).toMatchObject({
      reason: "protocol_mismatch",
    });
    await older.ended;
    expect(older.messages.some(is("hello"))).toBe(false);
    await desktop(holder);
  });

  test("a newer desktop's hello makes a holder with no runs exit, after the rejection", async () => {
    const holder = await spawnHolder();
    const newer = await connect(holder.endpoint);
    newer.send({ ...helloMessage(holder), protocol: SIDECAR_PROTOCOL + 1 });
    expect(await newer.waitFor(is("rejected"))).toMatchObject({
      reason: "protocol_mismatch",
    });
    expect(await holder.exited).toBe(0);
  });

  test("a newer desktop's hello lets a holder finish its runs before it exits", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "interrupt_queued");
    await client.waitFor(is("run.event", runId));
    const newer = await connect(holder.endpoint);
    newer.send({ ...helloMessage(holder), protocol: SIDECAR_PROTOCOL + 1 });
    await newer.waitFor(is("rejected"));
    // The run it holds still runs and reaches its desktop.
    client.send({ type: "run.cancel", runId });
    const finished = await client.waitFor(is("run.finished", runId));
    client.send({ type: "ack", runId, seq: finished.seq });
    expect(await holder.exited).toBe(0);
  });

  test("rejects unknown and invalid lines once authenticated", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    client.send({ type: "run.pause", runId: crypto.randomUUID() });
    client.send("{not json");
    client.send({ type: "run.cancel", runId: "run-1" });
    client.send(helloMessage(holder));
    const unknownRun = crypto.randomUUID();
    client.send({
      type: "run.token",
      runId: unknownRun,
      token: "t",
      expiresAt: "2026-10-28T12:00:00.000Z",
    });
    client.send({ type: "ack", runId: unknownRun, seq: 1 });
    client.send({ type: "resume", runId: unknownRun, afterSeq: 0 });
    await client.waitFor(
      (message): message is SidecarMessage =>
        message.type === "rejected" && message.messageType === "resume",
    );
    expect(
      client.messages
        .filter((message) => message.type === "rejected")
        .map((message) => [message.reason, message.messageType]),
    ).toEqual([
      ["unknown_type", "run.pause"],
      ["not_json", null],
      ["invalid", "run.cancel"],
      ["hello_repeated", "hello"],
      ["unknown_run", "run.token"],
      ["unknown_run", "ack"],
      ["unknown_run", "resume"],
    ]);
  });

  test("a new desktop connection replaces the previous one", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const second = await desktop(holder);
    await first.client.ended;
    const runId = runStart(second.client, holder, "stella_tools");
    await second.client.waitFor(is("run.finished", runId));
    expect(runMessages(first.client, runId)).toEqual([]);
  });

  test("a second holder on the same endpoint exits and leaves the first serving", async () => {
    const holder = await spawnHolder();
    const secret = holder.secret();
    const second = await spawnHolder(holder);
    expect(await second.exited).toBe(0);
    expect(holder.secret()).toBe(secret);
    await desktop(holder);
  });

  test("refuses a folder other users can reach", async () => {
    const at = place();
    mkdirSync(at.dir, { mode: 0o755 });
    chmodSync(at.dir, 0o755);
    const holder = await spawnHolder(at);
    expect(await holder.exited).toBe(1);
    expect(existsSync(at.endpoint)).toBe(false);
  });

  test("refuses a socket path that does not fit the platform's limit", async () => {
    const at = place();
    const fits = path.join(
      at.root,
      "s".repeat(SUN_PATH_BYTES - 1 - Buffer.byteLength(`${at.root}/`)),
    );
    expect(Buffer.byteLength(fits)).toBe(SUN_PATH_BYTES - 1);
    const endpoint = `${fits}x`;
    const holder = await spawnHolder({ ...at, endpoint });
    expect(await holder.exited).toBe(1);
    expect(existsSync(endpoint)).toBe(false);
    expect(existsSync(path.join(at.dir, HOLDER_SECRET_FILE))).toBe(false);
    expect(at.log()).toContain(
      `endpoint_too_long: The socket path is ${SUN_PATH_BYTES} bytes`,
    );
  });

  test("refuses a socket folder other users can reach", async () => {
    const at = place();
    const shared = path.join(at.root, "shared");
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);
    const endpoint = path.join(shared, "stella-holder-1.4.0.sock");
    const holder = await spawnHolder({ ...at, endpoint });
    expect(await holder.exited).toBe(1);
    expect(existsSync(endpoint)).toBe(false);
    expect(at.log()).toContain("insecure_endpoint");
  });

  test("probes the harness's version, capabilities and visible models", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const requestId = crypto.randomUUID();
    const configDir = path.join(holder.root, "codex-home");
    mkdirSync(configDir);
    client.send({
      type: "harness.probe",
      requestId,
      harness: "codex",
      executable: fakeCodex(holder.root, "probe"),
      configDir,
      launch: PLAIN_LAUNCH,
    });
    expect(await client.waitFor(is("harness.probed"))).toEqual({
      type: "harness.probed",
      requestId,
      harness: "codex",
      outcome: {
        type: "ready",
        version: FAKE_CODEX_VERSION,
        capabilities: [
          "approvals",
          "interrupt",
          "resume",
          "image_input",
          "steer",
          "fork",
          "completion",
          "partial_answers",
        ],
        approvalModes: ["ask", "auto", "full_auto"],
        models: [
          {
            id: "gpt-test",
            label: "GPT Test",
            isDefault: true,
            reasoningEfforts: ["medium", "high"],
          },
        ],
      },
    });
    expect(holder.received().map(({ method }) => method)).not.toContain(
      "turn/start",
    );
  });

  test("reports a version the compatibility policy refuses as unsupported, with the recommended one", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const requestId = crypto.randomUUID();
    const configDir = path.join(holder.root, "codex-home");
    mkdirSync(configDir);
    client.send({
      type: "harness.probe",
      requestId,
      harness: "codex",
      executable: fakeCodex(holder.root, "outdated"),
      configDir,
      launch: PLAIN_LAUNCH,
    });
    const policy = bundledHarnessCompatibility().compatibility.find(
      ({ harness }) => harness === "codex",
    );
    expect((await client.waitFor(is("harness.probed"))).outcome).toEqual({
      type: "unsupported",
      version: FAKE_OUTDATED_VERSION,
      recommendedVersion: policy?.recommendedVersion ?? null,
    });
  });

  test("reports a signed-out harness and one without an adapter", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const configDir = path.join(holder.root, "codex-home");
    mkdirSync(configDir);
    const signedOut = crypto.randomUUID();
    client.send({
      type: "harness.probe",
      requestId: signedOut,
      harness: "codex",
      executable: fakeCodex(holder.root, "signed_out"),
      configDir,
      launch: PLAIN_LAUNCH,
    });
    const opencode = crypto.randomUUID();
    client.send({
      type: "harness.probe",
      requestId: opencode,
      harness: "opencode",
      executable: "/nonexistent/opencode",
      configDir,
      launch: PLAIN_LAUNCH,
    });
    const probed = async (requestId: string) =>
      client.waitFor(
        (
          message,
        ): message is Extract<SidecarMessage, { type: "harness.probed" }> =>
          message.type === "harness.probed" && message.requestId === requestId,
      );
    expect((await probed(signedOut)).outcome).toEqual({
      type: "needs_login",
      version: FAKE_CODEX_VERSION,
    });
    expect((await probed(opencode)).outcome).toMatchObject({
      type: "failed",
      reason: "unsupported",
    });
  });

  test("reports Claude Code's exhausted plan limit, and a missing CLI as unavailable", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const configDir = path.join(holder.root, "claude-code-home");
    mkdirSync(configDir);
    const limited = crypto.randomUUID();
    client.send({
      type: "harness.probe",
      requestId: limited,
      harness: "claude-code",
      executable: fakeClaude(holder.root, "probe"),
      configDir,
      launch: PLAIN_LAUNCH,
    });
    const missing = crypto.randomUUID();
    client.send({
      type: "harness.probe",
      requestId: missing,
      harness: "claude-code",
      executable: "/nonexistent/claude",
      configDir,
      launch: PLAIN_LAUNCH,
    });
    const probed = async (requestId: string) =>
      client.waitFor(
        (
          message,
        ): message is Extract<SidecarMessage, { type: "harness.probed" }> =>
          message.type === "harness.probed" && message.requestId === requestId,
      );
    expect((await probed(limited)).outcome).toEqual({
      type: "limit_until",
      version: FAKE_CLAUDE_VERSION,
      resetsAt: "2099-10-28T14:00:00Z",
    });
    expect((await probed(missing)).outcome).toMatchObject({
      type: "failed",
      reason: "harness_unavailable",
    });
  });

  test("answers a completion in a folder of its own, with no MCP server and no session kept", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = crypto.randomUUID();
    const configDir = path.join(holder.root, "claude-code-home");
    mkdirSync(configDir, { recursive: true });
    client.send({
      type: "completion.start",
      runId,
      harness: "claude-code",
      executable: fakeClaude(holder.root, "structured_answer"),
      configDir,
      launch: PLAIN_LAUNCH,
      model: "sonnet",
      reasoningEffort: null,
      instructions: "Answer with the JSON the schema describes.",
      messages: [{ role: "user", content: "Suggest a title for the thread." }],
      outputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      },
    });
    const finished = await client.waitFor(is("run.finished", runId));
    expect(finished).toMatchObject({
      outcome: "completed",
      harnessSessionId: null,
      harnessBoundary: null,
    });
    const answer = JSON.stringify(FAKE_STRUCTURED_ANSWER);
    expect(
      chunksOf(client, runId).some(
        (chunk) =>
          chunk.type === "TEXT_MESSAGE_CONTENT" &&
          JSON.stringify(chunk).includes(JSON.stringify(answer).slice(1, -1)),
      ),
    ).toBe(true);
    expect(
      holder
        .received()
        .some(({ request }) => request?.subtype === "mcp_set_servers"),
    ).toBe(false);
    // The folder it ran in is gone once it finished.
    const { cwd } = v.parse(
      v.object({ cwd: v.string() }),
      holder.startups().at(-1),
    );
    expect(path.basename(cwd)).toStartWith("stella-completion-");
    expect(existsSync(cwd)).toBe(false);
  });

  test("cleans up a dictation in a warm Claude Code, which ends when the desktop goes", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const configDir = path.join(holder.root, "claude-code-home");
    mkdirSync(configDir, { recursive: true });
    const warm = () => {
      client.send({
        type: "dictation.warm",
        harness: "claude-code",
        executable: fakeClaude(holder.root, "dictation_cleanup"),
        configDir,
        launch: PLAIN_LAUNCH,
        owner: "account-a",
        idleMs: 60_000,
      });
    };
    warm();
    const transcript = "please send the lease to the tenant before friday";
    // Each question is a new one, so the first a warm process takes is cleaned.
    const cleaned = async () => {
      const requestId = crypto.randomUUID();
      client.send({
        type: "dictation.clean_up",
        requestId,
        owner: "account-a",
        request: { transcript },
      });
      const answer = await client.waitFor(
        (
          message,
        ): message is Extract<SidecarMessage, { type: "dictation.cleaned" }> =>
          message.type === "dictation.cleaned" &&
          message.requestId === requestId,
      );
      return answer.outcome.type === "failed" &&
        answer.outcome.reason === "not_ready"
        ? undefined
        : answer.outcome;
    };
    expect(
      await waitFor(cleaned, {
        description: "a warm process to clean the dictation up",
        timeoutMs: 20_000,
      }),
    ).toEqual({
      type: "cleaned",
      segments: [{ type: "text", text: `${transcript}.`, bold: false }],
    });
    warm();
    await waitFor(() => (holder.startups().length === 2 ? true : undefined), {
      description: "the next waiting process",
      intervalMs: 5,
      timeoutMs: 20_000,
    });
    const folders = holder
      .startups()
      .map((startup) => v.parse(v.object({ cwd: v.string() }), startup).cwd);
    client.close();
    await waitFor(
      () => (folders.some((folder) => existsSync(folder)) ? undefined : true),
      {
        description: "every process's folder to be removed",
        intervalMs: 5,
        timeoutMs: 20_000,
      },
    );
  });

  test("fails a completion whose file it cannot get, before its harness starts", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = crypto.randomUUID();
    const configDir = path.join(holder.root, "claude-code-home");
    mkdirSync(configDir, { recursive: true });
    client.send({
      type: "completion.start",
      runId,
      harness: "claude-code",
      executable: fakeClaude(holder.root, "structured_answer"),
      configDir,
      launch: PLAIN_LAUNCH,
      model: "sonnet",
      reasoningEffort: null,
      instructions: "Answer with the JSON the schema describes.",
      messages: [{ role: "user", content: "Name the parties to the lease." }],
      attachments: [
        {
          path: "attachments/0192f3a0-6b1c-7d2e-8f30-0000000000f2/lease.pdf",
          url: "https://files.example.test/unreachable",
        },
      ],
    });
    const finished = await client.waitFor(is("run.finished", runId));
    expect(finished).toMatchObject({ outcome: "failed" });
    expect(holder.startups()).toEqual([]);
  });

  test("a run whose Claude Code session was not saved finishes without it, and a restarted holder starts the next turn from the chat's messages", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = claudeRunStart(first.client, holder, "session_writes_lost");
    const finished = await first.client.waitFor(is("run.finished", runId));
    // The CLI says so only as it exits, after the turn completed.
    expect(finished).toMatchObject({
      outcome: "completed",
      harnessSessionId: null,
      harnessBoundary: null,
      harnessSessionLost: "session_not_saved",
    });
    // The turn had named its session: the finish is what drops it.
    expect(chunksOf(first.client, runId)).toContainEqual(
      expect.objectContaining({
        type: "CUSTOM",
        name: harnessSessionIdEvent("claude-code"),
      }),
    );
    first.client.send({ type: "shutdown" });
    expect(await holder.exited).toBe(0);

    // A new holder knows nothing of the first: the start alone says the
    // chat's session was lost, as the API keeps it.
    const restarted = await spawnHolder(holder);
    const { client } = await desktop(restarted);
    const nextId = startRun(
      client,
      restarted,
      {
        harness: "claude-code",
        executable: fakeClaude(restarted.root, "session_writes_lost"),
        model: "sonnet",
      },
      { session: { type: "lost", reason: "session_not_saved" } },
    );
    expect(await client.waitFor(is("run.finished", nextId))).toMatchObject({
      outcome: "completed",
    });
    expect(chunksOf(client, nextId)).toContainEqual(
      expect.objectContaining({
        type: "CUSTOM",
        name: HARNESS_CONTINUATION_EVENT,
        value: expect.objectContaining({
          type: "resume_unavailable",
          reason: "session_not_saved",
        }),
      }),
    );
    const [, second] = restarted.startups();
    const { args } = v.parse(v.object({ args: v.array(v.string()) }), second);
    // A new session of its own, not the one the first holder lost.
    expect(args.filter((arg) => arg.startsWith("--resume"))).toEqual([]);
    expect(args.filter((arg) => arg.startsWith("--session-id="))).toHaveLength(
      1,
    );
  });

  test.each([
    {
      ends: "whose Codex history was refused finishes without its session",
      scenario: "resume_history_refused",
      sessionId: null,
      lost: "session_not_saved",
    },
    {
      ends: "that failed for any other reason keeps its session",
      scenario: "resume_turn_failed",
      sessionId: FAKE_RESUMED_THREAD_ID,
      lost: null,
    },
  ] as const)("a run $ends", async ({ scenario, sessionId, lost }) => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, scenario, {
      session: { type: "resume", sessionId: FAKE_RESUMED_THREAD_ID },
    });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "failed",
      harnessSessionId: sessionId,
      harnessBoundary: null,
      harnessSessionLost: lost,
    });
  });

  test("a kept Claude Code process that could not save its session says so as it exits, and a restarted holder starts the chat's next turn fresh", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = claudeRunStart(
      first.client,
      holder,
      "background_session_writes_lost",
    );
    // The turn left a server running: the process is kept, and the run
    // finishes with its session.
    const finished = await first.client.waitFor(is("run.finished", runId));
    expect(finished).toMatchObject({
      outcome: "completed",
      harnessSessionLost: null,
    });
    expect(finished.harnessSessionId).toMatch(/^[0-9a-f-]{36}$/u);
    // Only now does the server exit, the kept process with it, and the CLI
    // says then that it could not save the session: after the run's finish.
    writeFileSync(`${holder.fakeLog}.release`, "");
    expect(await first.client.waitFor(is("run.session_lost", runId))).toEqual({
      type: "run.session_lost",
      runId,
      reason: "session_not_saved",
    });
    const order = first.client.messages.flatMap((message) =>
      "runId" in message &&
      message.runId === runId &&
      (message.type === "run.finished" ||
        message.type === "background.tasks" ||
        message.type === "run.session_lost")
        ? [
            message.type === "background.tasks"
              ? `background ${String(message.count)}`
              : message.type,
          ]
        : [],
    );
    expect(order).toEqual([
      "background 1",
      "run.finished",
      "background 0",
      "run.session_lost",
    ]);
    // A desktop that connects later hears it again.
    const again = await desktop(holder);
    expect(await again.client.waitFor(is("run.session_lost", runId))).toEqual({
      type: "run.session_lost",
      runId,
      reason: "session_not_saved",
    });
    again.client.send({ type: "shutdown" });
    expect(await holder.exited).toBe(0);

    // A new holder knows nothing of the first: the start alone says the
    // chat's session was lost, as the API keeps the late report.
    const restarted = await spawnHolder(holder);
    const { client } = await desktop(restarted);
    const nextId = startRun(
      client,
      restarted,
      {
        harness: "claude-code",
        executable: fakeClaude(
          restarted.root,
          "background_session_writes_lost",
        ),
        model: "sonnet",
      },
      { session: { type: "lost", reason: "session_not_saved" } },
    );
    expect(await client.waitFor(is("run.finished", nextId))).toMatchObject({
      outcome: "completed",
    });
    expect(chunksOf(client, nextId)).toContainEqual(
      expect.objectContaining({
        type: "CUSTOM",
        name: HARNESS_CONTINUATION_EVENT,
        value: expect.objectContaining({
          type: "resume_unavailable",
          reason: "session_not_saved",
        }),
      }),
    );
    const [, second] = restarted.startups();
    const { args } = v.parse(v.object({ args: v.array(v.string()) }), second);
    expect(args.filter((arg) => arg.startsWith("--resume"))).toEqual([]);
    expect(args.filter((arg) => arg.startsWith("--session-id="))).toHaveLength(
      1,
    );
  });

  test("runs Claude Code on the loopback proxy and a run secret, never the run token", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = claudeRunStart(client, holder, "stella_tools");
    const finished = await client.waitFor(is("run.finished", runId));
    expect(finished).toMatchObject({ outcome: "completed" });
    expect(finished.harnessSessionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(chunksOf(client, runId)).toContainEqual(
      expect.objectContaining({
        type: "TOOL_CALL_START",
        toolCallName: "search_case_law",
      }),
    );
    const registered = holder
      .received()
      .find(({ request }) => request?.subtype === "mcp_set_servers");
    const server = v.parse(
      v.object({
        stella: v.object({
          url: v.string(),
          headers: v.object({ Authorization: v.string() }),
        }),
      }),
      registered?.request?.servers,
    ).stella;
    expect(server.url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/${runId}$`, "u"),
    );
    expect(server.headers.Authorization).toMatch(/^Bearer \S{43,}$/u);
    expect(JSON.stringify(holder.received())).not.toContain(RUN_TOKEN);
    // This holder can register no browser host with Chrome (it has no
    // home folder), so the harness is offered no browser tools.
    expect(
      Object.keys(
        v.parse(
          v.record(v.string(), v.unknown()),
          registered?.request?.servers,
        ),
      ),
    ).toEqual(["stella"]);
  });

  test("hands each harness the turn's attached image from its copy; a PDF reaches Claude only", async () => {
    // A real 1x1 PNG and a one-page PDF, already copied by an earlier turn,
    // so nothing is fetched: the link below is never read.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    );
    const pdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
      "latin1",
    );
    const image = "attachments/019a0000-0000-7000-8000-0000000000a1/plan.png";
    const document =
      "attachments/019a0000-0000-7000-8000-0000000000a2/smlouva.pdf";
    const earlier =
      "attachments/019a0000-0000-7000-8000-0000000000a3/earlier.png";
    const holder = await spawnHolder();
    const workspaceDir = path.join(holder.root, "workspace");
    for (const [at, bytes] of [
      [image, png],
      [document, pdf],
      [earlier, png],
    ] as const) {
      mkdirSync(path.join(workspaceDir, path.dirname(at)), {
        recursive: true,
      });
      writeFileSync(path.join(workspaceDir, at), bytes);
    }
    const turn = {
      attachments: [image, document, earlier].map((at) => ({
        path: at,
        url: "https://files.example.test/never-read",
      })),
      messages: [
        { role: "user", content: `Earlier: ${earlier}` },
        { role: "assistant", content: "Seen." },
        {
          role: "user",
          content: [
            { type: "text", content: "Compare the plan with the contract." },
            { type: "text", content: `The plan is at ${image}.` },
            { type: "text", content: `The contract is at ${document}.` },
          ],
        },
      ],
    };
    const { client } = await desktop(holder);
    const claudeRun = startRun(
      client,
      holder,
      {
        harness: "claude-code",
        executable: fakeClaude(holder.root, "stella_tools"),
        model: "sonnet",
      },
      turn,
    );
    expect(await client.waitFor(is("run.finished", claudeRun))).toMatchObject({
      outcome: "completed",
    });
    const codexRun = runStart(client, holder, "stella_tools", turn);
    expect(await client.waitFor(is("run.finished", codexRun))).toMatchObject({
      outcome: "completed",
    });

    // The member's own message carries the files they attached.
    const userMessage = holder
      .received()
      .find(
        (entry) =>
          entry.type === "user" &&
          JSON.stringify(Reflect.get(entry, "origin")) === '{"kind":"human"}',
      );
    expect(userMessage).toMatchObject({
      message: {
        content: [
          {
            type: "image",
            source: { media_type: "image/png", data: png.toString("base64") },
          },
          {
            type: "document",
            source: {
              media_type: "application/pdf",
              data: pdf.toString("base64"),
            },
          },
          {
            type: "text",
            text: expect.stringContaining(`The contract is at ${document}.`),
          },
        ],
      },
    });
    const turnStart = holder
      .received()
      .find(({ method }) => method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      input: [
        {
          type: "image",
          url: `data:image/png;base64,${png.toString("base64")}`,
        },
        {
          type: "text",
          text: expect.stringContaining(`The contract is at ${document}.`),
        },
      ],
    });
    expect(holder.log()).toContain(
      "an attached file stays a path only: not_accepted",
    );
  });

  test("a Claude Code run finishes as interrupted or cancelled", async () => {
    for (const [type, outcome] of [
      ["run.interrupt", "interrupted"],
      ["run.cancel", "cancelled"],
    ] as const) {
      const holder = await spawnHolder();
      const { client } = await desktop(holder);
      const runId = claudeRunStart(client, holder, "interrupt");
      await client.waitFor(
        (message): message is SidecarMessage =>
          message.type === "run.event" &&
          message.runId === runId &&
          message.chunk.type === "TOOL_CALL_START",
      );
      client.send({ type, runId });
      expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
        outcome,
      });
      expect(
        holder
          .received()
          .filter(({ request }) => request?.subtype === "interrupt"),
      ).toHaveLength(1);
    }
  });

  test("streams a run's chunks numbered from 1 and finishes with the native session", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "stella_tools");
    const finished = await client.waitFor(is("run.finished", runId));
    expect(finished).toMatchObject({
      outcome: "completed",
      harnessSessionId: FAKE_THREAD_ID,
      harnessBoundary: "turn-1",
    });
    expect(seqs(client, runId)).toEqual(range(1, finished.seq));
    const chunks = chunksOf(client, runId);
    expect(chunks[0]).toMatchObject({ type: "RUN_STARTED", runId });
    expect(chunks.at(-1)).toMatchObject({ type: "RUN_FINISHED", runId });
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: "CUSTOM",
        name: "codex.session-id",
        value: { sessionId: FAKE_THREAD_ID },
      }),
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: "TOOL_CALL_START",
        toolCallName: "search_case_law",
      }),
    );
    // Nothing after the run's last message.
    expect(client.messages.at(-1)).toMatchObject({ type: "run.finished" });
  });

  test("keeps a step's output and diff in the store run.start names, never in or beside the linked folder the run works in, and no message to the desktop carries them", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    // The member's own folder, linked to the chat, with their work in it.
    const member = path.join(holder.root, "member");
    const linked = path.join(member, "Smith v Jones");
    mkdirSync(path.join(linked, "drafts"), { recursive: true });
    writeFileSync(
      path.join(linked, "drafts", "lease.md"),
      "The first draft.\n",
    );
    writeFileSync(path.join(linked, "notes.txt"), "Call the landlord.\n");
    const linkedBefore = treeOf(linked);
    // Stella's own place for the chat, apart from the member's folder.
    const stepOutputDir = path.join(holder.root, "runs", "chat.step-outputs");
    const runId = runStart(client, holder, "native_tools", {
      workspaceDir: linked,
      stepOutputDir,
    });
    await client.waitFor(is("run.finished", runId));
    const kept = (toolCallId: string) =>
      readFileSync(
        stepOutputPath({ stepOutputDir, runId, toolCallId }),
        "utf-8",
      );
    expect(kept("call-heredoc")).toBe(`{"bytes":22}\nzsh: permission denied`);
    expect(kept("call-long")).toBe(`{"bytes":2}\nok`);
    // An update keeps its diff; an added file's text reads as added lines.
    const diff = [
      "--- /workspace/drafts/lease.md",
      "+++ /workspace/drafts/lease.md",
      FAKE_PRIVATE_TEXT.diff,
      "--- /workspace/drafts/notice.md",
      "+++ /workspace/drafts/notice.md",
      "+-Rent is due monthly.",
      "++Rent is due quarterly.",
      "--- /workspace/drafts/annex.md",
      "+++ /workspace/final/annex.md",
      FAKE_PRIVATE_TEXT.diff,
      "",
    ].join("\n");
    expect(kept("call-edit")).toBe(
      `{"bytes":${String(Buffer.byteLength(diff))}}\n${diff}`,
    );
    // What the API receives is what the desktop receives: none of it.
    const sent = JSON.stringify(client.messages);
    expect(sent).not.toContain("permission denied");
    expect(sent).not.toContain("Rent is due");
    // The member's folder is as they left it; no store sits beside it.
    expect(treeOf(linked)).toEqual(linkedBefore);
    expect(
      readdirSync(member).filter((name) => name.endsWith(".step-outputs")),
    ).toEqual([]);
  });

  test("keeps a subagent's conversation in the run's own store, and no message to the desktop carries what it was told, wrote or reported", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const stepOutputDir = path.join(holder.root, "runs", "chat.step-outputs");
    const runId = runStart(client, holder, "subagent", { stepOutputDir });
    const request = await client.waitFor(is("run.approval_request", runId));
    client.send({
      type: "run.approval",
      runId,
      requestId: request.requestId,
      decision: "approve",
    });
    await client.waitFor(is("run.finished", runId));
    const kept = readFileSync(
      stepOutputPath({ stepOutputDir, runId, toolCallId: "call-spawn" }),
      "utf-8",
    );
    const newline = kept.indexOf("\n");
    const conversation = kept.slice(newline + 1);
    expect(JSON.parse(kept.slice(0, newline))).toEqual({
      bytes: Buffer.byteLength(conversation),
    });
    expect(parseChatLocalRunConversation(conversation)).toEqual([
      { role: "prompt", text: FAKE_PRIVATE_TEXT.subagentPrompt },
      { role: "report", text: FAKE_PRIVATE_TEXT.subagentReport },
      { role: "message", text: FAKE_PRIVATE_TEXT.subagentText },
    ]);
    // What the API receives is what the desktop receives: none of it, and
    // nothing the subagent thought, which is not kept either.
    const sent = JSON.stringify(client.messages);
    for (const text of [
      FAKE_PRIVATE_TEXT.subagentPrompt,
      FAKE_PRIVATE_TEXT.subagentText,
      FAKE_PRIVATE_TEXT.subagentReport,
      FAKE_PRIVATE_TEXT.subagentThinking,
    ]) {
      expect(sent).not.toContain(text);
    }
    expect(kept).not.toContain(FAKE_PRIVATE_TEXT.subagentThinking);
    // Each call of the subagent names it beside the call, never in its input.
    expect(chunksOf(client, runId)).toContainEqual(
      expect.objectContaining({
        type: "TOOL_CALL_START",
        toolCallId: "sub-rm",
        metadata: expect.objectContaining({
          [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: "call-spawn",
        }),
      }),
    );
  });

  test("keeps a completed turn's process for its background work, and the chat's next run continues in it", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const first = runStart(client, holder, "background_terminal");
    expect(await client.waitFor(is("run.finished", first))).toMatchObject({
      outcome: "completed",
      harnessSessionId: FAKE_THREAD_ID,
    });
    // Reported ahead of the run's end, so the chat never misses it.
    expect(
      client.messages.findIndex(
        (message) => message.type === "background.tasks",
      ),
    ).toBeLessThan(
      client.messages.findIndex((message) => message.type === "run.finished"),
    );
    const second = runStart(client, holder, "background_terminal", {
      session: { type: "resume", sessionId: FAKE_THREAD_ID },
    });
    expect(await client.waitFor(is("run.finished", second))).toMatchObject({
      outcome: "completed",
      harnessSessionId: FAKE_THREAD_ID,
    });
    expect(
      client.messages.filter((message) => message.type === "background.tasks"),
    ).toEqual([
      { type: "background.tasks", runId: first, count: 1 },
      // The next run took the process.
      { type: "background.tasks", runId: first, count: 0 },
    ]);
    expect(holder.startups()).toHaveLength(1);
    const methods = holder.received().map(({ method }) => method);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(2);
    expect(methods).not.toContain("thread/resume");
  });

  test.each([
    { ends: "between runs", scenario: "subagent_activity_outlives_turn" },
    { ends: "as its run ends", scenario: "subagent_ends_with_turn" },
  ] as const)(
    "keeps the process of a subagent that ends $ends for the chat's next run, which continues in it",
    async ({ scenario }) => {
      const holder = await spawnHolder();
      const { client } = await desktop(holder);
      const first = runStart(client, holder, scenario);
      await client.waitFor(is("run.finished", first));
      await client.waitFor(
        (
          message,
        ): message is Extract<SidecarMessage, { type: "background.tasks" }> =>
          message.type === "background.tasks" && message.count === 0,
      );
      const second = runStart(client, holder, scenario, {
        session: { type: "resume", sessionId: FAKE_THREAD_ID },
      });
      expect(await client.waitFor(is("run.finished", second))).toMatchObject({
        outcome: "completed",
        harnessSessionId: FAKE_THREAD_ID,
      });
      expect(holder.startups()).toHaveLength(1);
      expect(holder.received().map(({ method }) => method)).not.toContain(
        "thread/resume",
      );
    },
  );

  /** The pid each fake harness started as, in order. */
  const harnessPids = (holder: Place) =>
    holder
      .startups()
      .map((startup) => v.parse(v.object({ pid: v.number() }), startup).pid);
  const isAlive = (pid: number) =>
    Result.isOk(Result.try(() => process.kill(pid, 0)));
  const backgroundCounts = (client: Client, runId: string) =>
    client.messages.flatMap((message) =>
      message.type === "background.tasks" && message.runId === runId
        ? [message.count]
        : [],
    );
  const backgroundEnded = async (client: Client, runId: string) =>
    await client.waitFor(
      (
        message,
      ): message is Extract<SidecarMessage, { type: "background.tasks" }> =>
        message.type === "background.tasks" &&
        message.runId === runId &&
        message.count === 0,
    );

  /**
   * The holder handled everything sent so far: it answers in order, and a
   * run that left no work is answered at once.
   */
  const answered = async (client: Client) => {
    const none = crypto.randomUUID();
    client.send({ type: "background.stop", runId: none });
    await backgroundEnded(client, none);
  };

  test.each([
    {
      harness: "Codex",
      start: (client: Client, at: Place) =>
        runStart(client, at, "background_terminal"),
      stopped: { cleaned: ["call-serve"] },
    },
    {
      harness: "Claude Code",
      start: (client: Client, at: Place) =>
        claudeRunStart(client, at, "background_command_waits"),
      stopped: { stoppedTask: "task-serve" },
    },
    {
      harness: "Claude Code (sub-agent)",
      start: (client: Client, at: Place) =>
        claudeRunStart(client, at, "background_agent"),
      stopped: { stoppedTask: "task-agent" },
    },
  ])(
    "a stop of a run's background work ends it and its $harness process, and says 0 only once both are gone",
    async ({ start, stopped }) => {
      const holder = await spawnHolder();
      const { client } = await desktop(holder);
      const runId = start(client, holder);
      await client.waitFor(is("run.finished", runId));
      const [pid = panic("The fake harness logged no pid")] =
        harnessPids(holder);
      expect(isAlive(pid)).toBe(true);
      // Pressed twice: the second asks for what the first already does.
      client.send({ type: "background.stop", runId });
      client.send({ type: "background.stop", runId });
      await backgroundEnded(client, runId);
      expect(isAlive(pid)).toBe(false);
      expect(fakeEntries(holder.fakeLog)).toContainEqual(stopped);
      // Asked once more, nothing is left: the count says so again.
      client.send({ type: "background.stop", runId });
      await answered(client);
      expect(backgroundCounts(client, runId)).toEqual([1, 0, 0]);
    },
  );

  test("a run started while the chat's background work is being stopped waits for it and starts its own process", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const first = runStart(client, holder, "background_terminal");
    await client.waitFor(is("run.finished", first));
    client.send({ type: "background.stop", runId: first });
    const second = runStart(client, holder, "stella_tools");
    expect(await client.waitFor(is("run.finished", second))).toMatchObject({
      outcome: "completed",
    });
    expect(backgroundCounts(client, first)).toEqual([1, 0]);
    const entries = fakeEntries(holder.fakeLog);
    const startups = entries.flatMap((entry, index) =>
      "startup" in entry ? [index] : [],
    );
    expect(startups).toHaveLength(2);
    expect(entries.findIndex((entry) => "cleaned" in entry)).toBeLessThan(
      startups[1] ?? -1,
    );
  });

  test("a stop that names a run whose process the chat's next run took, or another chat's run, stops neither", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const first = runStart(client, holder, "background_terminal_next_waits");
    await client.waitFor(is("run.finished", first));
    await answered(client);
    expect(backgroundCounts(client, first)).toEqual([1]);
    const second = runStart(client, holder, "background_terminal_next_waits", {
      session: { type: "resume", sessionId: FAKE_THREAD_ID },
    });
    client.send({ type: "background.stop", runId: first });
    await answered(client);
    expect(backgroundCounts(client, first)).toEqual([1, 0, 0]);
    expect(
      fakeEntries(holder.fakeLog).filter((entry) => "cleaned" in entry),
    ).toEqual([]);
    expect(holder.startups()).toHaveLength(1);
    client.send({ type: "run.interrupt", runId: second });
    await client.waitFor(is("run.finished", second));
  });

  test("a stop after the turn completed keeps nothing running", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "background_terminal_late_list");
    // The turn's last chunk is out; its process is not kept yet.
    await client.waitFor(
      (message): message is Extract<SidecarMessage, { type: "run.event" }> =>
        message.type === "run.event" &&
        message.runId === runId &&
        message.chunk.type === "RUN_FINISHED",
    );
    client.send({ type: "run.interrupt", runId });
    await client.waitFor(is("run.finished", runId));
    expect(
      client.messages.filter((message) => message.type === "background.tasks"),
    ).toEqual([]);
    expect(
      fakeEntries(holder.fakeLog).filter((entry) => "cleaned" in entry),
    ).toContainEqual({ cleaned: ["call-serve"] });
  });

  test("a desktop on another API origin ends the kept processes before a run starts in their folder", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const kept = runStart(first.client, holder, "background_terminal");
    await first.client.waitFor(is("run.finished", kept));
    first.client.close();
    const other = "https://other.example.test";
    const client = await connect(holder.endpoint);
    client.send({ ...helloMessage(holder), apiOrigin: other });
    await client.waitFor(is("hello"));
    const next = runStart(client, holder, "stella_tools", {
      mcp: {
        serverName: "stella",
        url: `${other}/mcp`,
        token: RUN_TOKEN,
        expiresAt: "2026-10-28T12:00:00.000Z",
      },
    });
    expect(await client.waitFor(is("run.finished", next))).toMatchObject({
      outcome: "completed",
    });
    // The old origin's process and its work were gone before the new
    // harness started in the folder.
    const entries = fakeEntries(holder.fakeLog);
    const cleaned = entries.findIndex((entry) => "cleaned" in entry);
    const startups = entries.flatMap((entry, index) =>
      "startup" in entry ? [index] : [],
    );
    expect(startups).toHaveLength(2);
    expect(cleaned).toBeGreaterThan(-1);
    expect(cleaned).toBeLessThan(startups[1] ?? -1);
  });

  test("a stop of a run that would continue a kept process ends that process, and no turn starts", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const first = runStart(client, holder, "background_terminal");
    await client.waitFor(is("run.finished", first));
    const second = runStart(client, holder, "background_terminal", {
      session: { type: "resume", sessionId: FAKE_THREAD_ID },
    });
    client.send({ type: "run.cancel", runId: second });
    expect(await client.waitFor(is("run.finished", second))).toMatchObject({
      outcome: "cancelled",
    });
    const methods = holder.received().map(({ method }) => method);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(
      fakeEntries(holder.fakeLog).filter((entry) => "cleaned" in entry),
    ).toContainEqual({ cleaned: ["call-serve"] });
  });

  test("a fork of a kept process's session ends that process and continues the session as a new one", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const launch = {
      harness: "codex",
      executable: fakeCodex(holder.root, "background_terminal"),
      model: "gpt-test",
    } as const;
    const first = startRun(client, holder, launch);
    const finished = await client.waitFor(is("run.finished", first));
    expect(finished).toMatchObject({
      outcome: "completed",
      harnessSessionId: FAKE_THREAD_ID,
      harnessBoundary: "turn-1",
    });
    // The same launch as the kept process, which would otherwise take the
    // turn: only the fork tells them apart.
    writeFileSync(
      launch.executable,
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SERVER}" "fork_ok" "$@"\n`,
    );
    const second = startRun(client, holder, launch, {
      session: {
        type: "fork",
        sessionId: FAKE_THREAD_ID,
        boundary: finished.harnessBoundary ?? "",
      },
    });
    expect(await client.waitFor(is("run.finished", second))).toMatchObject({
      outcome: "completed",
      harnessSessionId: FAKE_FORKED_THREAD_ID,
      harnessBoundary: "turn-1",
    });
    // The work the kept process held belongs to the turns the fork leaves
    // out: it ended before the fork's harness started.
    expect(holder.startups()).toHaveLength(2);
    expect(
      fakeEntries(holder.fakeLog).filter((entry) => "cleaned" in entry),
    ).toContainEqual({ cleaned: ["call-serve"] });
    expect(
      holder.received().find(({ method }) => method === "thread/fork")?.params,
    ).toMatchObject({ threadId: FAKE_THREAD_ID, lastTurnId: "turn-1" });
  });

  test("a network policy changed between turns holds the next turn: the kept process ends, and a harness that cannot keep the limit refuses it typed", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const first = runStart(client, holder, "background_terminal");
    await client.waitFor(is("run.finished", first));
    const second = runStart(client, holder, "background_terminal", {
      session: { type: "resume", sessionId: FAKE_THREAD_ID },
      policy: {
        network: "closed",
        fs: "workspace",
        approvals: "ask",
        browserSiteGrants: [],
      },
    });
    expect(await client.waitFor(is("run.finished", second))).toMatchObject({
      outcome: "failed",
    });
    expect(chunksOf(client, second).at(-1)).toMatchObject({
      type: "RUN_ERROR",
      code: AI_FAILURE_CODES.local_runner_network_policy_unavailable,
    });
    // The kept process ran under the open network; it never takes the turn.
    expect(
      fakeEntries(holder.fakeLog).filter((entry) => "cleaned" in entry),
    ).toContainEqual({ cleaned: ["call-serve"] });
    const methods = holder.received().map(({ method }) => method);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(holder.startups()).toHaveLength(1);
  });

  test("ends a chat's kept process before a run with another session starts", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const first = runStart(client, holder, "background_terminal");
    await client.waitFor(is("run.finished", first));
    const second = runStart(client, holder, "stella_tools");
    expect(await client.waitFor(is("run.finished", second))).toMatchObject({
      outcome: "completed",
    });
    expect(
      client.messages.filter((message) => message.type === "background.tasks"),
    ).toEqual([
      { type: "background.tasks", runId: first, count: 1 },
      { type: "background.tasks", runId: first, count: 0 },
    ]);
    expect(holder.startups()).toHaveLength(2);
    expect(
      fakeEntries(holder.fakeLog).filter((entry) => "cleaned" in entry),
    ).toContainEqual({ cleaned: ["call-serve"] });
  });

  test("reports a kept process's background work again to a desktop that reconnects", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = runStart(first.client, holder, "background_terminal");
    await first.client.waitFor(is("run.finished", runId));
    first.client.close();
    const { client } = await desktop(holder);
    expect(await client.waitFor(is("background.tasks", runId))).toEqual({
      type: "background.tasks",
      runId,
      count: 1,
    });
  });

  test("hands the harness the loopback proxy and a run secret, never the run token", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "stella_tools");
    await client.waitFor(is("run.finished", runId));
    const threadStart = holder
      .received()
      .find(({ method }) => method === "thread/start");
    const server = v.parse(
      v.object({
        url: v.string(),
        http_headers: v.object({ Authorization: v.string() }),
      }),
      v.parse(
        v.object({ config: v.record(v.string(), v.unknown()) }),
        threadStart?.params,
      ).config["mcp_servers.stella"],
    );
    expect(server.url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/${runId}$`, "u"),
    );
    expect(server.http_headers.Authorization).toMatch(/^Bearer \S{43,}$/u);
    expect(JSON.stringify(holder.received())).not.toContain(RUN_TOKEN);
    const secret = holder.secret();
    client.send({ type: "shutdown" });
    expect(await holder.exited).toBe(0);
    expect(holder.log()).not.toContain(RUN_TOKEN);
    expect(holder.log()).not.toContain(secret);
  });

  test("with the protocol log on, the holder log has each message's structure and none of its content", async () => {
    const holder = await spawnHolder(place(), {
      STELLA_AGENT_PROTOCOL_LOG: "redacted",
    });
    const { client } = await desktop(holder);
    const codexRun = runStart(client, holder, "stella_tools");
    await client.waitFor(is("run.finished", codexRun));
    const claudeRun = claudeRunStart(client, holder, "stella_tools");
    await client.waitFor(is("run.finished", claudeRun));
    const secret = holder.secret();
    client.send({ type: "shutdown" });
    expect(await holder.exited).toBe(0);
    const log = holder.log();
    expect(log).toContain("the protocol log is on");
    for (const line of [
      /protocol sidecar connection=1 in type=run\.start runId=#[0-9a-f]{8} /u,
      /protocol sidecar connection=1 out type=run\.finished /u,
      /protocol codex pid=\d+ out method=turn\/start id=\d+ /u,
      /protocol codex pid=\d+ in method=turn\/completed /u,
      /protocol claude-code pid=\d+ out type=user /u,
      /protocol claude-code pid=\d+ in type=result /u,
    ]) {
      expect(log).toMatch(line);
    }
    // What the member and the model wrote, and where the run's files are.
    const written = [codexRun, claudeRun]
      .flatMap((runId) => chunksOf(client, runId))
      .flatMap((chunk) =>
        ["delta", "content", "args", "result"].flatMap((key) => {
          const value: unknown = chunk[key];
          return typeof value === "string" && value.length >= 6 ? [value] : [];
        }),
      );
    expect(written.length).toBeGreaterThan(0);
    for (const content of [
      "Find the lease decision.",
      "Use the stella MCP server.",
      RUN_TOKEN,
      secret,
      holder.root,
      ...written,
    ]) {
      expect(log).not.toContain(content);
    }
  });

  test("hands the harness the run's approval mode and the computer's package cache", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "stella_tools");
    await client.waitFor(is("run.finished", runId));
    const threadStart = v.parse(
      v.looseObject({
        approvalPolicy: v.string(),
        permissions: v.string(),
        config: v.record(v.string(), v.unknown()),
      }),
      holder.received().find(({ method }) => method === "thread/start")?.params,
    );
    // The run starts at Ask: Codex's untrusted policy.
    expect(threadStart.approvalPolicy).toBe("untrusted");
    expect(
      threadStart.config[`permissions.${threadStart.permissions}`],
    ).toMatchObject({
      filesystem: {
        [path.join(holder.root, "agent-package-cache")]: "write",
        [path.join(holder.root, "runs")]: "deny",
      },
    });
    const claudeRunId = startRun(
      client,
      holder,
      {
        harness: "claude-code",
        executable: fakeClaude(holder.root, "stella_tools"),
        model: "sonnet",
      },
      { policy: { network: "open", fs: "workspace", approvals: "auto" } },
    );
    await client.waitFor(is("run.finished", claudeRunId));
    expect(JSON.stringify(holder.startups())).toContain(
      '"--permission-mode=auto"',
    );
  });

  test("hands the harness the run's reasoning effort", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = startRun(
      client,
      holder,
      {
        harness: "claude-code",
        executable: fakeClaude(holder.root, "stella_tools"),
        model: "sonnet",
      },
      { reasoningEffort: "high" },
    );
    await client.waitFor(is("run.finished", runId));
    expect(JSON.stringify(holder.startups())).toContain('"--effort=high"');
  });

  test("relays an approval with one request id and returns the decision", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "approval");
    const request = await client.waitFor(is("run.approval_request", runId));
    // A command approval names the command; the harness's reason rides along.
    expect(request).toMatchObject({
      kind: "command",
      summary: "rm draft.md",
    });
    expect(request.requestId).toMatch(/^[0-9a-f-]{36}$/u);
    const pause = chunksOf(client, runId).at(-1);
    expect(pause).toMatchObject({
      type: "RUN_FINISHED",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: request.requestId,
            message: "rm draft.md",
            metadata: { reason: "Deletes a file" },
          },
        ],
      },
    });
    client.send({
      type: "run.approval",
      runId,
      requestId: request.requestId,
      decision: "deny",
    });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "completed",
    });
    const answer = holder
      .received()
      .find(
        (message) =>
          message.method === undefined && message.result !== undefined,
      );
    expect(answer?.result).toEqual({ decision: "decline" });
  });

  test("a command approval without a reason still names what it would run", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "approval_without_reason");
    const request = await client.waitFor(is("run.approval_request", runId));
    expect(request.summary).toBe("rm draft.md");
    client.send({
      type: "run.approval",
      runId,
      requestId: request.requestId,
      decision: "deny",
    });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "completed",
    });
  });

  test("answers a blocking question under the request id its pause carries", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "blocking_question");
    const pause = await client.waitFor(
      (message): message is Extract<SidecarMessage, { type: "run.event" }> =>
        message.type === "run.event" &&
        message.runId === runId &&
        message.chunk.type === "RUN_FINISHED",
    );
    const outcome = v.parse(
      v.object({
        type: v.literal("interrupt"),
        interrupts: v.tuple([
          v.object({ id: v.string(), toolCallId: v.string() }),
        ]),
      }),
      pause.chunk["outcome"],
    );
    const [{ id: requestId, toolCallId }] = outcome.interrupts;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(toolCallId).toBe("ask-1");
    // A response to a request the run does not hold changes nothing.
    client.send({
      type: "run.answer",
      runId,
      requestId: crypto.randomUUID(),
      answers: { law: ["Slovak"] },
    });
    client.send({
      type: "run.answer",
      runId,
      requestId,
      answers: { law: ["Czech"] },
    });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "completed",
    });
    const replies = holder
      .received()
      .filter(
        (message) =>
          message.method === undefined && message.result !== undefined,
      )
      .map(({ result }) => result);
    expect(replies).toEqual([{ answers: { law: { answers: ["Czech"] } } }]);
    // The answered question closes as resolved, never as withdrawn.
    const closures = chunksOf(client, runId).flatMap((chunk) =>
      chunk["name"] === DESKTOP_RUNNER_REQUEST_EVENT
        ? [v.parse(desktopRunnerRequestEventSchema, chunk["value"])]
        : [],
    );
    expect(closures).toContainEqual({ requestId, status: "resolved" });
  });

  test("interrupt finishes as interrupted, cancel as cancelled", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    for (const [type, outcome] of [
      ["run.interrupt", "interrupted"],
      ["run.cancel", "cancelled"],
    ] as const) {
      const runId = runStart(client, holder, "interrupt_queued");
      await client.waitFor(
        (message): message is SidecarMessage =>
          message.type === "run.event" &&
          message.runId === runId &&
          message.chunk.type === "TOOL_CALL_START",
      );
      client.send({ type, runId });
      expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
        outcome,
      });
    }
  });

  test("hands a run.input to the running turn and reports on the run's stream that the harness took it", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "steered");
    await client.waitFor(
      (message): message is SidecarMessage =>
        message.type === "run.event" &&
        message.runId === runId &&
        message.chunk.type === "TOOL_CALL_START",
    );
    const inputId = crypto.randomUUID();
    client.send({
      type: "run.input",
      runId,
      inputId,
      message: { role: "user", content: "Also check the annex." },
    });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "completed",
    });
    const reports = chunksOf(client, runId).filter(
      (chunk) =>
        chunk.type === "CUSTOM" && chunk["name"] === DESKTOP_RUNNER_INPUT_EVENT,
    );
    expect(reports.map((chunk) => chunk["value"])).toEqual([
      { inputId, status: "accepted" },
    ]);
    // The harness was handed the text as the running turn's input.
    expect(
      holder.received().find(({ method }) => method === "turn/steer")?.params,
    ).toMatchObject({
      input: [{ type: "text", text: "Also check the annex." }],
    });
  });

  test("starts Codex with the launch's overrides and environment, and only asks it anything once the desktop granted its process", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const override = 'model_provider="openai_chatgpt_plan"';
    const runId = runStart(client, holder, "stella_tools", {
      launch: {
        configOverrides: [override],
        environment: { STELLA_CODEX_TOKEN_BROKER: "/tmp/broker/s" },
        removedEnvironment: ["OPENAI_API_KEY"],
        clientName: "Stella",
        processGrant: true,
      },
    });
    const reported = await client.waitFor(processOf(runId));
    // real-time: give an ungated harness the time to be asked something.
    await Bun.sleep(300);
    expect(holder.received()).toEqual([]);
    expect(runMessages(client, runId)).toEqual([]);
    client.send({ type: "harness.process_granted", id: runId });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "completed",
    });
    expect(holder.startups()).toEqual([
      expect.objectContaining({
        pid: reported.pid,
        args: ["app-server", "-c", override],
        launchEnvironment: { STELLA_CODEX_TOKEN_BROKER: "/tmp/broker/s" },
      }),
    ]);
    expect(
      holder.received().find(({ method }) => method === "initialize")?.params,
    ).toMatchObject({ clientInfo: { name: "Stella" } });
    // A run without a grant in its launch reports no process.
    const plain = runStart(client, holder, "stella_tools");
    await client.waitFor(is("run.finished", plain));
    expect(client.messages.filter(processOf(plain))).toEqual([]);
    expect(holder.startups().at(-1)).toMatchObject({
      args: ["app-server"],
      launchEnvironment: { OPENAI_API_KEY: "inherited-key" },
    });
  });

  test("a desktop that reconnects is told a granted run's harness process again, and a finished run's never", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = runStart(first.client, holder, "interrupt_queued", {
      launch: { ...PLAIN_LAUNCH, processGrant: true },
    });
    const reported = await first.client.waitFor(processOf(runId));
    first.client.send({ type: "harness.process_granted", id: runId });
    await first.client.waitFor(
      (message): message is SidecarMessage =>
        message.type === "run.event" &&
        message.runId === runId &&
        message.chunk.type === "TOOL_CALL_START",
    );
    first.client.close();
    await first.client.ended;
    const held = Math.max(...seqs(first.client, runId));
    const second = await desktop(holder, [{ runId, afterSeq: held }]);
    expect(await second.client.waitFor(processOf(runId))).toEqual(reported);
    // A repeated grant changes nothing.
    second.client.send({ type: "harness.process_granted", id: runId });
    second.client.send({ type: "run.cancel", runId });
    const finished = await second.client.waitFor(is("run.finished", runId));
    expect(finished.outcome).toBe("cancelled");
    const third = await desktop(holder, [{ runId, afterSeq: held }]);
    await third.client.waitFor(is("run.finished", runId));
    expect(third.client.messages.filter(processOf(runId))).toEqual([]);
  });

  test("Claude Code refuses launch settings it cannot apply", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = startRun(
      client,
      holder,
      {
        harness: "claude-code",
        executable: fakeClaude(holder.root, "stella_tools"),
        model: "sonnet",
      },
      { launch: { ...PLAIN_LAUNCH, processGrant: true } },
    );
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "failed",
    });
    expect(holder.received()).toEqual([]);
  });

  test("maps a harness failure to the runner outcome", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "auth_expired");
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "needs_login",
    });
    expect(chunksOf(client, runId).at(-1)).toMatchObject({
      type: "RUN_ERROR",
      code: AI_FAILURE_CODES.local_runner_needs_login,
    });
  });

  test("never starts the harness for an MCP endpoint off the stella origin", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "stella_tools", {
      mcp: {
        serverName: "stella",
        url: "https://evil.test/mcp",
        token: RUN_TOKEN,
        expiresAt: "2026-10-28T12:00:00.000Z",
      },
    });
    expect(await client.waitFor(is("run.finished", runId))).toEqual({
      type: "run.finished",
      runId,
      seq: 3,
      outcome: "failed",
      harnessSessionId: null,
      harnessBoundary: null,
      harnessSessionLost: null,
    });
    expect(chunksOf(client, runId).map((chunk) => chunk.type)).toEqual([
      "RUN_STARTED",
      "RUN_ERROR",
    ]);
    expect(holder.received()).toEqual([]);
  });

  test("fails a run whose transcript holds a message it cannot read, without starting the harness", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "tool_calls", {
      messages: [{ role: "user", content: [{ type: "text", content: 42 }] }],
    });
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "failed",
    });
    expect(holder.received().map(({ method }) => method)).not.toContain(
      "turn/start",
    );
  });

  test("refuses a second start of a held run", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "interrupt_queued");
    runStart(client, holder, "interrupt_queued", { runId });
    expect(await client.waitFor(is("rejected", runId))).toMatchObject({
      reason: "duplicate_run",
    });
    client.send({ type: "run.cancel", runId });
    await client.waitFor(is("run.finished", runId));
    expect(client.messages.filter(is("run.finished"))).toHaveLength(1);
  });

  test("a desktop that drops mid-run receives the rest exactly once after it reconnects", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = runStart(first.client, holder, "approval");
    const request = await first.client.waitFor(
      is("run.approval_request", runId),
    );
    // Decide, then drop before the rest of the run arrives.
    first.client.send({
      type: "run.approval",
      runId,
      requestId: request.requestId,
      decision: "deny",
    });
    first.client.close();
    await first.client.ended;
    const held = Math.max(...seqs(first.client, runId));
    expect(held).toBeGreaterThanOrEqual(request.seq);

    const second = await desktop(holder, [{ runId, afterSeq: held }]);
    expect(second.hello.runs).toEqual([
      expect.objectContaining({ runId, harness: "codex" }),
    ]);
    const finished = await second.client.waitFor(is("run.finished", runId));
    expect(finished.outcome).toBe("completed");
    expect([
      ...seqs(first.client, runId),
      ...seqs(second.client, runId),
    ]).toEqual(range(1, finished.seq));
  });

  test("keeps a finished run until it is acked, and resends only what is not", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = runStart(first.client, holder, "stella_tools");
    const finished = await first.client.waitFor(is("run.finished", runId));
    const acked = 3;
    expect(finished.seq).toBeGreaterThan(acked);
    first.client.send({ type: "ack", runId, seq: acked });
    first.client.close();
    await first.client.ended;

    // A run the desktop does not resume stays held and silent.
    const second = await desktop(holder);
    expect(second.hello.runs).toEqual([
      { runId, harness: "codex", lastSeq: finished.seq },
    ]);
    second.client.send({ type: "resume", runId, afterSeq: 0 });
    await second.client.waitFor(is("run.finished", runId));
    expect(seqs(second.client, runId)).toEqual(range(acked + 1, finished.seq));
    expect(runMessages(second.client, runId)).toEqual(
      runMessages(first.client, runId).slice(acked),
    );

    second.client.send({ type: "ack", runId, seq: finished.seq });
    second.client.close();
    await second.client.ended;
    const third = await desktop(holder, [{ runId, afterSeq: 0 }]);
    expect(third.hello.runs).toEqual([]);
    expect(await third.client.waitFor(is("rejected", runId))).toMatchObject({
      reason: "unknown_run",
      messageType: "hello",
    });
  });

  test("a run whose message cannot be written stops, writes nothing more, and finishes failed", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-sidecar-host-"));
    const configDir = path.join(root, "codex-home");
    const workspaceDir = path.join(root, "workspace");
    mkdirSync(configDir);
    mkdirSync(workspaceDir);
    const written: SidecarHostOutput[] = [];
    const { promise: finished, resolve } =
      Promise.withResolvers<
        Extract<SidecarHostOutput, { type: "run.finished" }>
      >();
    // The first tool call's chunk stands in for one over the line limit.
    const refused = (message: SidecarHostOutput) =>
      message.type === "run.event" && message.chunk.type === "TOOL_CALL_START";
    const refusedAt: number[] = [];
    const host = new SidecarHost({
      send: (message) => {
        if (refused(message)) {
          refusedAt.push(written.length);
          return false;
        }
        written.push(message);
        if (message.type === "run.finished") {
          resolve(message);
        }
        return true;
      },
      log: () => {},
      protocolLog: PROTOCOL_LOG_OFF,
      environment: {
        PATH: process.env["PATH"] ?? "",
        FAKE_HARNESS_LOG: path.join(root, "fake.log"),
      },
      processGrantTimeoutMs: WAIT_MS,
      browser: null,
    });
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
    });
    host.configure("1.4.0", API_ORIGIN);
    const runId = crypto.randomUUID();
    host.handle({
      type: "run.start",
      runId,
      threadId: "thread-1",
      harness: "codex",
      executable: fakeCodex(root, "interrupt_queued"),
      configDir,
      launch: PLAIN_LAUNCH,
      workspaceDir,
      cacheDir: path.join(root, "agent-package-cache"),
      stepOutputDir: path.join(root, "runs", "chat.step-outputs"),
      model: "gpt-test",
      reasoningEffort: null,
      instructions: "Use the stella MCP server.",
      messages: [{ role: "user", content: "Find the lease decision." }],
      attachments: [],
      skillFolders: [],
      toolPath: [],
      unreadablePaths: [path.join(root, "runs")],
      session: { type: "fresh" },
      policy: { network: "open", fs: "workspace", approvals: "ask" },
      mcp: {
        serverName: "stella",
        url: `${API_ORIGIN}/mcp`,
        token: RUN_TOKEN,
        expiresAt: "2026-10-28T12:00:00.000Z",
      },
    });
    expect(await finished).toEqual({
      type: "run.finished",
      runId,
      outcome: "failed",
      harnessSessionId: FAKE_THREAD_ID,
      harnessBoundary: null,
      harnessSessionLost: null,
    });
    // One refusal, and nothing of the run after it but its end.
    expect(refusedAt).toHaveLength(1);
    expect(written.slice(refusedAt[0])).toEqual([await finished]);
    await host.shutdown();
  });

  test("what the member allows Antigravity in a chat holds in the chat's next run", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-sidecar-host-"));
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const configDir = path.join(root, "agy-home");
    const workspaceDir = path.join(root, "workspace");
    mkdirSync(configDir);
    mkdirSync(workspaceDir);
    let finished = Promise.withResolvers<string | null>();
    let asked = 0;
    const host = new SidecarHost({
      send: (message) => {
        if (message.type === "run.approval_request") {
          asked += 1;
          host.handle({
            type: "run.approval",
            runId: message.runId,
            requestId: message.requestId,
            decision: "approve_for_session",
          });
        }
        if (message.type === "run.finished") {
          expect(message.outcome).toBe("completed");
          finished.resolve(message.harnessSessionId);
        }
        return true;
      },
      log: () => {},
      protocolLog: PROTOCOL_LOG_OFF,
      environment: {
        PATH: process.env["PATH"] ?? "",
        FAKE_HARNESS_LOG: path.join(root, "fake.log"),
      },
      processGrantTimeoutMs: WAIT_MS,
      browser: null,
    });
    host.configure("1.4.0", API_ORIGIN);
    const run = async (
      scenario: FakeAcpScenario,
      session: Extract<
        Parameters<typeof host.handle>[0],
        { type: "run.start" }
      >["session"],
    ) => {
      asked = 0;
      finished = Promise.withResolvers<string | null>();
      host.handle({
        type: "run.start",
        runId: crypto.randomUUID(),
        threadId: "thread-1",
        harness: "antigravity",
        executable: fakeAgy(root, scenario),
        configDir,
        launch: PLAIN_LAUNCH,
        workspaceDir,
        cacheDir: path.join(root, "agent-package-cache"),
        stepOutputDir: path.join(root, "runs", "chat.step-outputs"),
        model: FAKE_ACP_MODEL,
        reasoningEffort: null,
        instructions: "Use the stella MCP server.",
        messages: [{ role: "user", content: "Look it up on the web." }],
        attachments: [],
        skillFolders: [],
        toolPath: [],
        unreadablePaths: [path.join(root, "runs")],
        session,
        policy: {
          network: "open",
          fs: "workspace",
          approvals: "ask",
          agentPermissions: { granted: [], offered: ["web_search"] },
        },
        mcp: {
          serverName: "stella",
          url: `${API_ORIGIN}/mcp`,
          token: RUN_TOKEN,
          expiresAt: "2026-10-28T12:00:00.000Z",
        },
      });
      return { sessionId: await finished.promise, asked };
    };
    const first = await run("web_searches", { type: "fresh" });
    expect(first).toEqual({ sessionId: FAKE_ACP_SESSION, asked: 1 });
    const resumed = await run("web_searches_resumed", {
      type: "resume",
      sessionId: FAKE_ACP_SESSION,
    });
    expect(resumed).toEqual({ sessionId: FAKE_ACP_SESSION, asked: 0 });
    await host.shutdown();
  });

  test("a kept sub-agent is stopped, and its process ended, at the idle limit", async () => {
    const at = place();
    const configDir = path.join(at.root, "claude-home");
    const workspaceDir = path.join(at.root, "workspace");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const counts: number[] = [];
    const ended = Promise.withResolvers<undefined>();
    const host = new SidecarHost({
      send: (message) => {
        if (message.type === "background.tasks") {
          counts.push(message.count);
          if (message.count === 0) {
            ended.resolve(undefined);
          }
        }
        return true;
      },
      log: () => {},
      protocolLog: PROTOCOL_LOG_OFF,
      environment: {
        PATH: process.env["PATH"] ?? "",
        FAKE_HARNESS_LOG: at.fakeLog,
      },
      processGrantTimeoutMs: WAIT_MS,
      liveSessionIdleMs: 1,
      browser: null,
    });
    host.configure("1.4.0", API_ORIGIN);
    host.handle({
      type: "run.start",
      runId: crypto.randomUUID(),
      threadId: "thread-1",
      harness: "claude-code",
      executable: fakeClaude(at.root, "background_agent"),
      configDir,
      launch: PLAIN_LAUNCH,
      workspaceDir,
      cacheDir: path.join(at.root, "agent-package-cache"),
      stepOutputDir: path.join(at.root, "runs", "chat.step-outputs"),
      model: "sonnet",
      reasoningEffort: null,
      instructions: "Use the stella MCP server.",
      messages: [{ role: "user", content: "Check the annexes." }],
      attachments: [],
      skillFolders: [],
      toolPath: [],
      unreadablePaths: [path.join(at.root, "runs")],
      session: { type: "fresh" },
      policy: { network: "open", fs: "workspace", approvals: "ask" },
      mcp: {
        serverName: "stella",
        url: `${API_ORIGIN}/mcp`,
        token: RUN_TOKEN,
        expiresAt: "2026-10-28T12:00:00.000Z",
      },
    });
    await settledWithin(ended.promise, {
      description: "the idle limit to end the kept process",
      timeoutMs: WAIT_MS,
    });
    expect(counts).toEqual([1, 0]);
    // Asked by itself: the CLI spares a sub-agent when it is interrupted.
    expect(fakeEntries(at.fakeLog)).toContainEqual({
      stoppedTask: "task-agent",
    });
    await host.shutdown();
  });

  describe("files a turn writes to its outputs folder", () => {
    /**
     * A real host and fake harness against a real listener standing in for the
     * API. The turn pauses on an approval: what is planted during the pause
     * was written by the turn, as far as the folder can tell.
     */
    const runWritingOutputs = async (
      answer: (request: Request) => Promise<Response>,
    ) => {
      const root = mkdtempSync(path.join(tmpdir(), "stella-sidecar-outputs-"));
      const configDir = path.join(root, "codex-home");
      const workspaceDir = path.join(root, "workspace");
      const outputs = path.join(workspaceDir, "outputs");
      mkdirSync(configDir);
      mkdirSync(outputs, { recursive: true });
      writeFileSync(path.join(outputs, "earlier.txt"), "an earlier turn");
      const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
      const apiOrigin = `http://127.0.0.1:${String(api.port)}`;
      const written: SidecarHostOutput[] = [];
      const { promise: finished, resolve } =
        Promise.withResolvers<
          Extract<SidecarHostOutput, { type: "run.finished" }>
        >();
      const { promise: paused, resolve: pause } =
        Promise.withResolvers<string>();
      const host = new SidecarHost({
        send: (message) => {
          written.push(message);
          if (message.type === "run.approval_request") {
            pause(message.requestId);
          }
          if (message.type === "run.finished") {
            resolve(message);
          }
          return true;
        },
        log: () => {},
        protocolLog: PROTOCOL_LOG_OFF,
        environment: {
          PATH: process.env["PATH"] ?? "",
          FAKE_HARNESS_LOG: path.join(root, "fake.log"),
        },
        processGrantTimeoutMs: WAIT_MS,
        browser: null,
      });
      cleanups.push(async () => {
        await host.shutdown();
        await api.stop(true);
        rmSync(root, { recursive: true, force: true });
      });
      host.configure("1.4.0", apiOrigin);
      const runId = crypto.randomUUID();
      host.handle({
        type: "run.start",
        runId,
        threadId: "thread-1",
        harness: "codex",
        executable: fakeCodex(root, "approval"),
        configDir,
        launch: PLAIN_LAUNCH,
        workspaceDir,
        cacheDir: path.join(root, "agent-package-cache"),
        stepOutputDir: path.join(root, "runs", "chat.step-outputs"),
        model: "gpt-test",
        reasoningEffort: null,
        instructions: "Use the stella MCP server.",
        messages: [{ role: "user", content: "Write the report." }],
        attachments: [],
        skillFolders: [],
        toolPath: [],
        unreadablePaths: [path.join(root, "runs")],
        session: { type: "fresh" },
        policy: { network: "open", fs: "workspace", approvals: "ask" },
        mcp: {
          serverName: "stella",
          url: `${apiOrigin}/mcp`,
          token: RUN_TOKEN,
          expiresAt: "2026-10-28T12:00:00.000Z",
        },
      });
      const requestId = await paused;
      writeFileSync(path.join(outputs, "report.txt"), "written this turn");
      host.handle({
        type: "run.approval",
        runId,
        requestId,
        decision: "deny",
      });
      return { finished: await finished, runId, written };
    };

    const chunksOfRun = (written: readonly SidecarHostOutput[]) =>
      written.flatMap((message) =>
        message.type === "run.event" ? [message.chunk] : [],
      );

    test("upload what the turn wrote, with the run's token, before the turn's finish", async () => {
      const received: { body: string; authorization: string | null }[] = [];
      const fileId = crypto.randomUUID();
      const { finished, written } = await runWritingOutputs(async (request) => {
        received.push({
          body: await request.text(),
          authorization: request.headers.get("authorization"),
        });
        return Response.json({ fileId });
      });
      // The file that was there when the run started stays out of it.
      expect(received).toEqual([
        {
          body: expect.stringContaining('filename="report.txt"'),
          authorization: `Bearer ${RUN_TOKEN}`,
        },
      ]);
      expect(finished.outcome).toBe("completed");
      const chunks = chunksOfRun(written);
      const reportAt = chunks.findIndex(
        (chunk) => chunk["name"] === "stella.run-output",
      );
      expect(chunks[reportAt]?.["value"]).toEqual({
        status: "uploaded",
        fileId,
        fileName: "report.txt",
      });
      const lastFinish = chunks.findLastIndex(
        (chunk) => chunk.type === "RUN_FINISHED",
      );
      expect(reportAt).toBeGreaterThanOrEqual(0);
      expect(reportAt).toBeLessThan(lastFinish);
    });

    test("an API that refuses the file leaves the run completed and says so", async () => {
      const { finished, written } = await runWritingOutputs(
        async () => await Promise.resolve(new Response(null, { status: 500 })),
      );
      expect(finished.outcome).toBe("completed");
      const reports = chunksOfRun(written).filter(
        (chunk) => chunk["name"] === "stella.run-output",
      );
      expect(reports.map((chunk) => chunk["value"])).toEqual([
        { status: "failed", fileName: "report.txt" },
      ]);
    });
  });

  describe("what a turn's steps produce", () => {
    /**
     * A real host and fake harness against a real listener standing in for
     * the API: what happened in order, the API's requests among the
     * messages the host sent.
     */
    const runWithSteps = async (
      answer: () => Response,
      reach: "reachable" | "away" = "reachable",
      announcement: "taken" | "refused" = "taken",
    ) => {
      const root = mkdtempSync(path.join(tmpdir(), "stella-sidecar-steps-"));
      const configDir = path.join(root, "codex-home");
      const workspaceDir = path.join(root, "workspace");
      mkdirSync(configDir);
      mkdirSync(workspaceDir, { recursive: true });
      const order: string[] = [];
      const puts: { path: string; kind: string | null; body: string }[] = [];
      /** What the run announced it still has to send, if it did. */
      const awaited: unknown[] = [];
      const api = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          const url = new URL(request.url);
          puts.push({
            path: url.pathname,
            kind: url.searchParams.get("kind"),
            body: await request.text(),
          });
          order.push(`put ${url.pathname.split("/").at(-2) ?? ""}`);
          return answer();
        },
      });
      // The API cannot be reached: every connection to it is dropped. The port
      // stays held, so no other process can answer there meanwhile.
      const unreachable =
        reach === "away"
          ? Bun.listen({
              hostname: "127.0.0.1",
              port: 0,
              socket: {
                open: (socket) => {
                  socket.terminate();
                },
                data: () => {},
              },
            })
          : null;
      const apiOrigin = `http://127.0.0.1:${String((unreachable ?? api).port)}`;
      const { promise: finished, resolve } =
        Promise.withResolvers<
          Extract<SidecarHostOutput, { type: "run.finished" }>
        >();
      const host = new SidecarHost({
        send: (message) => {
          if (
            message.type === "run.event" &&
            message.chunk["name"] === CHAT_LOCAL_RUN_STEPS_AWAITED_EVENT
          ) {
            awaited.push(message.chunk["value"]);
            order.push("awaited");
            return announcement === "taken";
          }
          order.push(
            message.type === "run.event" &&
              message.chunk.type === "TOOL_CALL_RESULT"
              ? `result ${String(message.chunk["toolCallId"])}`
              : message.type,
          );
          if (message.type === "run.finished") {
            resolve(message);
          }
          return true;
        },
        log: () => {},
        protocolLog: PROTOCOL_LOG_OFF,
        environment: {
          PATH: process.env["PATH"] ?? "",
          FAKE_HARNESS_LOG: path.join(root, "fake.log"),
        },
        processGrantTimeoutMs: WAIT_MS,
        browser: null,
      });
      cleanups.push(async () => {
        await host.shutdown();
        await api.stop(true);
        unreachable?.stop(true);
        rmSync(root, { recursive: true, force: true });
      });
      host.configure("1.4.0", apiOrigin);
      const runId = crypto.randomUUID();
      const stepOutputDir = path.join(root, "runs", "chat.step-outputs");
      host.handle({
        type: "run.start",
        runId,
        threadId: "thread-1",
        harness: "codex",
        executable: fakeCodex(root, "native_tools"),
        configDir,
        launch: PLAIN_LAUNCH,
        workspaceDir,
        cacheDir: path.join(root, "agent-package-cache"),
        stepOutputDir,
        model: "gpt-test",
        reasoningEffort: null,
        instructions: "Use the stella MCP server.",
        messages: [{ role: "user", content: "Run the steps." }],
        attachments: [],
        skillFolders: [],
        toolPath: [],
        unreadablePaths: [path.join(root, "runs")],
        session: { type: "fresh" },
        policy: { network: "open", fs: "workspace", approvals: "ask" },
        mcp: {
          serverName: "stella",
          url: `${apiOrigin}/mcp`,
          token: RUN_TOKEN,
          expiresAt: "2026-10-28T12:00:00.000Z",
        },
      });
      return {
        finished: await finished,
        order,
        puts,
        awaited,
        runId,
        stepOutputDir,
      };
    };

    test("is sent to the API, each step before its result and all before the run's finish", async () => {
      const { finished, order, puts, awaited, runId, stepOutputDir } =
        await runWithSteps(() => Response.json({ state: "stored" }));
      expect(finished.outcome).toBe("completed");
      // Each kept step was put once, under the run's own step path.
      expect(puts.length).toBeGreaterThan(0);
      expect(
        puts.every(({ path: put }) =>
          put.startsWith(`/v1/chat/local-runs/${runId}/steps/`),
        ),
      ).toBe(true);
      expect(new Set(puts.map(({ path: put }) => put)).size).toBe(puts.length);
      expect(puts.some(({ body }) => body.includes("permission denied"))).toBe(
        true,
      );
      // A step's content is stored before its result goes to the API, and
      // nothing is sent once the run has finished.
      const putAt = (toolCallId: string) =>
        order.indexOf(
          `put ${path.basename(stepOutputPath({ stepOutputDir, runId, toolCallId }))}`,
        );
      for (const toolCallId of ["call-heredoc", "call-long", "call-edit"]) {
        expect(putAt(toolCallId)).toBeGreaterThanOrEqual(0);
        expect(putAt(toolCallId)).toBeLessThan(
          order.indexOf(`result ${toolCallId}`),
        );
      }
      expect(
        order.findLastIndex((entry) => entry.startsWith("put ")),
      ).toBeLessThan(order.indexOf("run.finished"));
      // Nothing is left waiting or announced, and the kept files are still
      // there.
      expect(awaited).toEqual([]);
      expect(readdirSync(stepOutputDir)).toEqual([runId]);
    });

    test("that the API could not be reached for is announced before the run's finish, keys only, and stays on disk", async () => {
      const { finished, order, awaited, runId, stepOutputDir } =
        await runWithSteps(() => new Response(null), "away");
      expect(finished.outcome).toBe("completed");
      // The folder is handed over under the name the desktop app sends from.
      expect(readdirSync(stepOutputDir).toSorted()).toEqual([
        runId,
        `${runId}.awaited`,
      ]);
      const left = readdirSync(
        path.join(stepOutputDir, `${runId}.awaited`),
      ).toSorted();
      expect(left).toEqual(
        expect.arrayContaining(
          ["call-heredoc", "call-long", "call-edit"].map((toolCallId) =>
            path.basename(stepOutputPath({ stepOutputDir, runId, toolCallId })),
          ),
        ),
      );
      // One announcement, of exactly the steps left on disk and nothing of
      // their content, before the run's finish.
      expect(awaited).toHaveLength(1);
      const announced = v.parse(chatLocalRunStepsAwaitedSchema, awaited.at(0));
      expect(announced.stepKeys.toSorted()).toEqual(left);
      expect(announced.more).toBe(0);
      expect(order.filter((entry) => entry === "awaited")).toHaveLength(1);
      expect(order.indexOf("awaited")).toBeLessThan(
        order.indexOf("run.finished"),
      );
      // Every announced step still has its kept file to send.
      expect(readdirSync(path.join(stepOutputDir, runId))).toEqual(
        expect.arrayContaining(left),
      );
    });

    test("whose announcement the holder did not take are not left to be sent after the run", async () => {
      const { finished, awaited, runId, stepOutputDir } = await runWithSteps(
        () => new Response(null),
        "away",
        "refused",
      );
      // A message that could not be written fails the run.
      expect(finished.outcome).toBe("failed");
      expect(awaited).toHaveLength(1);
      // Nothing awaits the steps, so no folder is handed over.
      expect(readdirSync(stepOutputDir)).toEqual([runId]);
    });

    test("an API that cannot take a step at first is asked again before the run's finish", async () => {
      let asked = 0;
      const { finished, order, runId, stepOutputDir } = await runWithSteps(
        () => {
          asked += 1;
          return asked === 1
            ? new Response(null, { status: 503 })
            : Response.json({ state: "stored" });
        },
      );
      expect(finished.outcome).toBe("completed");
      expect(order.at(-1)).toBe("run.finished");
      // The step refused at first was put again, and nothing is left waiting.
      const puts = order.filter((entry) => entry.startsWith("put "));
      expect(puts.length).toBeGreaterThan(new Set(puts).size);
      expect(readdirSync(stepOutputDir)).toEqual([runId]);
    });
  });

  test("closing the connection keeps runs going; shutdown cancels them and exits", async () => {
    const holder = await spawnHolder();
    const first = await desktop(holder);
    const runId = runStart(first.client, holder, "interrupt_queued");
    await first.client.waitFor(is("run.event", runId));
    first.client.close();
    await first.client.ended;
    // real-time: a run wrongly cancelled on disconnect needs a moment to end.
    await Bun.sleep(200);

    const second = await desktop(holder, [{ runId, afterSeq: 0 }]);
    expect(second.hello.runs).toEqual([
      expect.objectContaining({ runId, harness: "codex" }),
    ]);
    expect(second.client.messages.some(is("run.finished", runId))).toBe(false);
    second.client.send({ type: "shutdown" });
    expect(await holder.exited).toBe(0);
    expect(
      second.client.messages.find(is("run.finished", runId)),
    ).toMatchObject({ outcome: "cancelled" });
    expect(existsSync(holder.endpoint)).toBe(false);
    expect(existsSync(path.join(holder.dir, HOLDER_SECRET_FILE))).toBe(false);
    expect(existsSync(path.join(holder.dir, HOLDER_ENDPOINT_FILE))).toBe(false);
  });

  test("records the endpoint it listens on next to its secret", async () => {
    const holder = await spawnHolder();
    const file = path.join(holder.dir, HOLDER_ENDPOINT_FILE);
    expect(readFileSync(file, "utf-8")).toBe(holder.endpoint);
    expect(statSync(file).mode % 0o1000).toBe(0o600);
    expect(
      statSync(path.join(holder.dir, HOLDER_SECRET_FILE)).mode % 0o1000,
    ).toBe(0o600);
  });

  test("a draining holder refuses new runs and exits once its runs are acked", async () => {
    const holder = await spawnHolder();
    const { client } = await desktop(holder);
    const runId = runStart(client, holder, "interrupt_queued");
    await client.waitFor(is("run.event", runId));
    client.send({ type: "drain" });
    const refused = runStart(client, holder, "stella_tools");
    expect(await client.waitFor(is("rejected", refused))).toMatchObject({
      reason: "draining",
      messageType: "run.start",
    });
    client.send({ type: "run.cancel", runId });
    const finished = await client.waitFor(is("run.finished", runId));
    // real-time: a holder that wrongly exits before the ack needs a moment.
    await Bun.sleep(200);
    const reconnected = await desktop(holder);
    expect(reconnected.hello).toMatchObject({
      mode: "draining",
      runs: [{ runId, lastSeq: finished.seq }],
    });
    reconnected.client.send({ type: "ack", runId, seq: finished.seq });
    expect(await holder.exited).toBe(0);
  });
});

describe("the member's website approvals while a run goes on", () => {
  const LIBRARY = "https://fixture-library.test";
  const ARCHIVE = "https://fixture-archive.test";
  const COURT = "https://fixture-court.test";

  type BrowserRun = Parameters<LocalBrowserMcp["register"]>[0];
  type ApprovalRequestOutput = Extract<
    SidecarHostOutput,
    { type: "run.approval_request" }
  >;

  /**
   * A real host and fake harness whose turn waits on its own approval, with
   * the browser tools' endpoint standing in: the run they serve is kept, so
   * its steps ask through the host's approvals as the tools' steps do.
   */
  const runWithBrowser = async (memberGrants: string[]) => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-sidecar-grants-"));
    const configDir = path.join(root, "codex-home");
    const workspaceDir = path.join(root, "workspace");
    mkdirSync(configDir);
    mkdirSync(workspaceDir);
    const served: BrowserRun[] = [];
    const browser: LocalBrowserMcp = {
      origin: "http://127.0.0.1:9",
      readOnlyHost: false,
      register: (run) => {
        served.push(run);
        return {
          serverName: "stella_browser",
          url: "http://127.0.0.1:9/mcp/run",
          token: "browser-endpoint-secret",
        };
      },
      unregister: () => undefined,
      park: () => null,
      adopt: () => null,
      drop: () => undefined,
      stop: async () => {
        await Promise.resolve();
      },
    };
    const written: SidecarHostOutput[] = [];
    const waiters: {
      take: (message: SidecarHostOutput) => boolean;
    }[] = [];
    const host = new SidecarHost({
      send: (message) => {
        written.push(message);
        for (const waiter of waiters.splice(0)) {
          if (!waiter.take(message)) {
            waiters.push(waiter);
          }
        }
        return true;
      },
      log: () => {},
      protocolLog: PROTOCOL_LOG_OFF,
      environment: {
        PATH: process.env["PATH"] ?? "",
        FAKE_HARNESS_LOG: path.join(root, "fake.log"),
      },
      processGrantTimeoutMs: WAIT_MS,
      browser,
    });
    cleanups.push(async () => {
      await host.shutdown();
      rmSync(root, { recursive: true, force: true });
    });
    /** The next message `matches` takes, one already written included. */
    const next = async <T extends SidecarHostOutput>(
      matches: (message: SidecarHostOutput) => message is T,
    ): Promise<T> => {
      const seen = written.find(matches);
      if (seen !== undefined) {
        return seen;
      }
      const { promise, resolve } = Promise.withResolvers<T>();
      waiters.push({
        take: (message) => {
          if (!matches(message)) {
            return false;
          }
          resolve(message);
          return true;
        },
      });
      return await promise;
    };
    host.configure("1.4.0", API_ORIGIN);
    const runId = crypto.randomUUID();
    host.handle({
      type: "run.start",
      runId,
      threadId: "thread-1",
      harness: "codex",
      executable: fakeCodex(root, "approval"),
      configDir,
      launch: PLAIN_LAUNCH,
      workspaceDir,
      cacheDir: path.join(root, "agent-package-cache"),
      stepOutputDir: path.join(root, "runs", "chat.step-outputs"),
      model: "gpt-test",
      reasoningEffort: null,
      instructions: "Use the stella MCP server.",
      messages: [{ role: "user", content: "Find the notice period." }],
      attachments: [],
      skillFolders: [],
      toolPath: [],
      unreadablePaths: [path.join(root, "runs")],
      session: { type: "fresh" },
      policy: {
        network: "open",
        fs: "workspace",
        approvals: "ask",
        browserSiteGrants: memberGrants,
      },
      mcp: {
        serverName: "stella",
        url: `${API_ORIGIN}/mcp`,
        token: RUN_TOKEN,
        expiresAt: "2026-10-28T12:00:00.000Z",
      },
    });
    const approvalRequest = (summary: string) => async () =>
      await next(
        (message): message is ApprovalRequestOutput =>
          message.type === "run.approval_request" &&
          message.summary.startsWith(summary),
      );
    // The harness's own question: its turn is open and waits.
    const harnessRequest = await approvalRequest("")();
    const run = served.at(0) ?? panic("the run was handed no browser tools");

    /**
     * A click on `site` the gate asks about because the run does not allow
     * the website, held to the run's approvals as the gate holds it; resolves
     * to the ticket and the request id chat is asked under.
     */
    const ask = async (
      site: string,
      name: string,
    ): Promise<{ ticket: Promise<ApprovalTicket>; requestId: string }> => {
      const request: BrowserApprovalRequest = {
        action: "click",
        name,
        reason: "site_not_allowed",
        role: "button",
        signal: new AbortController().signal,
        site,
        url: `${site}/search`,
        allowSite: () => {
          run.siteGrants.add(site);
        },
        allowedNow: () => run.siteGrants.has(site),
      };
      const ticket = run.approve(request);
      const asked = await approvalRequest(`Click the button "${name}"`)();
      return { ticket, requestId: asked.requestId };
    };

    /** How chat reads the close of each request, by request id. */
    const closes = () =>
      new Map(
        written.flatMap((message) => {
          if (
            message.type !== "run.event" ||
            message.chunk["name"] !== DESKTOP_RUNNER_REQUEST_EVENT
          ) {
            return [];
          }
          const value = v.parse(
            desktopRunnerRequestEventSchema,
            message.chunk["value"],
          );
          return [[value.requestId, value] as const];
        }),
      );

    const finish = async () => {
      host.handle({
        type: "run.approval",
        runId,
        requestId: harnessRequest.requestId,
        decision: "deny",
      });
      return await next(
        (
          message,
        ): message is Extract<SidecarHostOutput, { type: "run.finished" }> =>
          message.type === "run.finished",
      );
    };

    // Revisions are time-ordered, as the API mints them: each one newer.
    let revisions = 0;
    const revisionAt = (count: number) =>
      `0192f3a0-6b1c-7d2e-8f30-${String(count).padStart(12, "0")}`;
    const send = (revision: string, origins: string[]) => {
      host.handle({ type: "run.site_grants", runId, revision, origins });
    };
    const update = (origins: string[]) => {
      revisions += 1;
      const revision = revisionAt(revisions);
      send(revision, origins);
      return revision;
    };

    return { ask, closes, finish, host, run, runId, send, update };
  };

  test("a new approval reaches the browser tools' own set and lets the steps it answers go on", async () => {
    const { ask, closes, finish, run, update } = await runWithBrowser([
      ARCHIVE,
    ]);
    const tools = run.siteGrants;
    const search = await ask(LIBRARY, "Search");
    const nextPage = await ask(LIBRARY, "Next page");
    const elsewhere = await ask(COURT, "Open file");

    update([LIBRARY]);

    // The member's set as it stands now, in the very set the tools read.
    expect(run.siteGrants).toBe(tools);
    expect([...tools]).toEqual([LIBRARY]);
    expect((await search.ticket).decision).toBe(APPROVAL_DECISION.approve);
    expect((await nextPage.ticket).decision).toBe(APPROVAL_DECISION.approve);
    await finish();
    const closed = closes();
    // Both read as approved; the one on another website was not answered.
    expect(closed.get(search.requestId)).toEqual({
      requestId: search.requestId,
      status: "resolved",
      decision: "approve",
    });
    expect(closed.get(nextPage.requestId)).toEqual({
      requestId: nextPage.requestId,
      status: "resolved",
      decision: "approve",
    });
    expect(closed.get(elsewhere.requestId)).not.toMatchObject({
      status: "resolved",
    });
    expect((await elsewhere.ticket).decision).toBe(APPROVAL_DECISION.deny);
  });

  test("always allowing a website in the run settles its other waiting steps, as approved", async () => {
    const { ask, closes, finish, host, run, runId } = await runWithBrowser([]);
    const search = await ask(LIBRARY, "Search");
    const nextPage = await ask(LIBRARY, "Next page");
    const elsewhere = await ask(COURT, "Open file");

    host.handle({
      type: "run.approval",
      runId,
      requestId: search.requestId,
      decision: "approve_for_session",
    });

    expect([...run.siteGrants]).toEqual([LIBRARY]);
    expect((await search.ticket).decision).toBe(APPROVAL_DECISION.approveSite);
    expect((await nextPage.ticket).decision).toBe(APPROVAL_DECISION.approve);
    await finish();
    const closed = closes();
    expect(closed.get(search.requestId)).toMatchObject({
      status: "resolved",
      decision: "approve_for_session",
    });
    expect(closed.get(nextPage.requestId)).toMatchObject({
      status: "resolved",
      decision: "approve",
    });
    expect((await elsewhere.ticket).decision).toBe(APPROVAL_DECISION.deny);
  });

  test("a set sent again, or older than the newest the run took, changes nothing", async () => {
    const { finish, run, send, update } = await runWithBrowser([]);
    const allowed = update([LIBRARY]);
    const revoked = update([]);
    expect([...run.siteGrants]).toEqual([]);
    // Replayed in order after a reconnect, or delivered late: the revoked
    // website stays revoked.
    send(allowed, [LIBRARY]);
    send(revoked, []);
    send(allowed.toUpperCase(), [LIBRARY]);
    expect([...run.siteGrants]).toEqual([]);
    update([ARCHIVE]);
    expect([...run.siteGrants]).toEqual([ARCHIVE]);
    expect((await finish()).outcome).toBe("completed");
  });

  test("a revoke removes the member's approval, even one also given in the run, and keeps what only the run allowed", async () => {
    const { ask, finish, host, run, runId, update } = await runWithBrowser([
      LIBRARY,
    ]);
    // The member always allows a website in the run only.
    const court = await ask(COURT, "Open file");
    host.handle({
      type: "run.approval",
      runId,
      requestId: court.requestId,
      decision: "approve_for_session",
    });
    await court.ticket;
    expect(new Set(run.siteGrants)).toEqual(new Set([LIBRARY, COURT]));

    // An approval chat stored for it arrives, then the member removes both.
    update([LIBRARY, ARCHIVE]);
    expect(new Set(run.siteGrants)).toEqual(new Set([LIBRARY, ARCHIVE, COURT]));
    update([]);
    expect([...run.siteGrants]).toEqual([COURT]);
    update([COURT]);
    update([]);
    expect([...run.siteGrants]).toEqual([]);
    // A revoke answers nothing: a step on the website asks again.
    const again = await ask(LIBRARY, "Search");
    update([]);
    expect((await finish()).outcome).toBe("completed");
    expect((await again.ticket).decision).toBe(APPROVAL_DECISION.deny);
  });
});

describe("holder limits and timers", () => {
  const startInProcess = async (
    overrides: Partial<{
      idleExitMs: number;
      unackedRetentionMs: number;
      processGrantTimeoutMs: number;
      limits: { maxMessages: number; maxBytes: number };
    }>,
  ) => {
    const at = place();
    const started = await startHolderServer({
      dir: at.dir,
      endpoint: at.endpoint,
      sidecarVersion: "1.4.0",
      environment: {
        PATH: process.env["PATH"] ?? "",
        FAKE_HARNESS_LOG: at.fakeLog,
      },
      idleExitMs: 60_000,
      helloTimeoutMs: 5000,
      unackedRetentionMs: 60_000,
      processGrantTimeoutMs: 60_000,
      browser: null,
      limits: { maxMessages: 1000, maxBytes: 1024 * 1024 },
      protocolLog: { type: "set", setting: "off" },
      ...overrides,
    });
    const server = Result.isOk(started)
      ? started.value
      : panic(`the holder did not start: ${started.error.message}`);
    cleanups.unshift(() => {
      server.holder.stop();
    });
    return { at, server };
  };

  test("answers a desktop that connects the moment the secret appears, while its browser tools still start", async () => {
    const at = place();
    // A Chrome profile: the extension's host is registered as the holder starts.
    const home = path.join(at.root, "home");
    mkdirSync(path.join(home, ".config", "google-chrome"), { recursive: true });
    const secretFile = path.join(at.dir, HOLDER_SECRET_FILE);
    // Looked for on every turn of the event loop while the holder starts.
    const appeared = new Promise<null>((resolve) => {
      const look = () => {
        if (existsSync(secretFile)) {
          resolve(null);
          return;
        }
        setImmediate(look);
      };
      setImmediate(look);
    });
    const starting = startHolderServer({
      dir: at.dir,
      endpoint: at.endpoint,
      sidecarVersion: "1.4.0",
      environment: { PATH: process.env["PATH"] ?? "" },
      idleExitMs: 60_000,
      helloTimeoutMs: 5000,
      unackedRetentionMs: 60_000,
      processGrantTimeoutMs: 60_000,
      browser: {
        command: ["/usr/bin/true"],
        extraExtensionIds: [],
        home,
        platform: "linux",
        stellaBrowser: null,
      },
      limits: { maxMessages: 1000, maxBytes: 1024 * 1024 },
      protocolLog: { type: "set", setting: "off" },
    });
    cleanups.unshift(async () => {
      const started = await starting;
      if (Result.isOk(started)) {
        started.value.holder.stop();
        await started.value.exited;
      }
    });
    await appeared;
    const client = await connect(at.endpoint);
    client.send(helloMessage(at));
    expect(await client.waitFor(is("hello"))).toMatchObject({
      type: "hello",
    });
  });

  for (const limits of [
    { name: "messages", maxMessages: 3, maxBytes: 1024 * 1024 },
    { name: "bytes", maxMessages: 1000, maxBytes: 600 },
  ]) {
    test(`a run that outgrows the buffer by ${limits.name} ends failed with a buffer_full chunk`, async () => {
      const { at } = await startInProcess({ limits });
      const { client } = await desktop(at);
      const runId = runStart(client, at, "stella_tools");
      const finished = await client.waitFor(is("run.finished", runId));
      expect(finished.outcome).toBe("failed");
      const messages = runMessages(client, runId);
      expect(seqs(client, runId)).toEqual(range(1, finished.seq));
      expect(messages.at(-2)).toMatchObject({
        type: "run.event",
        chunk: { type: "RUN_ERROR", code: "sidecar.buffer_full", runId },
      });
      const kept = messages.slice(0, -2);
      expect(kept.length).toBeLessThanOrEqual(limits.maxMessages);
      expect(
        kept.reduce(
          (bytes, message) =>
            bytes + Buffer.byteLength(`${JSON.stringify(message)}\n`),
          0,
        ),
      ).toBeLessThanOrEqual(limits.maxBytes);
    });
  }

  test("exits after the idle time with no run held and no desktop", async () => {
    const { at, server } = await startInProcess({ idleExitMs: 300 });
    const { client } = await desktop(at);
    // real-time: a connected desktop must keep the holder past its idle timer.
    await Bun.sleep(600);
    expect(existsSync(at.endpoint)).toBe(true);
    client.close();
    await server.exited;
    expect(existsSync(at.endpoint)).toBe(false);
  });

  test("forgets a finished run no desktop collected within the retention", async () => {
    const { at } = await startInProcess({ unackedRetentionMs: 200 });
    const first = await desktop(at);
    const runId = runStart(first.client, at, "stella_tools");
    await first.client.waitFor(is("run.finished", runId));
    first.client.close();
    await first.client.ended;
    // real-time: the retention is a timer the holder arms on the last message.
    await Bun.sleep(400);
    const second = await desktop(at);
    expect(second.hello.runs).toEqual([]);
  });

  test("a harness process the desktop never authorizes is ended unused, and its run or probe fails", async () => {
    const { at } = await startInProcess({ processGrantTimeoutMs: 200 });
    const { client } = await desktop(at);
    const launch = { ...PLAIN_LAUNCH, processGrant: true };
    const runId = runStart(client, at, "stella_tools", { launch });
    const configDir = path.join(at.root, "codex-home");
    const requestId = crypto.randomUUID();
    client.send({
      type: "harness.probe",
      requestId,
      harness: "codex",
      executable: fakeCodex(at.root, "probe"),
      configDir,
      launch,
    });
    await client.waitFor(processOf(runId));
    await client.waitFor(processOf(requestId));
    expect(await client.waitFor(is("run.finished", runId))).toMatchObject({
      outcome: "failed",
    });
    const probed = await client.waitFor(
      (
        message,
      ): message is Extract<SidecarMessage, { type: "harness.probed" }> =>
        message.type === "harness.probed" && message.requestId === requestId,
    );
    expect(probed.outcome).toMatchObject({
      type: "failed",
      reason: "harness_unavailable",
    });
    // Neither process was asked anything.
    expect(at.received()).toEqual([]);
  });
});
