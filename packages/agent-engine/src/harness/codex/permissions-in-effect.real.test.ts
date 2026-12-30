import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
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

import { createDetached } from "@stll/errors";

import { FAKE_STELLA_SERVER } from "../../../scripts/fake-stella-turn";
import { withLocalProvider } from "../../../scripts/local-provider";
import {
  codexEnvironment,
  codexOnPath,
  codexRequired,
  LOCAL_MODEL,
  writeLocalCodexConfig,
} from "../../../scripts/real-codex";
import type { HarnessContinuationRequest, HarnessTurnInput } from "../adapter";
import { harnessBoundary, harnessSessionId } from "../events";
import { type AppServerClient, startAppServer } from "./app-server-client";
import {
  type CodexPermissionsAsked,
  keepsFolders,
} from "./permissions-in-effect";
import { openThread } from "./thread";

/**
 * The folders a real Codex says a thread may write to are the ones stella
 * asked for, however they were named: in the answer that opens the thread and
 * in the notice of a change. A false difference would refuse every run, so
 * this passes on a system before a difference refuses one there.
 */

// timeout: Each test starts a real Codex process, which takes seconds on a busy computer.
setDefaultTimeout(120_000);

const executable = codexOnPath;
if (executable === null && codexRequired) {
  panic("CI installs Codex, but it is not on PATH");
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

/** What Windows itself needs to start a program, beside Codex's own. */
const SYSTEM_VARIABLES = ["SystemRoot", "SystemDrive", "TEMP", "TMP"] as const;

const OpenedSchema = v.object({ cwd: v.unknown(), sandbox: v.unknown() });
const RootsSchema = v.object({ writableRoots: v.array(v.string()) });
const ReadOnlySchema = v.object({ type: v.literal("readOnly") });
const UpdatedSchema = v.object({
  threadSettings: v.object({ cwd: v.unknown(), sandboxPolicy: v.unknown() }),
});
const StartedSchema = v.object({ turn: v.object({ id: v.string() }) });
const OPENED_AS = {
  fresh: "fresh",
  resume: "resumed",
  fork: "forked",
} as const;
const REPLY = { type: "answer", text: "Done." } as const;

/** An unread version is a failure: it would leave out the profiles. */
const codexVersion = (codex: string): string =>
  /^codex-cli (\S+)$/mu.exec(
    Bun.spawnSync([codex, "--version"], { timeout: 30_000 })
      .stdout.toString()
      .trim(),
  )?.[1] ?? panic("Codex did not say its version");

/**
 * Without a profile, Codex on Windows opens a thread that asked to write to
 * its folders read-only: no folder is open, so there is none to compare.
 */
const opensNoFolder = ({ sandbox }: Reported, profile: boolean): boolean =>
  process.platform === "win32" && !profile && v.is(ReadOnlySchema, sandbox);

/** One spelling of a folder, whatever its case, slashes or Windows form. */
const plainName = (folder: string) =>
  path.toNamespacedPath(path.resolve(folder)).toLowerCase();

type Reported = v.InferOutput<typeof OpenedSchema>;

type Folders = {
  root: string;
  /** `root` as the system names it, which may be through a link. */
  givenRoot: string;
  workspaceDir: string;
  cacheDir: string;
};

/** Every name of the same two folders a desktop could send. */
const SPELLINGS: readonly (readonly [
  string,
  (folders: Folders) => Pick<Folders, "workspaceDir" | "cacheDir">,
])[] = [
  ["as they are", (folders) => folders],
  [
    "through links",
    ({ root, workspaceDir, cacheDir }) => {
      const links = {
        workspaceDir: path.join(root, "chat-link"),
        cacheDir: path.join(root, "cache-link"),
      };
      symlinkSync(workspaceDir, links.workspaceDir, "junction");
      symlinkSync(cacheDir, links.cacheDir, "junction");
      return links;
    },
  ],
  [
    "with a cache that is not there yet",
    ({ root, workspaceDir }) => ({
      workspaceDir,
      cacheDir: path.join(root, "not-there"),
    }),
  ],
  [
    "by the system's own name for the temporary folder",
    ({ givenRoot }) => ({
      workspaceDir: path.join(givenRoot, "chat"),
      cacheDir: path.join(givenRoot, "not-there"),
    }),
  ],
  ...(process.platform === "win32"
    ? ([
        [
          "in capitals",
          ({ workspaceDir, cacheDir }) => ({
            workspaceDir: workspaceDir.toUpperCase(),
            cacheDir: cacheDir.toUpperCase(),
          }),
        ],
        [
          "with forward slashes",
          ({ workspaceDir, cacheDir }) => ({
            workspaceDir: workspaceDir.replaceAll("\\", "/"),
            cacheDir: cacheDir.replaceAll("\\", "/"),
          }),
        ],
      ] satisfies [
        string,
        (folders: Folders) => Pick<Folders, "workspaceDir" | "cacheDir">,
      ][])
    : []),
];

/** A Codex process that adds what it says about its threads to `reported`. */
const codexAt = async (
  folders: Folders,
  codexHome: string,
  reported: Reported[],
) => {
  const turnEnded = Promise.withResolvers<undefined>();
  const started = startAppServer({
    launch: {
      executable: executable ?? panic("Codex is not on PATH"),
      args: ["app-server"],
    },
    protocolLog: { type: "off" },
    detached: createDetached((error) => panic(String(error))),
    deadlines: { requestMs: 60_000, terminateMs: 5000 },
    cwd: folders.workspaceDir,
    env: {
      ...Object.fromEntries(
        SYSTEM_VARIABLES.flatMap((name) => {
          const value = process.env[name];
          return value === undefined ? [] : [[name, value]];
        }),
      ),
      USERPROFILE: folders.root,
      ...codexEnvironment({ home: folders.root, codexHome }),
    },
    handlers: {
      notification: (method, params) => {
        if (method === "thread/settings/updated") {
          const { cwd, sandboxPolicy } = v.parse(
            UpdatedSchema,
            params,
          ).threadSettings;
          reported.push({ cwd, sandbox: sandboxPolicy });
        }
        if (method === "turn/completed") {
          turnEnded.resolve(undefined);
        }
      },
      request: () => undefined,
      violation: (message) => panic(message),
      exit: () => undefined,
    },
  });
  const client = started.unwrap();
  cleanups.push(async () => {
    await client.kill();
  });
  (
    await client.request("initialize", {
      clientInfo: { name: "stella", title: "stella", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    })
  ).unwrap();
  client.notify("initialized");
  /** The same client, keeping the answer that opens the thread. */
  const recording: AppServerClient = {
    ...client,
    request: async (...call) => {
      const answer = await client.request(...call);
      const opened = Result.isOk(answer)
        ? v.safeParse(OpenedSchema, answer.value)
        : null;
      if (opened?.success === true) {
        reported.push(opened.output);
      }
      return answer;
    },
  };
  return { client, recording, turnEnded: turnEnded.promise };
};

describe.skipIf(executable === null)(
  "the folders Codex says a run may write to",
  () => {
    // Below 0.177.0 Codex takes no permission profile.
    const profiles =
      executable !== null &&
      Bun.semver.satisfies(codexVersion(executable), ">=0.177.0");
    test.each(
      SPELLINGS.flatMap(([name, spelled]) =>
        [false, ...(profiles ? [true] : [])].map(
          (profile) => [name, profile, spelled] as const,
        ),
      ),
    )(
      "are the ones asked for, named %s (with a profile: %p)",
      async (_name, profile, spelled) => {
        const givenRoot = mkdtempSync(path.join(tmpdir(), "stella-folders-"));
        const root = realpathSync.native(givenRoot);
        cleanups.push(() => {
          // Windows lets go of an ended program's files a moment later.
          rmSync(root, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 200,
          });
        });
        const folder = (name: string) => {
          const created = path.join(root, name);
          mkdirSync(created);
          return created;
        };
        const otherChat = folder("other-chat");
        const folders = {
          root,
          givenRoot,
          workspaceDir: folder("chat"),
          cacheDir: folder("cache"),
        };
        const named = spelled(folders);
        const input: HarnessTurnInput = {
          runId: "run-1",
          threadId: "stella-thread-1",
          ...named,
          unreadablePaths: profile ? [otherChat] : [],
          model: LOCAL_MODEL,
          reasoningEffort: null,
          instructions: "Answer briefly.",
          policy: { network: "open", fs: "workspace", approvals: "ask" },
          mcp: {
            serverName: FAKE_STELLA_SERVER,
            url: "http://127.0.0.1:9/mcp",
            token: "run-token-123",
          },
          stellaTools: async () =>
            await Promise.resolve(
              Result.ok({ all: new Set(), reads: new Set() }),
            ),
          browser: null,
          transcript: [{ role: "user", content: "Hello." }],
          inputFiles: [],
          continuation: { type: "fresh" },
          skillFolders: [],
          networkHosts: [],
          toolPath: [],
        };
        await withLocalProvider([REPLY], async ({ baseUrl }) => {
          const codexHome = mkdtempSync(path.join(root, "codex-home-"));
          writeLocalCodexConfig(codexHome, baseUrl);
          const reported: Reported[] = [];
          let codex = await codexAt(folders, codexHome, reported);
          const open = async (
            continuation: Extract<
              HarnessContinuationRequest,
              { type: keyof typeof OPENED_AS }
            >,
          ) => {
            const before = reported.length;
            const opened = (
              await openThread(
                codex.recording,
                { ...input, continuation },
                null,
              )
            ).unwrap();
            expect(reported.length).toBe(before + 1);
            // Not a new thread in place of the one asked for.
            expect(opened.continuation.type).toBe(OPENED_AS[continuation.type]);
            return opened;
          };
          const keeps = (asked: CodexPermissionsAsked) =>
            reported
              .filter((report) => !opensNoFolder(report, profile))
              .map((report) => ({
                report,
                kept: keepsFolders(report, asked),
              }));

          const { threadId, asked } = await open({ type: "fresh" });
          // Another effort than the thread's: Codex sends the notice.
          const turn = v.parse(
            StartedSchema,
            (
              await codex.client.request("turn/start", {
                threadId,
                input: [{ type: "text", text: "Hello.", text_elements: [] }],
                effort: "high",
              })
            ).unwrap(),
          );
          await codex.turnEnded;
          expect(reported.length).toBeGreaterThan(1);
          // A later turn starts a process of its own.
          await codex.client.kill();
          codex = await codexAt(folders, codexHome, reported);
          await open({
            type: "fork",
            sessionId: harnessSessionId(threadId),
            boundary:
              harnessBoundary(turn.turn.id) ??
              panic("The turn has no boundary"),
          });
          await open({ type: "resume", sessionId: harnessSessionId(threadId) });

          for (const { report, kept } of keeps(asked)) {
            expect({ report, kept }).toEqual({ report, kept: true });
            // The cache itself, also before it is there, and nothing in it.
            const { writableRoots } = v.parse(RootsSchema, report.sandbox);
            expect(writableRoots.map(plainName)).toEqual([
              plainName(named.cacheDir),
            ]);
          }
          // The same reports, had the cache not been asked for.
          for (const { kept } of keeps({
            ...asked,
            writableFolders: [named.workspaceDir],
          })) {
            expect(kept).toBe(false);
          }
        });
      },
    );
  },
);
