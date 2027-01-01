import { Result, TaggedError } from "better-result";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { pathVariable } from "../tool-path";

/**
 * The member's name and e-mail for git in a run whose commands may not read
 * the member's home. Aliases, signing and credential helpers stay behind:
 * they can hold secrets or name programs whose own files are unreadable too.
 */

const IDENTITY_KEYS = ["user.name", "user.email"] as const;
type IdentityKey = (typeof IDENTITY_KEYS)[number];
export type GitIdentity = Partial<Record<IdentityKey, string>>;

export class GitIdentityError extends TaggedError("GitIdentityError")<{
  message: string;
  cause?: unknown;
}> {}

/** How long git may take to answer; a run goes on without it. */
const GIT_ANSWER_TIMEOUT_MS = 2000;

/** `git config`'s exit code when no key matches. */
const NO_MATCH = 1;

/** Apple's launcher, which offers to install the developer tools it lacks. */
const APPLE_GIT_LAUNCHER = "/usr/bin/git";

type Environment = Readonly<Record<string, string>>;

/** A command's answer. One stopped at the deadline gave none, so it throws. */
const answerOf = async (
  command: string[],
  env: Environment,
  signal: AbortSignal,
) => {
  const child = Bun.spawn(command, {
    // Outside any repository, so none adds its own settings.
    cwd: path.parse(tmpdir()).root,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    signal,
    killSignal: "SIGKILL",
  });
  const exitCode = await child.exited;
  signal.throwIfAborted();
  // Read only once it answered: what a stopped command started may hold the
  // pipe open. The answers are a few lines, so the pipe never fills.
  return {
    output: exitCode === 0 ? await new Response(child.stdout).text() : "",
    exitCode,
  };
};

/** The git to ask, or null without one. Never starts Apple's launcher. */
export const findGit = async (
  env: Environment,
  delimiter: string,
  signal: AbortSignal,
) => {
  const git = Bun.which("git", {
    PATH: env[pathVariable(env, delimiter)] ?? "",
  });
  if (process.platform !== "darwin" || git !== APPLE_GIT_LAUNCHER) {
    return git;
  }
  const { output, exitCode } = await answerOf(
    ["/usr/bin/xcode-select", "--print-path"],
    env,
    signal,
  );
  return exitCode === 0
    ? Bun.which(path.join(output.trim(), "usr/bin/git"))
    : null;
};

const isIdentityKey = (key: string): key is IdentityKey =>
  IDENTITY_KEYS.some((known) => known === key);

/** The global identity as git resolves it; null when there is none to use. */
export const readGitIdentity = async (
  env: Environment,
  delimiter: string = path.delimiter,
): Promise<Result<GitIdentity | null, GitIdentityError>> => {
  const answered = await Result.tryPromise(async () => {
    const signal = AbortSignal.timeout(GIT_ANSWER_TIMEOUT_MS);
    const git = await findGit(env, delimiter, signal);
    return git === null
      ? null
      : await answerOf(
          [
            git,
            "config",
            "--global",
            "--includes",
            "--null",
            "--get-regexp",
            String.raw`^user\.(name|email)$`,
          ],
          env,
          signal,
        );
  });
  if (Result.isError(answered)) {
    return Result.err(
      new GitIdentityError({
        message: "Git could not be asked for the member's identity.",
        cause: answered.error,
      }),
    );
  }
  if (answered.value === null || answered.value.exitCode === NO_MATCH) {
    return Result.ok(null);
  }
  if (answered.value.exitCode !== 0) {
    return Result.err(
      new GitIdentityError({
        message: "Git did not answer with the member's identity.",
      }),
    );
  }
  // `key\nvalue\0` each; as in git, the last value of a key counts.
  const entries = answered.value.output.split("\0").flatMap((entry) => {
    const end = entry.indexOf("\n");
    const key = entry.slice(0, end);
    return end !== -1 && isIdentityKey(key)
      ? [[key, entry.slice(end + 1)] as const]
      : [];
  });
  return Result.ok(Object.fromEntries(entries));
};

/** A value git reads back unchanged, whatever characters it holds. */
const quoted = (value: string) =>
  `"${value.replaceAll(/["\\\n]/gu, (character) =>
    character === "\n" ? String.raw`\n` : `\\${character}`,
  )}"`;

/** A git config holding only the identity, alone in its private folder. */
export type GitConfigFolder = { folder: string; file: string };

const notWritten = (cause: unknown) =>
  new GitIdentityError({
    message: "The run's git config could not be written.",
    cause,
  });

/**
 * Written to the computer's temp folder, not the chat's cache: a command the
 * member approved keeps every read limit but not the folders reopened inside
 * them, so it could not read a config there.
 */
export const writeGitIdentity = async (
  identity: GitIdentity,
): Promise<Result<GitConfigFolder, GitIdentityError>> => {
  const made = await Result.tryPromise({
    // `mkdtemp` makes the folder for this user alone (0700).
    try: async () =>
      await mkdtemp(path.join(await realpath(tmpdir()), "stella-git-")),
    catch: notWritten,
  });
  if (Result.isError(made)) {
    return Result.err(made.error);
  }
  const folder = made.value;
  const file = path.join(folder, "config");
  const lines = IDENTITY_KEYS.flatMap((key) => {
    const value = identity[key];
    return value === undefined
      ? []
      : [`\t${key.slice("user.".length)} = ${quoted(value)}\n`];
  });
  const saved = await Result.tryPromise({
    try: async () => {
      await writeFile(file, `[user]\n${lines.join("")}`, { mode: 0o600 });
    },
    catch: notWritten,
  });
  if (Result.isOk(saved)) {
    return Result.ok({ folder, file });
  }
  const removed = await Result.tryPromise({
    try: async () => {
      await rm(folder, { recursive: true, force: true });
    },
    catch: notWritten,
  });
  return Result.err(Result.isError(removed) ? removed.error : saved.error);
};
