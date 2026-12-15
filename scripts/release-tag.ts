import { Result } from "better-result";

const run = (command: string[]) =>
  Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });

/**
 * The ref of a release's tag, readable by `git show`. A shallow or tagless
 * checkout fetches just this tag, retrying a transient network failure like
 * every other CI fetch; the error says why it could not.
 */
export const readableReleaseTag = (release: string): Result<string, string> => {
  const tagRef = `refs/tags/${release}`;
  if (run(["git", "rev-parse", "--verify", "--quiet", tagRef]).exitCode === 0) {
    return Result.ok(tagRef);
  }
  const fetched = run([
    "bash",
    "scripts/retry.sh",
    "git",
    // Git ends a stalled transfer itself, so every attempt ends.
    "-c",
    "http.lowSpeedLimit=1",
    "-c",
    "http.lowSpeedTime=20",
    "fetch",
    "--no-tags",
    "origin",
    `+${tagRef}:${tagRef}`,
  ]);
  return fetched.exitCode === 0
    ? Result.ok(tagRef)
    : Result.err(
        `could not read ${release}: ${fetched.stderr.toString().trim()}`,
      );
};
