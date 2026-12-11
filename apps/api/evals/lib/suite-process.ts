/**
 * What the suite command reaches outside its own process: git, the eval
 * processes and the folder they write to.
 */
import { Result } from "better-result";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { EvalUsageError } from "./harness";
import type { SuiteEvalOutcome, SuiteEvalRun, WorkingCopy } from "./suite";
import { SUITE_EVALS, suiteEvalCommand } from "./suite-evals";

const GIT_TIME_LIMIT_MS = 30_000;

const git = async (
  repoRoot: string,
  args: readonly string[],
): Promise<Result<string, EvalUsageError>> => {
  const failed = (detail: string) =>
    new EvalUsageError({
      message: `git ${args.join(" ")} failed: ${detail}`,
    });
  const ran = await Result.tryPromise({
    try: async () => {
      const child = Bun.spawn(["git", ...args], {
        cwd: repoRoot,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: GIT_TIME_LIMIT_MS,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    },
    catch: (error) =>
      failed(error instanceof Error ? error.message : String(error)),
  });
  if (Result.isError(ran)) {
    return Result.err(ran.error);
  }
  const { stdout, stderr, exitCode } = ran.value;
  return exitCode === 0
    ? Result.ok(stdout)
    : Result.err(failed(stderr.trim() || `exit code ${String(exitCode)}`));
};

/** Untracked and ignored files are not changes: only a file git tracks can
 *  make the recorded commit differ from the code that ran. */
export const readGitWorkingCopy = async (
  repoRoot: string,
): Promise<Result<WorkingCopy, EvalUsageError>> =>
  await Result.gen(async function* () {
    const commit = yield* Result.await(git(repoRoot, ["rev-parse", "HEAD"]));
    const status = yield* Result.await(
      git(repoRoot, [
        "status",
        "--porcelain",
        "--untracked-files=no",
        "--no-renames",
        "-z",
      ]),
    );
    return Result.ok({
      commit: commit.trim(),
      // Each entry is two status letters, a space and the path.
      changedFiles: status
        .split("\0")
        .filter((entry) => entry !== "")
        .map((entry) => entry.slice(3)),
    });
  });

export const openSuiteOutDir = (given: string | null): string => {
  if (given === null) {
    return mkdtempSync(nodePath.join(tmpdir(), "stella-eval-suite-"));
  }
  mkdirSync(given, { recursive: true });
  return nodePath.resolve(given);
};

type LoggedCommand = {
  command: readonly string[];
  cwd: string;
  /** Where the command's standard output goes; null to drop it. */
  stdoutPath: string | null;
  /** Standard error is copied here and passed through to `stderr`. */
  logPath: string;
  stderr: NodeJS.WritableStream;
  timeLimitMs: number;
};

type LoggedCommandEnd = { lastErrorLine: string } & (
  { type: "exited"; exitCode: number } | { type: "timed-out" }
);

/** Largest signed 32-bit delay accepted by `setTimeout` before clamping to 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Schedules `onTimeout` after `delayMs`, chaining timers past the 32-bit `setTimeout` cap. */
const scheduleDeadline = (
  delayMs: number,
  onTimeout: () => void,
): (() => void) => {
  let remaining = Math.max(0, delayMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  const arm = () => {
    if (cancelled) {
      return;
    }
    const step = Math.min(remaining, MAX_TIMEOUT_MS);
    remaining -= step;
    timer = setTimeout(() => {
      if (cancelled) {
        return;
      }
      if (remaining > 0) {
        arm();
      } else {
        onTimeout();
      }
    }, step);
  };
  arm();
  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
    }
  };
};

export const runLoggedCommand = async ({
  command,
  cwd,
  stdoutPath,
  logPath,
  stderr,
  timeLimitMs,
}: LoggedCommand): Promise<LoggedCommandEnd> => {
  const child = Bun.spawn([...command], {
    cwd,
    stdin: "ignore",
    stdout: stdoutPath === null ? "ignore" : Bun.file(stdoutPath),
    stderr: "pipe",
  });
  const limit = { passed: false };
  const cancelDeadline = scheduleDeadline(timeLimitMs, () => {
    limit.passed = true;
    child.kill();
  });
  const decoder = new TextDecoder();
  let lastErrorLine = "";
  for await (const chunk of child.stderr) {
    stderr.write(chunk);
    appendFileSync(logPath, chunk);
    lastErrorLine =
      decoder
        .decode(chunk, { stream: true })
        .split("\n")
        .findLast((line) => line.trim() !== "")
        ?.trim() ?? lastErrorLine;
  }
  const exitCode = await child.exited;
  cancelDeadline();
  return limit.passed
    ? { type: "timed-out", lastErrorLine }
    : { type: "exited", exitCode, lastErrorLine };
};

/**
 * Starts one eval the way its package script does and answers the content of
 * the file its `--json` wrote. The eval inherits the suite's environment,
 * which the suite's own script sets as every eval script does. The exit code does not decide anything: the
 * harness exits non-zero when a run errored and still writes the file.
 */
export const suiteEvalProcess =
  (apiRoot: string, stderr: NodeJS.WritableStream) =>
  async ({
    evalId,
    flags,
    outDir,
    timeLimitMs,
  }: SuiteEvalRun): Promise<SuiteEvalOutcome> => {
    const { file, before } = SUITE_EVALS[evalId];
    const jsonPath = nodePath.join(outDir, `${evalId}.json`);
    const logPath = nodePath.join(outDir, `${evalId}.log`);
    // A file from an earlier suite run in the same folder is not this run's.
    rmSync(jsonPath, { force: true });
    const shared = {
      cwd: apiRoot,
      logPath,
      stderr,
      timeLimitMs,
    };
    const noFile = (what: string, end: LoggedCommandEnd): SuiteEvalOutcome => ({
      type: "no-file",
      reason: [
        end.type === "timed-out"
          ? `${what} was stopped after ${String(Math.round(timeLimitMs / 60_000))} minutes`
          : `${what} exited with code ${String(end.exitCode)} and wrote no file`,
        ...(end.lastErrorLine === "" ? [] : [end.lastErrorLine]),
        `log: ${logPath}`,
      ].join("; "),
    });
    for (const command of before) {
      const end = await runLoggedCommand({
        ...shared,
        command,
        stdoutPath: null,
      });
      if (end.type !== "exited" || end.exitCode !== 0) {
        return noFile(`the step "${command.join(" ")}"`, end);
      }
    }
    const end = await runLoggedCommand({
      ...shared,
      command: [...suiteEvalCommand(file), ...flags, "--json", jsonPath],
      stdoutPath: nodePath.join(outDir, `${evalId}.md`),
    });
    if (end.type === "timed-out" || !existsSync(jsonPath)) {
      return noFile("the eval", end);
    }
    const content = Result.try((): unknown =>
      JSON.parse(readFileSync(jsonPath, "utf-8")),
    );
    return Result.isError(content)
      ? {
          type: "no-file",
          reason: `wrote a file that is not JSON: ${jsonPath}`,
        }
      : { type: "wrote-file", content: content.value };
  };
