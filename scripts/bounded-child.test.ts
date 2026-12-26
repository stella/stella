import { expect, test } from "bun:test";

import {
  rejectionOf,
  waitFor,
  WaitTimeoutError,
  withTestTmpDir,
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

test("a descendant that holds the output pipe fails by name and is stopped", async () => {
  await withTestTmpDir(async (directory) => {
    const pidFile = directory.join("pid");
    // The child itself ends at once.
    const error = await rejectionOf(
      runBoundedChild({
        description: "the output to close",
        command: ["sh", "-c", `sleep 300 & echo $! > ${pidFile}; echo started`],
        timeoutMs: 500,
        state: () => "Requests received: 2",
      }),
    );
    expect(error).toBeInstanceOf(WaitTimeoutError);
    expect(String(error)).toContain("waiting for the output to close");
    expect(String(error)).toContain("started");
    expect(String(error)).toContain("Requests received: 2");
    const pid = Number(await Bun.file(pidFile).text());
    await waitFor(
      () => {
        const { stdout } = Bun.spawnSync(["ps", "-o", "stat=", "-p", `${pid}`]);
        const status = stdout.toString().trim();
        return status === "" || status.startsWith("Z") ? true : undefined;
      },
      { description: `process ${pid} to stop` },
    );
  });
});
