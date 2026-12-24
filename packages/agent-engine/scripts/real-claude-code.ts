import { panic } from "better-result";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";

import type { ClaudeCliLaunch } from "../src/harness/claude-code/cli-client";
import { bundledRecommendedVersion } from "../src/harness/recommended-release";

/**
 * A real Claude Code for the tests that need one, cut off from every sign-in
 * and every host. It is the release CI installed for them on Linux
 * (`scripts/ci-harness-clis.sh`), under a name no other install has. On macOS
 * the CLI can use the member's sign-in from the keychain whatever its home
 * folder is, so nothing here starts it there.
 */

export const REAL_CLAUDE_CODE_VERSION =
  bundledRecommendedVersion("claude-code");

/** Whether CI installed Claude Code here, which makes a missing one a failure. */
export const claudeCodeRequired =
  process.platform === "linux" &&
  (process.env["STELLA_REAL_HARNESS_CLIS"] ?? "").includes("claude-code@");

/** Runs its arguments, keeping their stderr and the exit code they end with. */
const RECORD_EXIT =
  'exit_code=$1 stderr=$2; shift 2; "$@" 2>"$stderr"; echo "$?" >"$exit_code"';

type IsolatedClaudeCode = {
  launch: ClaudeCliLaunch;
  claudeConfigDir: string;
  /** The whole environment: nothing of the test process's own. */
  environment: { HOME: string; PATH: string };
  /** The network interfaces a program sees where the CLI runs. */
  interfaces: () => string[];
  /** The exit code it ended with by itself; `null` when it was stopped. */
  exitCode: () => number | null;
  stderr: () => string;
  remove: () => void;
};

/**
 * The CLI in a network of its own, where 127.0.0.1 is the only address, with
 * an empty temporary home as the only folder it can write that lasts and the
 * account's real home hidden from it.
 */
export const isolatedClaudeCode = (): IsolatedClaudeCode => {
  if (process.platform !== "linux") {
    return panic("A real Claude Code is started on Linux only");
  }
  const command = `claude-code-${REAL_CLAUDE_CODE_VERSION}`;
  const executable = Bun.which(command) ?? panic(`${command} is not on PATH`);
  const root = mkdtempSync(path.join(tmpdir(), "stella-real-claude-code-"));
  const home = path.join(root, "home");
  const claudeConfigDir = path.join(root, "config");
  mkdirSync(home);
  mkdirSync(claudeConfigDir);
  const exitCode = path.join(root, "exit-code");
  const stderr = path.join(root, "stderr");
  const environment = { HOME: home, PATH: "/usr/bin:/bin" };
  const isolated = [
    "/usr/bin/bwrap",
    "--unshare-user",
    "--unshare-net",
    "--die-with-parent",
    ...["--ro-bind", "/", "/"],
    ...["--dev", "/dev"],
    ...["--tmpfs", userInfo().homedir],
    ...["--tmpfs", "/tmp"],
    ...["--ro-bind", executable, executable],
    ...["--bind", root, root],
    "--",
  ];
  return {
    launch: {
      executable: "/bin/sh",
      args: [
        "-c",
        RECORD_EXIT,
        command,
        exitCode,
        stderr,
        ...isolated,
        executable,
      ],
    },
    claudeConfigDir,
    environment,
    interfaces: () => {
      const listed = Bun.spawnSync([...isolated, "cat", "/proc/net/dev"], {
        cwd: root,
        env: environment,
      });
      return listed.exitCode === 0
        ? listed.stdout
            .toString()
            .split("\n")
            .filter((line) => line.includes(":"))
            .map((line) => line.slice(0, line.indexOf(":")).trim())
        : panic(`The isolation does not start: ${listed.stderr.toString()}`);
    },
    exitCode: () =>
      existsSync(exitCode) ? Number(readFileSync(exitCode, "utf-8")) : null,
    stderr: () => (existsSync(stderr) ? readFileSync(stderr, "utf-8") : ""),
    remove: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
};
