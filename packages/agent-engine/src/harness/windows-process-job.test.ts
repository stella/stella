import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  type HarnessProcessTree,
  spawnHarnessProcessTree,
} from "./process-tree";
import { createProcessJob } from "./windows-process-job";

const WAIT_MS = 30_000;

/** Writes its pid, then stays until it is ended; at most two minutes. */
const WORKER = `
  require("node:fs").writeFileSync(process.argv.at(-1), String(process.pid));
  setTimeout(() => {}, 120_000);
`;

const cleanups: (() => void | Promise<void>)[] = [];
/** The last made goes first: a shell is ended before its folder goes. */
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

const runs = (pid: number) =>
  Result.isOk(Result.try(() => process.kill(pid, 0)));

const until = async (description: string, holds: () => boolean) =>
  await waitForExternalState({
    description,
    read: () => (holds() ? true : null),
    intervalMs: 50,
    timeoutMs: WAIT_MS,
    onTimeout: () => panic(`timed out: ${description}`),
  });

/**
 * A shell as the harness, which starts nothing until it is told to, so what
 * it starts is started inside the job.
 */
const startShell = () => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-process-job-"));
  const worker = path.join(root, "worker.cjs");
  const pidFile = path.join(root, "pid");
  // Windows keeps the folder of a process that has just ended busy for a while.
  cleanups.push(async () => {
    await until("the shell's folder can be removed", () =>
      Result.isOk(
        Result.try(() => rmSync(root, { recursive: true, force: true })),
      ),
    );
  });
  const tree = spawnHarnessProcessTree({
    command: ["cmd", "/d", "/q", "/k", "prompt $s"],
    cwd: root,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value]],
        ),
      ),
      STELLA_TEST_BUN: process.execPath,
    },
    terminateMs: 5000,
  });
  if (Result.isError(tree)) {
    return panic("the shell did not start");
  }
  cleanups.push(tree.value.end);
  return {
    tree: tree.value,
    worker,
    pidFile,
  };
};

const tell = async ({ child }: HarnessProcessTree, line: string) => {
  await child.stdin.write(`${line}\r\n`);
  await child.stdin.flush();
};

/**
 * A process whose parent exited: no chain of parents leads to it. Its pid,
 * once it runs.
 */
const leaveOrphan = async ({
  tree,
  worker,
  pidFile,
}: ReturnType<typeof startShell>) => {
  await Bun.write(worker, WORKER);
  await tell(tree, 'cmd /d /c start "" /b "%STELLA_TEST_BUN%" worker.cjs pid');
  await until(
    "the orphan runs",
    () => existsSync(pidFile) && readFileSync(pidFile, "utf-8") !== "",
  );
  const pid = Number(readFileSync(pidFile, "utf-8"));
  cleanups.push(() => {
    // Whatever a failed test left behind; a process this test made.
    Result.try(() => process.kill(pid));
  });
  return pid;
};

describe.skipIf(process.platform !== "win32")(
  "a harness on Windows ends with everything it started",
  () => {
    // timeout: a cold Windows runner takes seconds to start each process.
    test(
      "a stop ends an orphan and nothing outside the job",
      async () => {
        const outside = Bun.spawn(
          [process.execPath, "-e", "setTimeout(() => {}, 120_000)"],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
        cleanups.push(() => {
          outside.kill();
        });
        const shell = startShell();
        const orphan = await leaveOrphan(shell);
        expect(runs(orphan)).toBe(true);
        await shell.tree.end();
        await until("the orphan ended", () => !runs(orphan));
        expect(outside.exitCode).toBeNull();
      },
      2 * WAIT_MS,
    );

    // timeout: a cold Windows runner takes seconds to start each process.
    test(
      "a harness that exits on its own takes its orphan with it",
      async () => {
        const shell = startShell();
        const orphan = await leaveOrphan(shell);
        await tell(shell.tree, "exit");
        await shell.tree.child.exited;
        expect(runs(orphan)).toBe(true);
        await shell.tree.end();
        await until("the orphan ended", () => !runs(orphan));
      },
      2 * WAIT_MS,
    );

    test("a process that cannot be put into a job is reported, not thrown", () => {
      // Id 0 is the system's idle process, which nobody can open.
      expect(Result.isError(createProcessJob(0))).toBe(true);
    });
  },
);

test.skipIf(process.platform === "win32")(
  "without the system's job functions there is no job, and nothing is thrown",
  () => {
    const job = createProcessJob(process.pid);
    expect(Result.isError(job) && job.error.message).toBe(
      "The job functions could not be loaded.",
    );
  },
);
