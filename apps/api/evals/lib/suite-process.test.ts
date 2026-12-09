import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { Writable } from "node:stream";

import { RESULTS_REPO_PATH } from "./suite";
import { readGitWorkingCopy, runLoggedCommand } from "./suite-process";

const scratch = mkdtempSync(nodePath.join(tmpdir(), "stella-suite-test-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Suite Test",
      "-c",
      "user.email=suite-test@stella.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: repo, timeout: 30_000 },
  );
  expect([args.join(" "), exitCode, stderr.toString()]).toEqual([
    args.join(" "),
    0,
    expect.any(String),
  ]);
};

const repoWithCommit = (): string => {
  const repo = mkdtempSync(nodePath.join(scratch, "repo-"));
  mkdirSync(nodePath.join(repo, nodePath.dirname(RESULTS_REPO_PATH)), {
    recursive: true,
  });
  writeFileSync(nodePath.join(repo, RESULTS_REPO_PATH), "started_at\n");
  writeFileSync(nodePath.join(repo, "lease.ts"), "export const rent = 1;\n");
  git(repo, "init", "--quiet");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "--no-verify", "-m", "chore: seed");
  return repo;
};

describe("reading the working copy", () => {
  test("a fresh commit is clean and names its full hash", async () => {
    const copy = (await readGitWorkingCopy(repoWithCommit())).unwrap();

    expect(copy.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(copy.changedFiles).toEqual([]);
  });

  test("an untracked file is not a change", async () => {
    const repo = repoWithCommit();
    writeFileSync(nodePath.join(repo, "notes with spaces.md"), "draft\n");
    mkdirSync(nodePath.join(repo, ".local"));
    writeFileSync(nodePath.join(repo, ".local", "scratch.json"), "{}\n");

    expect((await readGitWorkingCopy(repo)).unwrap().changedFiles).toEqual([]);
  });

  test("an edited, a staged and a renamed tracked file are changes, named by path", async () => {
    const repo = repoWithCommit();
    writeFileSync(nodePath.join(repo, RESULTS_REPO_PATH), "started_at\nrow\n");
    writeFileSync(nodePath.join(repo, "new lease.ts"), "export {};\n");
    git(repo, "add", "new lease.ts");
    git(repo, "mv", "lease.ts", "tenancy.ts");

    expect(
      (await readGitWorkingCopy(repo)).unwrap().changedFiles.toSorted(),
    ).toEqual([RESULTS_REPO_PATH, "lease.ts", "new lease.ts", "tenancy.ts"]);
  });

  test("a folder that is not a repository is an error, not a clean copy", async () => {
    const result = await readGitWorkingCopy(
      mkdtempSync(nodePath.join(scratch, "plain-")),
    );

    expect(result.isErr() && result.error.message).toContain(
      "git rev-parse HEAD failed",
    );
  });
});

describe("running a logged command", () => {
  const run = async (script: string, timeLimitMs: number) => {
    const dir = mkdtempSync(nodePath.join(scratch, "run-"));
    const passedThrough: string[] = [];
    const end = await runLoggedCommand({
      command: ["bun", "-e", script],
      cwd: dir,
      stdoutPath: nodePath.join(dir, "report.md"),
      logPath: nodePath.join(dir, "eval.log"),
      stderr: new Writable({
        write: (chunk: Uint8Array, _encoding, done) => {
          passedThrough.push(Buffer.from(chunk).toString("utf-8"));
          done();
        },
      }),
      timeLimitMs,
    });
    const read = (name: string) =>
      readFileSync(nodePath.join(dir, name), "utf-8");
    return { end, passedThrough: passedThrough.join(""), read };
  };

  test("keeps the report, copies standard error to the log and the terminal, and answers the exit code", async () => {
    const { end, passedThrough, read } = await run(
      'console.log("| eval |"); console.error("model-a · run 1\\nNo scenario matches"); process.exit(2);',
      30_000,
    );

    expect(end).toEqual({
      type: "exited",
      exitCode: 2,
      lastErrorLine: "No scenario matches",
    });
    expect(read("report.md")).toBe("| eval |\n");
    expect(read("eval.log")).toBe("model-a · run 1\nNo scenario matches\n");
    expect(passedThrough).toBe(read("eval.log"));
  });

  test("stops a command that passes its time limit", async () => {
    const { end } = await run(
      'console.error("still running"); await new Promise((resolve) => setTimeout(resolve, 60_000));',
      500,
    );

    expect(end).toEqual({ type: "timed-out", lastErrorLine: "still running" });
  });
});
