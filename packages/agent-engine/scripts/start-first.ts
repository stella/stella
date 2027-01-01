import { panic, Result } from "better-result";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { removeFolder } from "@stll/concurrency/remove-folder";

import { findGit } from "../src/harness/codex/git-identity";

/**
 * Starts the programs a test file needs once, before its first test. The first
 * start of a program on a computer can take seconds, which belong to no test.
 */

/** The limit to give the `beforeAll` that calls `startFirst`. */
export const START_FIRST_LIMIT_MS = 30_000;

/** Ends before the hook does, so a program that hangs is named. */
const ALL_ENDED_LIMIT_MS = START_FIRST_LIMIT_MS - 5000;

/** Ends before the hook does, also after a program that had to be stopped. */
const REMOVAL_LIMIT_MS = 2000;

/** What an answer repeats, by which it is known. */
const REQUEST_ID = "first-start";

const STAND_INS = {
  codex: {
    script: "fake-codex-app-server.ts",
    scenario: "text",
    request: { id: REQUEST_ID, method: "initialize", params: {} },
  },
  "claude-code": {
    script: "fake-claude-code-cli.ts",
    scenario: "signed_out",
    request: {
      type: "control_request",
      request_id: REQUEST_ID,
      request: { subtype: "initialize" },
    },
  },
  acp: {
    script: "fake-acp-agent.ts",
    scenario: "probe",
    request: {
      jsonrpc: "2.0",
      id: REQUEST_ID,
      method: "initialize",
      params: {},
    },
  },
} as const;

type StandIn = keyof typeof STAND_INS;

type FirstStart = {
  name: string;
  command: string[];
  env: Record<string, string>;
  /** The line it is sent; without one its input is empty. */
  request?: string;
  /** Its output goes to a file here: a pipe ends only with all who hold it. */
  folder: string;
  signal: AbortSignal;
};

/** Starts a program, waits for its end and prints both times; its output. */
const startOnce = async ({
  name,
  command,
  env,
  request,
  folder,
  signal,
}: FirstStart) => {
  const output = path.join(folder, `${name}.out`);
  const before = performance.now();
  const spawned = Result.try(() =>
    Bun.spawn(command, {
      // Outside any repository, so none adds its own settings.
      cwd: path.parse(tmpdir()).root,
      env,
      stdin: request === undefined ? "ignore" : new Blob([`${request}\n`]),
      stdout: Bun.file(output),
      stderr: "ignore",
      signal,
      killSignal: "SIGKILL",
    }),
  );
  const started = performance.now();
  if (Result.isError(spawned)) {
    return panic(`${name} could not be started`, spawned.error.cause);
  }
  const child = spawned.value;
  const exitCode = await child.exited;
  const ended = performance.now();
  // Printed on every run, so a slow one has something to be compared with.
  console.log(
    `first start of ${name}: start call ${(started - before).toFixed(0)} ms, ended after ${(ended - before).toFixed(0)} ms`,
  );
  if (signal.aborted) {
    panic(`${name} had not ended when its first start was stopped`);
  }
  if (exitCode !== 0) {
    panic(`${name} ended its first start with exit code ${String(exitCode)}`);
  }
  return readFileSync(output, "utf-8");
};

type FirstStarts = Pick<FirstStart, "env" | "folder" | "signal">;

const startGit = async (starts: FirstStarts) => {
  const before = performance.now();
  const found = await Result.tryPromise(
    async () => await findGit(starts.env, path.delimiter, starts.signal),
  );
  // On a Mac this may start a program of its own.
  console.log(`git looked up in ${(performance.now() - before).toFixed(0)} ms`);
  if (Result.isError(found)) {
    panic("git could not be looked up", found.error.cause);
  }
  const git = found.value ?? panic("git was not found on PATH");
  await startOnce({ ...starts, name: "git", command: [git, "--version"] });
};

const startStandIn = async (standIn: StandIn, starts: FirstStarts) => {
  const { script, scenario, request } = STAND_INS[standIn];
  const log = path.join(starts.folder, `${script}.log`);
  const output = await startOnce({
    ...starts,
    name: script,
    command: [process.execPath, path.join(import.meta.dir, script), scenario],
    env: { ...starts.env, FAKE_HARNESS_LOG: log },
    request: JSON.stringify(request),
  });
  if (!output.includes(REQUEST_ID)) {
    panic(`${script} ended its first start without an answer`);
  }
};

/** Starts each program once, one after another, and waits for its end. */
export const startFirst = async (programs: readonly ("git" | StandIn)[]) => {
  const folder = mkdtempSync(path.join(tmpdir(), "stella-start-first-"));
  const starts = {
    env: { PATH: process.env["PATH"] ?? "" },
    folder,
    signal: AbortSignal.timeout(ALL_ENDED_LIMIT_MS),
  };
  let removed: Awaited<ReturnType<typeof removeFolder>>;
  try {
    for (const program of programs) {
      await (program === "git"
        ? startGit(starts)
        : startStandIn(program, starts));
    }
  } finally {
    removed = await removeFolder(folder, { limitMs: REMOVAL_LIMIT_MS });
  }
  // A program that failed is named first.
  removed.unwrap("the folder of the first starts is removed");
};
