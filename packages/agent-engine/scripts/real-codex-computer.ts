import { panic, Result } from "better-result";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { deferred, withFakeServer } from "@stll/test-kit";

import type { HarnessTurn, HarnessTurnInput } from "../src/harness/adapter";
import { createCodexHarnessAdapter } from "../src/harness/codex/adapter";
import { FAKE_STELLA_SERVER, type FakeStellaCall } from "./fake-stella-turn";
import {
  type LocalProvider,
  type ProviderReply,
  withLocalProvider,
} from "./local-provider";
import {
  LOCAL_MODEL,
  LOOPBACK_ONLY,
  writeLocalCodexConfig,
} from "./real-codex";

/**
 * Computers for whole turns of a real Codex through the adapter: new empty
 * homes, a folder with a lease, a stella server and a scripted model, all on
 * 127.0.0.1 (`local-provider.ts`). Nothing signs in.
 */

/** Below a test's own budget, so a hang is reported by what was awaited. */
export const HANG_GUARD_MS = 30_000;

const MCP_TOKEN = "run-token-123";
/** The namespace Codex offers the stella server's tools in. */
export const STELLA_NAMESPACE = `mcp__${FAKE_STELLA_SERVER}`;

export const LEASE = "Rent: 900 EUR\nTerm: 2 years\n";
export const RAISED_LEASE = "Rent: 950 EUR\nTerm: 2 years\n";
export const OTHER_CHAT = "Settlement: 12000 EUR\n";

export const listMatters = {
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

export type CodexComputer = {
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
  /** A completion: one read-only turn without the network. */
  startCompletion: () => Promise<HarnessTurn>;
  /** How often Codex sent the notice `method`, from the protocol log. */
  noticesOf: (method: string) => number;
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

type ComputerOptions = {
  /** A turn the model had no capacity for tries again once this settles. */
  nextTry?: Promise<void>;
  features?: readonly string[];
  /** Top-level lines of the `config.toml` in the home Codex runs with. */
  settings?: readonly string[];
};

/** Computers with the Codex `codex` names, until `cleanUp`. */
export const codexComputers = (codex: () => string) => {
  const running: HarnessTurn[] = [];
  const roots: string[] = [];
  const backgroundErrors: unknown[] = [];

  /** A computer with new homes and `script` as its model. */
  const onComputer = async (
    script: Script,
    body: (computer: CodexComputer) => Promise<void>,
    {
      nextTry = Promise.resolve(),
      features = [],
      settings = [],
    }: ComputerOptions = {},
  ) => {
    const executable = codex();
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
    const lines: string[] = [];

    await withFakeServer(stellaServer(stellaCalls), async (stella) => {
      await withLocalProvider(
        typeof script === "function" ? script({ otherChatDir }) : script,
        async (provider) => {
          writeLocalCodexConfig(
            codexHome,
            provider.baseUrl,
            features,
            settings,
          );
          const adapter = createCodexHarnessAdapter({
            launch: { executable, args: ["app-server"] },
            protocolLog: {
              type: "redacted",
              log: (line) => {
                lines.push(line);
                steer.log(line);
              },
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
            noticesOf: (method) =>
              lines.filter((line) => line.includes(` in method=${method} `))
                .length,
            startCompletion: async () => {
              const start =
                adapter.startCompletion ??
                panic("the Codex adapter runs completions");
              const started = await start({
                runId: "run-completion",
                workspaceDir,
                model: LOCAL_MODEL,
                reasoningEffort: "low",
                instructions: "Answer briefly.",
                transcript: [{ role: "user", content: "Suggest a title." }],
                inputFiles: [],
                outputSchema: null,
              });
              if (Result.isError(started)) {
                throw started.error;
              }
              running.push(started.value);
              return started.value;
            },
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
                  await Promise.resolve(
                    Result.ok({ all: new Set(), reads: new Set() }),
                  ),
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

  /** Ends what still runs; the errors nobody awaited. */
  const cleanUp = async (): Promise<unknown[]> => {
    for (const turn of running.splice(0)) {
      // await-in-loop: one process ends after the other.
      await turn.dispose();
    }
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
    return backgroundErrors.splice(0);
  };

  return { onComputer, cleanUp };
};
