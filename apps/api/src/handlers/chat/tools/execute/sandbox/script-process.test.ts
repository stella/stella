/**
 * What the API holds against the script's process itself: a process that
 * cannot start, dies, or says what it must not, and one whose parent is gone.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  DEFAULT_SANDBOX_LIMITS,
  type SandboxLimits,
} from "@/api/handlers/chat/tools/execute/sandbox/limits";
import { registerSandboxTestHygiene } from "@/api/handlers/chat/tools/execute/sandbox/sandbox-test-hygiene";
import {
  runScriptProcess,
  type SandboxFunctionRegistry,
} from "@/api/handlers/chat/tools/execute/sandbox/script-process";
import { logger } from "@/api/lib/observability/logger";
import { RUNTIME_WORKER_FILES } from "@/api/lib/runtime-worker-path";
import { readProcessRss } from "@/api/lib/subprocess";

registerSandboxTestHygiene();

const WORKER_DIR = "STELLA_WORKER_DIR";
const state = createTestState({ file: import.meta.path, config: {} });
const directories: string[] = [];

/** Puts `source` where the image keeps the script worker. */
const useWorker = async (source: string | null): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "script-worker-"));
  directories.push(directory);
  if (source !== null) {
    await Bun.write(
      path.join(directory, RUNTIME_WORKER_FILES.chatScript),
      source,
    );
  }
  state.setEnv(WORKER_DIR, directory);
  return directory;
};

afterEach(async () => {
  mock.restore();
  await Promise.all(
    directories
      .splice(0)
      .map(
        async (directory) =>
          await rm(directory, { force: true, recursive: true }),
      ),
  );
});

const run = async (
  registry: SandboxFunctionRegistry = {},
  limits: Partial<SandboxLimits> = {},
) =>
  await runScriptProcess({
    script: "",
    registry,
    limits: { ...DEFAULT_SANDBOX_LIMITS, ...limits },
    nameGuide: undefined,
    signal: undefined,
  });

const say = (...messages: unknown[]): string =>
  messages
    .map(
      (message) => `console.log(${JSON.stringify(JSON.stringify(message))});`,
    )
    .join("\n");

const STAY = "setInterval(() => {}, 1000);";

describe("a script process that fails", () => {
  test("is a refusal the model can read, and is logged, when it cannot start", async () => {
    const logged = spyOn(logger, "error");
    await useWorker(null);
    const result = await run();
    expect(result.isErr() && result.error.reason).toBe("unavailable");
    expect(result.isErr() && result.error.message).toContain("direct tools");
    expect(JSON.stringify(logged.mock.calls)).toContain(
      "chat.script_process_failed",
    );
  });

  test("ends its own run only, when it dies half way", async () => {
    await useWorker(`${say({ type: "started" })} process.exit(3);`);
    const result = await run();
    expect(result.isErr() && result.error.reason).toBe("runtime");
  });

  for (const [what, messages] of [
    ["text that is no message", ["hello"]],
    ["a field nobody declared", [{ type: "waiting", ranMs: 0, extra: 1 }]],
    ["a time below zero", [{ type: "waiting", ranMs: -1 }]],
    ["a second start", [{ type: "started" }]],
    [
      "a call out of order",
      [{ type: "call", id: 2, name: "echo", input: "{}" }],
    ],
    [
      "the same call twice",
      [
        { type: "call", id: 1, name: "echo", input: "{}" },
        { type: "call", id: 1, name: "echo", input: "{}" },
      ],
    ],
    ["a redirect nobody offered", [{ type: "redirected", name: "echo" }]],
    [
      "more messages than a run has",
      Array.from({ length: 1000 }, () => ({ type: "waiting", ranMs: 0 })),
    ],
  ] as const) {
    test(`is ended when it sends ${what}`, async () => {
      await useWorker(`${say({ type: "started" }, ...messages)}\n${STAY}`);
      const result = await run({
        echo: { execute: async () => await Promise.resolve("ok") },
      });
      expect(result.isErr() && result.error.message).toBe(
        "The script could not be run to its end.",
      );
    });
  }

  test("is ended when one message is too large", async () => {
    await useWorker(
      `${say({ type: "started" })} process.stdout.write("x".repeat(20_000_000)); ${STAY}`,
    );
    const result = await run();
    expect(result.isErr() && result.error.reason).toBe("runtime");
  });

  test("is ended when it sends bytes that are not UTF-8", async () => {
    await useWorker(
      `${say({ type: "started" })}
      process.stdout.write(Buffer.concat([
        Buffer.from('{"type":"returned","ranMs":1,"json":"\\\\"'),
        Buffer.from([0xff]),
        Buffer.from('\\\\""}\\n'),
      ]));
      ${STAY}`,
    );
    const result = await run();
    expect(result.isErr() && result.error.reason).toBe("runtime");
  });

  test("has a value above the limit refused, whatever it counted itself", async () => {
    await useWorker(
      `console.log(JSON.stringify({ type: "started" })); console.log(JSON.stringify({ type: "returned", json: JSON.stringify("x".repeat(100_000)), ranMs: 1 })); ${STAY}`,
    );
    const result = await run();
    expect(result.isErr() && result.error.reason).toBe("return-too-large");
  });

  test("gives only its first answer", async () => {
    await useWorker(
      `${say({ type: "started" }, { type: "returned", json: "1", ranMs: 1 }, { type: "returned", json: "2", ranMs: 1 })}\n${STAY}`,
    );
    const result = await run();
    expect(result.map(({ value }) => value).unwrapOr("failed")).toBe(1);
  });

  for (const [what, message] of [
    ["waits", { type: "waiting" }],
    ["returns", { type: "returned", json: "1" }],
  ] as const) {
    test(`has spent its time once it says so, even when it ${what}`, async () => {
      const ranMs = DEFAULT_SANDBOX_LIMITS.maxDurationMs;
      await useWorker(
        `${say(
          { type: "started" },
          { type: "call", id: 1, name: "echo", input: "{}" },
          { ...message, ranMs },
        )}\n${STAY}`,
      );
      const result = await run({
        echo: { execute: async () => await Promise.resolve("ok") },
      });
      expect(result.isErr() && result.error.reason).toBe("timeout");
      expect(result.isErr() && result.error.message).toContain("maxDurationMs");
    });
  }

  test("is not charged while it reads an answer", async () => {
    // It takes far longer to read than the script's whole budget.
    await useWorker(
      `${say(
        { type: "started" },
        { type: "call", id: 1, name: "echo", input: "{}" },
        { type: "waiting", ranMs: 1 },
      )}
      for await (const chunk of Bun.stdin.stream()) {
        if (!new TextDecoder().decode(chunk).includes('"answer"')) continue;
        Bun.sleepSync(600);
        ${say({ type: "resumed" }, { type: "returned", json: "1", ranMs: 2 })}
      }`,
    );
    const result = await run(
      { echo: { execute: async () => await Promise.resolve("ok") } },
      { maxDurationMs: 100 },
    );
    expect(result.map(({ value }) => value).unwrapOr("failed")).toBe(1);
  });
});

test("a script process gets no variable and no open file of its parent", async () => {
  const listing = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  await using parentFile = await (
    await import("node:fs/promises")
  ).open(import.meta.path);
  await useWorker(`
    const { fstatSync, readdirSync } = require("node:fs");
    const files = readdirSync("${listing}").flatMap((fd) => {
      try { return [fstatSync(Number(fd)).ino]; } catch { return []; }
    });
    console.log(JSON.stringify({ type: "started" }));
    console.log(JSON.stringify({ type: "returned", json: JSON.stringify({ env: Object.keys(process.env), files }), ranMs: 1 }));
    ${STAY}
  `);
  const { ino } = await parentFile.stat();
  const { env, files } = v.parse(
    v.object({ env: v.array(v.string()), files: v.array(v.number()) }),
    (await run()).map(({ value }) => value).unwrapOr(null),
  );
  expect(env.filter((name) => !name.startsWith("BUN_FEATURE_FLAG_"))).toEqual([
    "PATH",
  ]);
  expect(files).not.toContain(ino);
});

test("a script process ends with its parent", async () => {
  // The parent opens the real worker the way the API does, gives it an endless
  // script, and is killed.
  await using parent = Bun.spawn(
    ["bun", path.join(import.meta.dir, "script-orphan.fixture.ts")],
    { env: { PATH: process.env["PATH"] }, stdout: "pipe", stderr: "inherit" },
  );
  let output = "";
  for await (const chunk of parent.stdout) {
    output += new TextDecoder().decode(chunk);
    if (output.includes("\n")) {
      break;
    }
  }
  const pid = Number(output.trim());
  expect((await readProcessRss(pid)).type).toBe("resident");
  parent.kill("SIGKILL");
  await parent.exited;
  // `waitFor` ends on any value but undefined, so "not yet" must be that.
  const { type } = await waitFor(
    async () => {
      const seen = await readProcessRss(pid);
      return seen.type === "exited" ? seen : undefined;
    },
    { description: "the script process to end" },
  );
  expect(type).toBe("exited");
});
