import { expect, test } from "bun:test";

import {
  createTestClock,
  DEFAULT_WAIT_TIMEOUT_MS,
  deferred,
  rejectionOf,
  settledWithin,
  waitFor,
  WaitTimeoutError,
} from "@stll/test-kit";

import { runBoundedChild } from "./bounded-child";

test("a child that ends returns its whole output and its status", async () => {
  expect(
    await runBoundedChild({
      description: "the child to end",
      command: ["sh", "-c", 'printf "žaloba"; printf "warning" >&2; exit 3'],
    }),
  ).toEqual({ stdout: "žaloba", stderr: "warning", exitCode: 3 });
});

test("a child reads the given input to its end", async () => {
  expect(
    await runBoundedChild({
      description: "the child to end",
      command: ["cat"],
      stdin: "žaloba\n",
    }),
  ).toEqual({ stdout: "žaloba\n", stderr: "", exitCode: 0 });
});

/**
 * Runs a command that prints `started <pid>` and then stalls, and lets the
 * guard end once the helper has read that line.
 */
const stallAfterStart = async (command: readonly string[]) => {
  const clock = createTestClock();
  const started = deferred<number>();
  let output = "";
  const failure = rejectionOf(
    runBoundedChild({
      description: "the output to close",
      command,
      state: () => "Requests received: 2",
      clock,
      onStdout: (text) => {
        output += text;
        const pid = /^started (?<pid>\d+)\n/u.exec(output)?.groups?.["pid"];
        if (pid !== undefined) {
          started.resolve(Number(pid));
        }
      },
    }),
  );
  try {
    const pid = await settledWithin(started.promise, {
      description: "the descendant to start",
    });
    return { pid, failure };
  } finally {
    // Also stops the command when it never announced its descendant.
    await clock.advance(DEFAULT_WAIT_TIMEOUT_MS);
  }
};

const running = (pid: number) => {
  const { stdout } = Bun.spawnSync(["ps", "-o", "stat=", "-p", `${pid}`]);
  const status = stdout.toString().trim();
  return status !== "" && !status.startsWith("Z");
};

test("a descendant that holds the output pipe fails by name and is stopped", async () => {
  // The child itself ends at once.
  const { pid, failure } = await stallAfterStart([
    "sh",
    "-c",
    'sleep 300 & echo "started $!"',
  ]);
  const error = await failure;
  expect(error).toBeInstanceOf(WaitTimeoutError);
  expect(String(error)).toContain("waiting for the output to close");
  expect(String(error)).toContain(`started ${pid}`);
  expect(String(error)).toContain("Requests received: 2");
  await waitFor(() => (running(pid) ? undefined : true), {
    description: `process ${pid} to stop`,
  });
});

test("a descendant that left the group cannot hold back the failure", async () => {
  // Job control gives the descendant a group of its own, so it outlives the
  // stop and keeps the output pipe open.
  const { pid, failure } = await stallAfterStart([
    "bash",
    "-c",
    'set -m; sleep 300 & echo "started $!"; wait',
  ]);
  try {
    const error = await settledWithin(failure, {
      description: "the failure to arrive",
      timeoutMs: 3000,
    });
    expect(String(error)).toContain("waiting for the output to close");
    expect(running(pid)).toBe(true);
  } finally {
    process.kill(pid, "SIGKILL");
  }
});
