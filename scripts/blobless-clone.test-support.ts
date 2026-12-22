// A real blobless clone, the kind CI checks out: it holds every commit and
// tree, and only the blobs its checkout wrote.
import { panic } from "better-result";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";

/** Fetches from this remote fail at once, as an outage would. */
const UNREACHABLE_REMOTE = "https://127.0.0.1:9/unreachable.git";

/**
 * Hooks export GIT_DIR, CI its event, and a developer's Git configuration may
 * sign or prompt; none of them may reach a fixture.
 */
const fixtureEnvironment = (
  extra: Readonly<Record<string, string>> = {},
): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:GIT|GITHUB|RATCHET|MERGE_GROUP|CI)_/u.test(name),
    ),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...extra,
});

export const runIn = (
  cwd: string,
  command: readonly string[],
  extra: Readonly<Record<string, string>> = {},
) => {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: fixtureEnvironment(extra),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: childExitStatus(result),
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

export const fixtureGit = (
  cwd: string,
  args: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): string => {
  const command = [
    "git",
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    ...args,
  ];
  const result = runIn(cwd, command, extra);
  if (result.exitCode !== 0) {
    panic(`git ${args.join(" ")}: ${result.stderr}`);
  }
  return result.stdout.trim();
};

/**
 * Writes `files`, or deletes the null ones, and commits the whole tree, dated
 * `seconds` when given.
 */
export const commitFiles = (
  root: string,
  files: Readonly<Record<string, string | null>>,
  seconds?: number,
): string => {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) {
      fixtureGit(root, ["rm", "--quiet", file]);
      continue;
    }
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  fixtureGit(root, ["add", "--all"]);
  const date = seconds === undefined ? undefined : `@${String(seconds)} +0000`;
  fixtureGit(
    root,
    ["commit", "--quiet", "--allow-empty", "-m", "fixture"],
    date === undefined
      ? {}
      : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  );
  return fixtureGit(root, ["rev-parse", "HEAD"]);
};

export const createOrigin = (root: string): string => {
  const origin = path.join(root, "origin");
  mkdirSync(origin);
  fixtureGit(origin, ["init", "--quiet", "--initial-branch=main"]);
  return origin;
};

/** Clones `origin` without blobs, then cuts the remote off. */
export const unreachableBloblessClone = (root: string, origin: string) => {
  fixtureGit(origin, ["config", "uploadpack.allowFilter", "true"]);
  fixtureGit(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const clone = path.join(root, "clone");
  const url = `file://${origin}`;
  fixtureGit(root, [
    "clone",
    "--quiet",
    "--filter=blob:none",
    "--no-local",
    url,
    clone,
  ]);
  const setRemote = (remote: string) => {
    fixtureGit(clone, ["remote", "set-url", "origin", remote]);
  };
  setRemote(UNREACHABLE_REMOTE);
  return {
    clone,
    /** Runs `fetch` while the remote answers, then cuts it off again. */
    whileReachable: <Value>(fetch: () => Value): Value => {
      setRemote(url);
      const value = fetch();
      setRemote(UNREACHABLE_REMOTE);
      return value;
    },
  };
};
