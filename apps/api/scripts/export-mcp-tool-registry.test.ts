import { afterAll, beforeAll, expect, test } from "bun:test";

import { settledWithin } from "@stll/test-kit";

import { HOSTED_SCAN_FACTOR } from "../../../scripts/script-test-timeout";

const NORMAL_IMPORT_MS = 4000;
const NORMAL_EXIT_MS = 250;
const READY = "registry-imported";

const waitForImport = async (stdout: ReadableStream<Uint8Array>) => {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of stdout) {
    tail += decoder.decode(chunk);
    if (tail.includes(READY)) {
      return true;
    }
    tail = tail.slice(-READY.length);
  }
  return false;
};

const startImport = () =>
  Bun.spawn(
    [
      process.execPath,
      "--eval",
      `await import("./src/tests/setup-env"); await import("./src/mcp/static-tool-definitions"); process.stdout.write("${READY}");`,
    ],
    {
      cwd: import.meta.dirname.replace(/\/scripts$/u, ""),
      stdout: "pipe",
      stderr: "ignore",
    },
  );

let child: ReturnType<typeof startImport> | undefined;

// timeout: allow a cold registry import before measuring natural exit.
beforeAll(
  async () => {
    child = startImport();
    const ready = await settledWithin(waitForImport(child.stdout), {
      description: "static MCP tool registry import",
      timeoutMs: NORMAL_IMPORT_MS * HOSTED_SCAN_FACTOR, // timeout: cold registry import in a new process
    });
    expect(ready).toBe(true);
  },
  NORMAL_IMPORT_MS * HOSTED_SCAN_FACTOR + 2000,
);

afterAll(async () => {
  if (child?.exitCode === null) {
    child.kill();
    await child.exited;
  }
});

test("the static MCP tool registry import exits without open handles", async () => {
  if (!child) {
    throw new Error("Missing registry import process");
  }
  const exitCode = await settledWithin(child.exited, {
    description: "static MCP tool registry import to exit",
    timeoutMs: NORMAL_EXIT_MS * HOSTED_SCAN_FACTOR, // timeout under test
  });
  expect(exitCode).toBe(0);
});
