import { Result } from "better-result";
import { describe, expect, it } from "bun:test";
import * as v from "valibot";

import { sleep as ownerSleep } from "@stll/concurrency/sleep";

import { createToolFunction } from "@/api/handlers/chat/tools/execute/execute-tool-function";
import type { RunSandboxInput } from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox";
import {
  awaitSandboxAdmissionIdle,
  runSandbox as runSandboxInternal,
  SandboxAdmissionNotIdleError,
  strandSandboxHostWorkForTest,
  whenSandboxAdmissionQueued,
} from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox";
import {
  MAX_SANDBOX_LOG_ENTRIES,
  MAX_SANDBOX_LOG_ENTRY_LENGTH,
} from "@/api/handlers/chat/tools/execute/sandbox/sandbox-protocol";
import { registerSandboxTestHygiene } from "@/api/handlers/chat/tools/execute/sandbox/sandbox-test-hygiene";
import {
  SANDBOX_LOG_OVERFLOW_MARKER,
  type SandboxFunctionRegistry,
} from "@/api/handlers/chat/tools/execute/sandbox/script-process";
import { LIMITS } from "@/api/lib/limits";
import { readWorkPoolMetrics } from "@/api/lib/load/work-admission";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

registerSandboxTestHygiene();

type RunTestSandboxProps = Omit<RunSandboxInput, "concurrencyKey"> & {
  concurrencyKey?: string;
};

let sandboxConcurrencyKeyCounter = 0;

const nextSandboxConcurrencyKey = (): string => {
  sandboxConcurrencyKeyCounter += 1;
  return `test-user-${sandboxConcurrencyKeyCounter}`;
};

const runSandbox = async ({ concurrencyKey, ...props }: RunTestSandboxProps) =>
  await runSandboxInternal({
    ...props,
    concurrencyKey: concurrencyKey ?? nextSandboxConcurrencyKey(),
  });

type DeferredPromise = {
  promise: Promise<void>;
  reject: (reason?: unknown) => void;
  resolve: () => void;
};

const createDeferredPromise = (): DeferredPromise => {
  let deferredResolve!: DeferredPromise["resolve"];
  let deferredReject!: DeferredPromise["reject"];
  const promise = new Promise<void>((resolve, reject) => {
    deferredResolve = () => {
      resolve();
    };
    deferredReject = reject;
  });

  return {
    promise,
    reject: deferredReject,
    resolve: deferredResolve,
  };
};

type HoldGate = {
  registry: SandboxFunctionRegistry;
  startedLabels: string[];
  whenStarted: (label: string) => Promise<void>;
  release: (label: string) => void;
};

/**
 * A gated `read.hold({ label })` tool whose lifecycle the test controls through
 * explicit promises instead of wall-clock waits: `whenStarted(label)` resolves
 * once the host call for that label has begun (its run was admitted and reached
 * the host bridge) and `release(label)` lets it return. Every gate is created
 * upfront, so a release can never be lost to timing: even if it fires before
 * the host call starts, the call finds its gate already resolved. That ordering
 * hole (releasing a gate that did not exist yet, so the run hung to its
 * deadline) is exactly what sank the previous sleep-based versions on a loaded
 * CI runner.
 */
const createHoldGate = (labels: readonly string[]): HoldGate => {
  const startedGates = new Map(
    labels.map((label) => [label, createDeferredPromise()]),
  );
  const releaseGates = new Map(
    labels.map((label) => [label, createDeferredPromise()]),
  );
  const startedLabels: string[] = [];

  const gateFor = (
    gates: Map<string, DeferredPromise>,
    label: string,
  ): DeferredPromise => {
    const gate = gates.get(label);
    if (!gate) {
      throw new Error(`No hold gate was created for label: ${label}`);
    }
    return gate;
  };

  const hold = createToolFunction(
    {
      name: "hold",
      input: v.strictObject({ label: v.string() }),
      output: v.strictObject({ label: v.string() }),
      schema: v.any(),
    },
    async function* (input) {
      startedLabels.push(input.label);
      gateFor(startedGates, input.label).resolve();
      await gateFor(releaseGates, input.label).promise;
      return Result.ok({ label: input.label });
    },
  );

  return {
    registry: { hold },
    startedLabels,
    whenStarted: async (label) => await gateFor(startedGates, label).promise,
    release: (label) => {
      gateFor(releaseGates, label).resolve();
    },
  };
};

const echo = createToolFunction(
  {
    name: "echo",
    input: v.strictObject({ value: v.string() }),
    output: v.strictObject({ value: v.string() }),
    schema: v.any(),
  },
  async function* (input) {
    return Result.ok({ value: input.value });
  },
);

const add = createToolFunction(
  {
    name: "add",
    input: v.strictObject({
      a: v.number(),
      b: v.number(),
    }),
    output: v.strictObject({ sum: v.number() }),
    schema: v.any(),
  },
  async function* (input) {
    return Result.ok({ sum: input.a + input.b });
  },
);

const slow = createToolFunction(
  {
    name: "slow",
    input: v.strictObject({ ms: v.number() }),
    output: v.strictObject({ done: v.boolean() }),
    schema: v.any(),
  },
  async function* (input) {
    await ownerSleep(input.ms);
    return Result.ok({ done: true });
  },
);

const noop = createToolFunction(
  {
    name: "noop",
    input: v.strictObject({}),
    output: v.undefined(),
    schema: v.any(),
  },
  async function* () {
    return Result.ok(undefined);
  },
);

const baseRegistry: SandboxFunctionRegistry = {
  echo,
  add,
  noop,
  slow,
};

describe("runSandbox", () => {
  it("returns the value the program returned", async () => {
    const result = await runSandbox({
      source: `return 1 + 2;`,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe(3);
    }
  });

  it("round-trips a host call through the bridge", async () => {
    const result = await runSandbox({
      source: `
        const r = await read.echo({ value: "ada" });
        return r.value;
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("ada");
      expect(result.value.hostCalls).toBe(1);
    }
  });

  it("supports multiple sequential awaits", async () => {
    const result = await runSandbox({
      source: `
        const a = await read.add({ a: 1, b: 2 });
        const b = await read.add({ a: a.sum, b: 3 });
        return b.sum;
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe(6);
      expect(result.value.hostCalls).toBe(2);
    }
  });

  it("waits for a slow host call after several fast ones in a loop (pending host work must drop completed calls)", async () => {
    const result = await runSandbox({
      source: `
        for (let i = 0; i < 3; i++) {
          await read.echo({ value: String(i) });
        }
        return await read.slow({ ms: 40 });
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toEqual({ done: true });
      expect(result.value.hostCalls).toBe(4);
    }
  });

  it("resolves when the program returns a read promise without await (async return chaining)", async () => {
    const result = await runSandbox({
      source: `return read.slow({ ms: 40 });`,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toEqual({ done: true });
      expect(result.value.hostCalls).toBe(1);
    }
  });

  it("lets try/catch handle a rejecting read call when using return await", async () => {
    const result = await runSandbox({
      source: `
        try {
          return await read.echo({ value: 123 });
        } catch (err) {
          return "caught";
        }
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("caught");
      expect(result.value.hostCalls).toBe(1);
    }
  });

  it("does not run try/catch when returning a rejecting read promise without await", async () => {
    const result = await runSandbox({
      source: `
        try {
          return read.echo({ value: 123 });
        } catch (err) {
          return "caught";
        }
      `,
      registry: baseRegistry,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("runtime");
    }
  });

  it("trips the host-call cap", async () => {
    const result = await runSandbox({
      source: `
        for (let i = 0; i < 100; i++) {
          await read.echo({ value: "x" });
        }
        return "done";
      `,
      registry: baseRegistry,
      limits: { maxHostCalls: 3 },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("host-call-limit");
    }
  });

  it("aborts an infinite loop on wall-clock timeout", async () => {
    const result = await runSandbox({
      source: `while (true) {}`,
      registry: baseRegistry,
      limits: { maxDurationMs: 200 },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
    }
  });

  it("stops a script awaiting a never-settling promise without holding the loop to its deadline", async () => {
    // The VM drains no jobs and no host work is outstanding, so the result
    // promise can never settle: the run must end on that fact rather than
    // pumping the event loop until `maxDurationMs`. The stalled-error identity
    // distinguishes that state transition from the deadline's timeout error.
    const result = await runSandbox({
      source: `await new Promise(() => {}); return "unreachable";`,
      registry: baseRegistry,
      limits: { maxDurationMs: 10_000 },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
      expect(result.error.message).toBe(
        "Sandbox execution stalled: the script awaits a promise that can never settle.",
      );
    }
  });

  it("times out at the total ceiling instead of waiting for unfinished host work", async () => {
    // The host call blocks on a gate the test releases only AFTER the run has
    // returned, so the run terminating with `timeout` at all proves the total
    // ceiling governs, not the host call's duration. No elapsed-time bound:
    // wall-clock assertions are exactly what flakes on a loaded runner.
    const gate = createHoldGate(["slow-host"]);
    const result = await runSandbox({
      source: `await read.hold({ label: "slow-host" }); return "ok";`,
      registry: gate.registry,
      limits: { maxTotalDurationMs: 250 },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
    }

    // Settle the orphaned host call so the afterEach drain stays instant.
    gate.release("slow-host");
  });

  it("does not count host-call time against maxDurationMs", async () => {
    // The tool's 3s is not the script's time: the script budget is suspended
    // for the awaited call and resumed when it settles, so a budget a third of
    // the call's duration still admits the run.
    const result = await runSandbox({
      source: `return await read.slow({ ms: 3000 });`,
      registry: baseRegistry,
      limits: { maxDurationMs: 1000 },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toEqual({ done: true });
    }
  });

  it("charges the script's own work against maxDurationMs", async () => {
    // A 1500ms busy loop against a 1000ms script budget. No host call is
    // involved, so nothing suspends the budget: the run ends once it is spent,
    // and the message names the limit that did it.
    const result = await runSandbox({
      source: `
        const until = Date.now() + 1500;
        while (Date.now() < until) {}
        return "spun";
      `,
      registry: baseRegistry,
      limits: { maxDurationMs: 1000 },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
      expect(result.error.message).toContain("maxDurationMs");
    }
  });

  it("charges a busy loop that spins beside an unawaited host call", async () => {
    // Starting a host call and discarding its promise must not buy script
    // time: only the interval the host loop spends parked on host work is
    // suspended, and no guest code runs during it.
    const result = await runSandbox({
      source: `
        read.slow({ ms: 3000 });
        const until = Date.now() + 2000;
        while (Date.now() < until) {}
        return "spun";
      `,
      registry: baseRegistry,
      limits: { maxDurationMs: 500, maxTotalDurationMs: 30_000 },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
      expect(result.error.message).toContain("maxDurationMs");
    }
  });

  it("stops host calls that together outlast maxTotalDurationMs", async () => {
    // Each call is well inside the script budget and the host-call cap; only
    // the hard ceiling can end this run, and it says so.
    const result = await runSandbox({
      source: `
        await read.slow({ ms: 400 });
        await read.slow({ ms: 400 });
        return "done";
      `,
      registry: baseRegistry,
      limits: { maxDurationMs: 10_000, maxTotalDurationMs: 500 },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
      expect(result.error.message).toContain("maxTotalDurationMs");
    }
  });

  it("aborts an exponential allocation on memory limit", async () => {
    const result = await runSandbox({
      source: `
        let s = "a";
        for (let i = 0; i < 40; i++) s += s;
        return s.length;
      `,
      registry: baseRegistry,
      limits: { maxMemoryBytes: 1024 * 1024 },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(["memory", "runtime"]).toContain(result.error.reason);
    }
  });

  it("rejects deep recursion when the stack limit is small", async () => {
    const result = await runSandbox({
      source: `
        function f(n) {
          if (n <= 0) return 0;
          return 1 + f(n - 1);
        }
        return f(200000);
      `,
      registry: baseRegistry,
      limits: {
        maxStackBytes: 32 * 1024,
        maxDurationMs: 5000,
      },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("runtime");
      expect(result.error.message.toLowerCase()).toContain("stack");
    }
  });

  it("reports every kind of deep nesting at the default limits", async () => {
    const gate = createHoldGate(["beside"]);
    const beside = runSandbox({
      source: `
        const kept = Array.from({ length: 2000 }, (_, i) => "v" + i);
        await read.hold({ label: "beside" });
        return kept.every((value, i) => value === "v" + i);
      `,
      registry: gate.registry,
    });
    await gate.whenStarted("beside");

    for (const source of [
      `const f = () => 1 + f(); return f();`,
      `const f = () => Reflect.apply(f, null, []); return f();`,
      `return JSON.parse("[".repeat(200000) + "]".repeat(200000)).length;`,
      `let a = []; for (let i = 0; i < 200000; i++) a = [a]; return JSON.stringify(a).length;`,
      `let a = []; for (let i = 0; i < 200000; i++) a = [a]; return a;`,
      `return (0, eval)("[".repeat(100000) + "]".repeat(100000)).length;`,
    ]) {
      const overflow = await runSandbox({ source, registry: baseRegistry });
      expect([source, overflow.isOk() ? "ok" : overflow.error.reason]).toEqual([
        source,
        expect.stringMatching(/^(?:runtime|non-serialisable-return)$/u),
      ]);
    }

    const later = await runSandbox({
      source: `const f = (n) => n === 0 ? 0 : 1 + f(n - 1); return f(1000);`,
      registry: baseRegistry,
    });
    gate.release("beside");

    expect(later.map(({ value }) => value).unwrapOr("failed")).toBe(1000);
    expect((await beside).map(({ value }) => value).unwrapOr("failed")).toBe(
      true,
    );
  });

  it("gives each overlapping host call its own result, whatever order they settle in", async () => {
    const gate = createHoldGate(["a", "b", "c"]);
    const run = runSandbox({
      source: `
        const settled = [];
        const held = await Promise.all(["a", "b", "c"].map(async (label) => {
          const result = await read.hold({ label });
          settled.push(result.label);
          return result.label;
        }));
        return { held, settled };
      `,
      registry: gate.registry,
    });
    await Promise.all(["a", "b", "c"].map(gate.whenStarted));

    for (const label of ["c", "a", "b"]) {
      gate.release(label);
    }

    const result = await run;
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toEqual({
        held: ["a", "b", "c"],
        settled: ["c", "a", "b"],
      });
      expect(result.value.hostCalls).toBe(3);
    }
  });

  it("keeps later runs working after a memory limit failure", async () => {
    const first = await runSandbox({
      source: `return "x".repeat(8 * 1024 * 1024);`,
      registry: baseRegistry,
      limits: { maxMemoryBytes: 1024 * 1024 },
    });
    const second = await runSandbox({
      source: `return 42;`,
      registry: baseRegistry,
    });

    expect(Result.isError(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
    if (Result.isError(first)) {
      expect(first.error.reason).toBe("memory");
    }
    if (Result.isOk(second)) {
      expect(second.value.value).toBe(42);
      expect(second.value.hostCalls).toBe(0);
    }
  });

  it("hides fetch, process, require, and import on globalThis", async () => {
    // Bun's transpiler constant-folds bare \`typeof require\` to "function";
    // probe \`globalThis.require\` instead, which reflects the real runtime.
    const result = await runSandbox({
      source: `
        return {
          fetch: typeof globalThis.fetch,
          process: typeof globalThis.process,
          require: typeof globalThis.require,
          xhr: typeof globalThis.XMLHttpRequest,
        };
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toEqual({
        fetch: "undefined",
        process: "undefined",
        require: "undefined",
        xhr: "undefined",
      });
    }
  });

  it("rejects source containing a require() call before transpile", async () => {
    const result = await runSandbox({
      source: `const fs = require("fs"); return fs;`,
      registry: baseRegistry,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("forbidden-syntax");
      // Pre-execution failures never carry logs: nothing has run yet.
      expect(result.error.logs).toBeUndefined();
    }
  });

  it("rejects calls to unknown registry functions", async () => {
    const result = await runSandbox({
      source: `
        try {
          await read.doesNotExist({});
          return "no-throw";
        } catch (err) {
          return "threw: " + (err && err.message ? err.message : String(err));
        }
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(String(result.value.value)).toContain("threw:");
      expect(String(result.value.value)).toContain("doesNotExist");
    }
  });

  it("surfaces validation errors as catchable rejections in the sandbox", async () => {
    const result = await runSandbox({
      source: `
        try {
          // value should be string, but we pass a number
          await read.echo({ value: 123 });
          return "no-throw";
        } catch (err) {
          return "caught";
        }
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("caught");
    }
  });

  it("captures console output with level prefixes on success", async () => {
    const result = await runSandbox({
      source: `
        console.log("hi", { a: 1 }, [2, 3]);
        console.warn("warn");
        console.error("err");
        console.info("info");
        console.debug("debug");
        return "ok";
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("ok");
      expect(result.value.logs).toEqual([
        'hi {"a":1} [2,3]',
        "WARN: warn",
        "ERROR: err",
        "INFO: info",
        "DEBUG: debug",
      ]);
    }
  });

  it("returns logs captured before a runtime failure", async () => {
    const result = await runSandbox({
      source: `
        const doc = await read.echo({ value: "doc-1" });
        console.log("found", doc.value);
        throw new Error("boom");
      `,
      registry: baseRegistry,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("runtime");
      expect(result.error.logs).toEqual(["found doc-1"]);
    }
  });

  it("returns logs captured before a wall-clock timeout", async () => {
    const result = await runSandbox({
      source: `
        console.log("before-spin");
        while (true) {}
      `,
      registry: baseRegistry,
      limits: { maxDurationMs: 200 },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
      expect(result.error.logs).toEqual(["before-spin"]);
    }
  });

  it("caps captured log entries and marks the overflow", async () => {
    const result = await runSandbox({
      source: `
        for (let i = 0; i < ${MAX_SANDBOX_LOG_ENTRIES + 50}; i++) {
          console.log("line " + i);
        }
        throw new Error("boom");
      `,
      registry: baseRegistry,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      const logs = result.error.logs ?? [];
      expect(logs).toHaveLength(MAX_SANDBOX_LOG_ENTRIES + 1);
      expect(logs.at(-1)).toBe(SANDBOX_LOG_OVERFLOW_MARKER);
      expect(logs.at(0)).toBe("line 0");
    }
  });

  it("truncates a single oversized log entry", async () => {
    const result = await runSandbox({
      source: `
        console.log("y".repeat(${MAX_SANDBOX_LOG_ENTRY_LENGTH * 3}));
        return "ok";
      `,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      const entry = result.value.logs.at(0) ?? "";
      expect(entry.startsWith("yyy")).toBe(true);
      expect(entry.length).toBeLessThan(MAX_SANDBOX_LOG_ENTRY_LENGTH + 50);
    }
  });

  it("rejects a return value larger than maxReturnBytes", async () => {
    const result = await runSandbox({
      source: `
        let s = "x";
        while (s.length < 5000) s += s;
        return s;
      `,
      registry: baseRegistry,
      limits: { maxReturnBytes: 1024 },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("return-too-large");
    }
  });

  it("counts multibyte return values in UTF-8 bytes", async () => {
    const result = await runSandbox({
      source: `return "ą".repeat(700);`,
      registry: baseRegistry,
      limits: { maxReturnBytes: 1024 },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("return-too-large");
    }
  });

  it("round-trips undefined from host functions", async () => {
    const result = await runSandbox({
      source: `return await read.noop({});`,
      registry: baseRegistry,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBeUndefined();
      expect(result.value.hostCalls).toBe(1);
    }
  });

  it("does not treat read as a thenable during promise resolution", async () => {
    const result = await runSandbox({
      source: `
        await Promise.resolve(read);
        return "resolved";
      `,
      registry: baseRegistry,
      limits: { maxDurationMs: 1000 },
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("resolved");
      expect(result.value.hostCalls).toBe(0);
    }
  });

  it("counts host calls per execution and does not share state across runs", async () => {
    const first = await runSandbox({
      source: `await read.echo({ value: "a" }); return "ok";`,
      registry: baseRegistry,
    });
    const second = await runSandbox({
      source: `return "ok";`,
      registry: baseRegistry,
    });
    expect(Result.isOk(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
    if (Result.isOk(first)) {
      expect(first.value.hostCalls).toBe(1);
    }
    if (Result.isOk(second)) {
      expect(second.value.hostCalls).toBe(0);
    }
  });

  it("executes repeated runs in separate global contexts", async () => {
    const source = `
      globalThis.counter = (globalThis.counter ?? 0) + 1;
      return globalThis.counter;
    `;
    const first = await runSandbox({
      source,
      registry: baseRegistry,
    });
    const second = await runSandbox({
      source,
      registry: baseRegistry,
    });

    expect(Result.isOk(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
    if (Result.isOk(first)) {
      expect(first.value.value).toBe(1);
    }
    if (Result.isOk(second)) {
      expect(second.value.value).toBe(1);
    }
  });

  it("isolates parallel runs even when they mutate the same global name", async () => {
    const [left, right] = await Promise.all([
      runSandbox({
        source: `
          globalThis.token = "left";
          await read.slow({ ms: 50 });
          return globalThis.token;
        `,
        registry: baseRegistry,
      }),
      runSandbox({
        source: `
          globalThis.token = "right";
          await read.slow({ ms: 50 });
          return globalThis.token;
        `,
        registry: baseRegistry,
      }),
    ]);

    expect(Result.isOk(left)).toBe(true);
    expect(Result.isOk(right)).toBe(true);
    if (Result.isOk(left)) {
      expect(left.value.value).toBe("left");
      expect(left.value.hostCalls).toBe(1);
    }
    if (Result.isOk(right)) {
      expect(right.value.value).toBe("right");
      expect(right.value.hostCalls).toBe(1);
    }
  });

  it("serializes runs for the same concurrency key", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    const gate = createHoldGate(["first", "second"]);

    const firstPromise = runSandbox({
      source: `return await read.hold({ label: "first" });`,
      registry: gate.registry,
      concurrencyKey,
    });
    await gate.whenStarted("first");

    const secondPromise = runSandbox({
      source: `return await read.hold({ label: "second" });`,
      registry: gate.registry,
      concurrencyKey,
    });

    // Once the second run is visibly parked in the admission queue, it was
    // definitively denied a slot while the first still holds the per-key slot.
    await whenSandboxAdmissionQueued(concurrencyKey);
    expect(gate.startedLabels).toEqual(["first"]);

    gate.release("first");
    await gate.whenStarted("second");
    expect(gate.startedLabels).toEqual(["first", "second"]);
    gate.release("second");

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(Result.isOk(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
  });

  it("allows different concurrency keys to run concurrently up to the global cap", async () => {
    const concurrencyKeyPrefix = nextSandboxConcurrencyKey();
    const labels = ["a", "b"];
    const gate = createHoldGate(labels);

    const promises = labels.map(
      async (label) =>
        await runSandbox({
          source: `return await read.hold({ label: "${label}" });`,
          registry: gate.registry,
          concurrencyKey: `${concurrencyKeyPrefix}-${label}`,
        }),
    );

    // Both host calls start while every release gate is still closed, so the
    // two runs are provably in flight at the same time.
    await Promise.all(labels.map(async (label) => gate.whenStarted(label)));
    expect(new Set(gate.startedLabels)).toEqual(new Set(labels));

    for (const label of labels) {
      gate.release(label);
    }

    const results = await Promise.all(promises);
    expect(results.every(Result.isOk)).toBe(true);
  });

  it("queues a third distinct key until a global slot opens", async () => {
    const concurrencyKeyPrefix = nextSandboxConcurrencyKey();
    const labels = ["a", "b", "c"];
    const gate = createHoldGate(labels);

    // Runs ask for a slot in call order, so with the global cap at 2 exactly
    // a and b are admitted and c is queued.
    const promises = labels.map(
      async (label) =>
        await runSandbox({
          source: `return await read.hold({ label: "${label}" });`,
          registry: gate.registry,
          concurrencyKey: `${concurrencyKeyPrefix}-${label}`,
        }),
    );

    const admitted = ["a", "b"];
    await Promise.all(admitted.map(async (label) => gate.whenStarted(label)));
    // c being visibly parked in the queue proves it was denied a slot while
    // both admitted runs are still holding theirs, waiting for a host call.
    await whenSandboxAdmissionQueued(`${concurrencyKeyPrefix}-c`);
    expect(new Set(gate.startedLabels)).toEqual(new Set(admitted));
    expect(gate.startedLabels).not.toContain("c");

    gate.release("a");
    await gate.whenStarted("c");
    expect(gate.startedLabels).toContain("c");

    for (const label of ["b", "c"]) {
      gate.release(label);
    }

    const results = await Promise.all(promises);
    expect(results.every(Result.isOk)).toBe(true);
  });

  it("answers busy when a user's queue is full, and runs what waited", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    const gate = createHoldGate(["first"]);
    const first = runSandbox({
      source: `return await read.hold({ label: "first" });`,
      registry: gate.registry,
      concurrencyKey,
    });
    await gate.whenStarted("first");

    const ran: unknown[] = [];
    const waiting = Array.from(
      { length: LIMITS.chatScriptMaxWaitersPerUser },
      async (_, index) =>
        await runSandbox({
          source: `await read.mark({ index: ${index} }); return ${index};`,
          registry: {
            mark: {
              execute: async ({ input }) => {
                ran.push(input);
                await Promise.resolve();
              },
            },
          },
          concurrencyKey,
        }),
    );
    const refused = await runSandbox({
      source: `return "never runs";`,
      registry: baseRegistry,
      concurrencyKey,
    });
    expect(refused.isErr() && refused.error.reason).toBe("busy");
    expect(refused.isErr() && refused.error.message).toContain("again");

    gate.release("first");
    expect((await first).isOk()).toBe(true);
    const values = (await Promise.all(waiting)).map((result) =>
      result.map(({ value }) => value).unwrapOr("failed"),
    );
    expect(values).toEqual(waiting.map((_, index) => index));
    expect(ran).toEqual(waiting.map((_, index) => ({ index })));
  });

  it("stops a running script and frees its slot when its caller aborts", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    const gate = createHoldGate(["looping"]);
    const caller = new AbortController();
    const stopped = runSandbox({
      source: `read.hold({ label: "looping" }); while (true) {}`,
      registry: gate.registry,
      concurrencyKey,
      signal: caller.signal,
      limits: { maxDurationMs: 60_000 },
    });
    await gate.whenStarted("looping");
    const next = runSandbox({
      source: `return "next";`,
      registry: baseRegistry,
      concurrencyKey,
    });
    await whenSandboxAdmissionQueued(concurrencyKey);

    caller.abort();
    const result = await stopped;
    expect(result.isErr() && result.error.reason).toBe("cancelled");
    expect((await next).map(({ value }) => value).unwrapOr("failed")).toBe(
      "next",
    );
    gate.release("looping");
  });

  it("gives up a queued script when its caller aborts", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    const gate = createHoldGate(["first"]);
    const caller = new AbortController();
    const first = runSandbox({
      source: `return await read.hold({ label: "first" });`,
      registry: gate.registry,
      concurrencyKey,
    });
    await gate.whenStarted("first");
    const queued = runSandbox({
      source: `return "never runs";`,
      registry: baseRegistry,
      concurrencyKey,
      signal: caller.signal,
    });
    await whenSandboxAdmissionQueued(concurrencyKey);

    caller.abort();
    const result = await queued;
    expect(result.isErr() && result.error.reason).toBe("cancelled");
    gate.release("first");
    expect((await first).isOk()).toBe(true);
  });

  it("counts the wait for the user's slot and for the process's as one", async () => {
    const gate = createHoldGate(["mine", "other", "third"]);
    const hold = async (label: string, concurrencyKey: string) =>
      await runSandbox({
        concurrencyKey,
        source: `return (await read.hold({ label: "${label}" })) !== null;`,
        registry: gate.registry,
      });
    const mine = hold("mine", "waits-twice");
    const other = hold("other", "other");
    await gate.whenStarted("mine");
    await gate.whenStarted("other");
    const third = hold("third", "third");
    await whenSandboxAdmissionQueued("third");

    const refused: string[] = [];
    const wait = async (concurrencyKey: string, maxQueueWaitMs: number) => {
      const result = await runSandbox({
        concurrencyKey,
        source: "return 1;",
        registry: baseRegistry,
        limits: { maxQueueWaitMs },
      });
      refused.push(concurrencyKey);
      return result.isErr() && result.error.reason;
    };
    const waitsTwice = wait("waits-twice", 3500);
    // Its user's slot stays taken, so its refusal says that 1500 ms are over.
    const waitsForUser = await wait("other", 1500);
    const refusedBefore = readWorkPoolMetrics()["chat-script"].refusedBusy;
    // The third user takes the slot this frees, so the first wait goes on in
    // the process's queue with 2000 ms left. The late one has 2750 ms: it ends
    // last, unless the first got its 3500 ms again.
    gate.release("mine");
    const waitsLate = wait("waits-late", 2750);
    const reasons = await Promise.all([waitsTwice, waitsLate]);
    const refusedInPool =
      readWorkPoolMetrics()["chat-script"].refusedBusy - refusedBefore;
    // Released before the assertions, so a failure leaves no slot held.
    await gate.whenStarted("third");
    gate.release("other");
    gate.release("third");
    expect([waitsForUser, ...reasons]).toEqual(["busy", "busy", "busy"]);
    expect(refused).toEqual(["other", "waits-twice", "waits-late"]);
    // Operators see both as a lack of capacity, not as cancelled scripts.
    expect(refusedInPool).toBe(2);
    for (const held of [mine, other, third]) {
      expect((await held).isOk()).toBe(true);
    }
  });

  it("serves another user while a script is busy", async () => {
    const gate = createHoldGate(["busy"]);
    const caller = new AbortController();
    const busy = runSandbox({
      // The call is on its way before the loop starts, and nothing waits for
      // its answer: once it arrives, the loop is what runs.
      source: `read.hold({ label: "busy" }); while (true) {}`,
      registry: gate.registry,
      signal: caller.signal,
      limits: { maxDurationMs: 60_000 },
    });
    await gate.whenStarted("busy");

    const other = await runSandbox({
      source: `const until = Date.now() + 200; while (Date.now() < until) {} return 21;`,
      registry: baseRegistry,
    });
    gate.release("busy");
    expect(other.map(({ value }) => value).unwrapOr("failed")).toBe(21);

    // Still busy: the abort is what ends it.
    caller.abort();
    const result = await busy;
    expect(result.isErr() && result.error.reason).toBe("cancelled");
  });

  it("charges a host call that blocks the caller to the total, not to the script", async () => {
    const registry: SandboxFunctionRegistry = {
      block: {
        execute: async () => {
          // Holds the whole thread, as a long synchronous step would.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
          return await Promise.resolve("done");
        },
      },
    };
    const waited = await runSandbox({
      source: `return await read.block({});`,
      registry,
      limits: { maxDurationMs: 300 },
    });
    expect(waited.map(({ value }) => value).unwrapOr("failed")).toBe("done");

    // Its end is there first, but only read once the total is over.
    for (const end of [`return "too late";`, `throw new Error("too late");`]) {
      const late = await runSandbox({
        source: `read.block({}); ${end}`,
        registry,
        limits: { maxTotalDurationMs: 500 },
      });
      expect(late.isErr() && late.error.message).toContain(
        "maxTotalDurationMs",
      );
    }
  });

  it("calls no function whose name only begins like the one asked for", async () => {
    const name = "a".repeat(256);
    const result = await runSandbox({
      source: `try { return await read["a".repeat(257)]({}); } catch (error) { return error.name; }`,
      registry: {
        [name]: { execute: async () => await Promise.resolve("wrong") },
      },
    });
    expect(result.map(({ value }) => value).unwrapOr("failed")).toBe(
      "SandboxUnknownFunction",
    );
  });

  it("carries any text between the script and the host unchanged", async () => {
    // Pipes hand over chunks of any size. The text spans many of them, and the
    // three paddings put every boundary at each place in a 3-byte character.
    for (const padding of ["", "a", "aa"]) {
      const heard: unknown[] = [];
      const result = await runSandbox({
        source: String.raw`
          const sent = {
            emoji: "😀",
            lone: "\ud800",
            text: "${padding}" + "€".repeat(300_000),
          };
          const back = await read.echo(sent);
          console.log("😀 žluťoučký kůň");
          console.log("lone \ud800 end");
          console.log("😀".repeat(1_500));
          return {
            same: JSON.stringify(back) === JSON.stringify(sent),
            emoji: back.emoji,
            lone: back.lone,
            text: back.text.slice(0, 20_000),
          };
        `,
        registry: {
          echo: {
            execute: async ({ input }) => {
              heard.push(input);
              return await Promise.resolve(input);
            },
          },
        },
      });
      const text = `${padding}${"€".repeat(300_000)}`;
      expect(result.isErr() ? result.error.message : "ran").toBe("ran");
      expect(
        Bun.deepEquals(heard, [{ emoji: "😀", lone: "\ud800", text }]),
      ).toBe(true);
      expect(result.map(({ value }) => value).unwrapOr("failed")).toEqual({
        same: true,
        emoji: "😀",
        lone: "\ud800",
        text: text.slice(0, 20_000),
      });
      const logs = result.map((run) => run.logs).unwrapOr([]);
      expect(logs).toHaveLength(3);
      expect(logs.at(0)).toBe("😀 žluťoučký kůň");
      // The engine hands a lone surrogate to the console as replacements.
      expect(logs.at(1)).toMatch(/^lone \uFFFD+ end$/u);
      expect(logs.at(2)).toBe(`${"😀".repeat(1000)}… [truncated]`);
    }
  });

  it("answers a host call that throws a value without a text", async () => {
    const thrown = AbortSignal.abort(Object.create(null));
    const result = await runSandbox({
      source: `try { await read.fail({}); return "no error"; } catch (error) { return error.message; }`,
      registry: {
        fail: {
          execute: async () => {
            thrown.throwIfAborted();
            return await Promise.resolve("no error");
          },
        },
      },
    });
    expect(result.map(({ value }) => value).unwrapOr("failed")).toBe(
      "The call failed.",
    );
  });

  it("keeps no answer the script has let go", async () => {
    const result = await runSandbox({
      source: `
        let length = 0;
        for (let i = 0; i < 40; i += 1) length += (await read.large({})).length;
        return length;
      `,
      registry: {
        large: {
          execute: async () => await Promise.resolve("x".repeat(1_000_000)),
        },
      },
      limits: { maxMemoryBytes: 16 * 1024 * 1024 },
    });
    expect(result.map(({ value }) => value).unwrapOr("failed")).toBe(
      40_000_000,
    );
  });

  it("counts a call whose input is too long", async () => {
    const source = `
      const seen = [];
      for (let i = 0; i < 3; i += 1) {
        try { await read.echo({ value: "x".repeat(2_000_000) }); }
        catch (error) { seen.push(error.message); }
      }
      return seen;
    `;
    const answered = await runSandbox({ source, registry: baseRegistry });
    expect(answered.map(({ hostCalls }) => hostCalls).unwrapOr(-1)).toBe(3);
    const seen = v.parse(
      v.array(v.string()),
      answered.map(({ value }) => value).unwrapOr("failed"),
    );
    expect(seen).toHaveLength(3);
    for (const message of seen) {
      expect(message).toContain("longer than");
    }
    const limited = await runSandbox({
      source,
      registry: baseRegistry,
      limits: { maxHostCalls: 2 },
    });
    expect(limited.isErr() && limited.error.reason).toBe("host-call-limit");
  });

  it("starts nothing for a caller that is already gone", async () => {
    // The idle check after each test also finds a user left behind.
    const result = await runSandbox({
      source: `return 1;`,
      registry: baseRegistry,
      signal: AbortSignal.abort(),
    });
    expect(result.isErr() && result.error.reason).toBe("cancelled");
  });

  // timeout: fills the whole memory limit three times over.
  it("holds the default memory limit", async () => {
    for (const source of [
      `const kept = []; for (;;) kept.push(new ArrayBuffer(65536));`,
      `const kept = []; for (;;) kept.push(new Map([[1, { a: 1 }]]));`,
      `const kept = []; for (;;) kept.push("x".repeat(1000) + kept.length);`,
    ]) {
      const result = await runSandbox({
        source,
        registry: baseRegistry,
        limits: { maxDurationMs: 60_000 },
      });
      expect([source, result.isErr() && result.error.reason]).toEqual([
        source,
        "memory",
      ]);
    }
  }, 60_000);

  it("does not count queue wait time against maxDurationMs", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    const gate = createHoldGate(["first"]);

    // The first run's deadline must comfortably outlast the queued interval
    // below plus any load-induced slack; only the second run's budget is under
    // test.
    const firstPromise = runSandbox({
      source: `return await read.hold({ label: "first" });`,
      registry: gate.registry,
      concurrencyKey,
      limits: { maxDurationMs: 12_000 },
    });
    await gate.whenStarted("first");

    const secondBudgetMs = 2000;
    const secondPromise = runSandbox({
      source: `return 42;`,
      registry: gate.registry,
      concurrencyKey,
      limits: { maxDurationMs: secondBudgetMs },
    });
    await whenSandboxAdmissionQueued(concurrencyKey);

    // Another user's run spends the same budget to its end, so the second has
    // been queued for longer than its own by then.
    const spent = await runSandbox({
      source: `while (true) {}`,
      registry: baseRegistry,
      limits: { maxDurationMs: secondBudgetMs },
    });
    expect(spent.isErr() && spent.error.reason).toBe("timeout");
    gate.release("first");

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(Result.isOk(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
    if (Result.isOk(second)) {
      expect(second.value.value).toBe(42);
    }
  });

  it("releases keyed and global slots after a timeout", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    // Admission waiters are pushed synchronously in call order: the first run
    // takes the per-key slot and the second queues behind it, no spacing sleep
    // needed. The second run can only succeed if the first's timeout released
    // both the keyed and the global slot.
    const firstPromise = runSandbox({
      source: `await read.slow({ ms: 150 }); return "late";`,
      registry: baseRegistry,
      concurrencyKey,
      limits: { maxTotalDurationMs: 50 },
    });
    const secondPromise = runSandbox({
      source: `return 42;`,
      registry: baseRegistry,
      concurrencyKey,
    });

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(Result.isError(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
    if (Result.isError(first)) {
      expect(first.error.reason).toBe("timeout");
    }
    if (Result.isOk(second)) {
      expect(second.value.value).toBe(42);
    }
  });

  it("releases keyed and global slots after a runtime failure", async () => {
    const concurrencyKey = nextSandboxConcurrencyKey();
    const gate = createHoldGate(["first"]);

    const firstPromise = runSandbox({
      source: `
        await read.hold({ label: "first" });
        throw new Error("boom");
      `,
      registry: gate.registry,
      concurrencyKey,
    });
    await gate.whenStarted("first");

    const secondPromise = runSandbox({
      source: `return 42;`,
      registry: gate.registry,
      concurrencyKey,
    });

    gate.release("first");

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(Result.isError(first)).toBe(true);
    expect(Result.isOk(second)).toBe(true);
    if (Result.isError(first)) {
      expect(first.error.reason).toBe("runtime");
    }
    if (Result.isOk(second)) {
      expect(second.value.value).toBe(42);
    }
  });

  it("does not leak prototype pollution between runs", async () => {
    const polluted = await runSandbox({
      source: `
        Array.prototype.pwned = "yes";
        return [].pwned;
      `,
      registry: baseRegistry,
    });
    const clean = await runSandbox({
      source: `return [].pwned === undefined ? "clean" : [].pwned;`,
      registry: baseRegistry,
    });

    expect(Result.isOk(polluted)).toBe(true);
    expect(Result.isOk(clean)).toBe(true);
    if (Result.isOk(polluted)) {
      expect(polluted.value.value).toBe("yes");
    }
    if (Result.isOk(clean)) {
      expect(clean.value.value).toBe("clean");
    }
  });

  it("keeps healthy parallel runs working while another run times out", async () => {
    const [timedOut, healthy] = await Promise.all([
      runSandbox({
        source: `await read.slow({ ms: 300 }); return "late";`,
        registry: baseRegistry,
        limits: { maxTotalDurationMs: 50 },
      }),
      runSandbox({
        source: `const r = await read.echo({ value: "healthy" }); return r.value;`,
        registry: baseRegistry,
      }),
    ]);

    expect(Result.isError(timedOut)).toBe(true);
    expect(Result.isOk(healthy)).toBe(true);
    if (Result.isError(timedOut)) {
      expect(timedOut.error.reason).toBe("timeout");
    }
    if (Result.isOk(healthy)) {
      expect(healthy.value.value).toBe("healthy");
      expect(healthy.value.hostCalls).toBe(1);
    }
  });

  it("keeps later runs clean after a timed out host call finishes in the background", async () => {
    const timedOut = await runSandbox({
      source: `await read.slow({ ms: 300 }); return "late";`,
      registry: baseRegistry,
      limits: { maxTotalDurationMs: 50 },
    });
    const clean = await runSandbox({
      source: `return typeof globalThis.afterTimeoutLeak === "undefined" ? "clean" : globalThis.afterTimeoutLeak;`,
      registry: baseRegistry,
    });

    expect(Result.isError(timedOut)).toBe(true);
    expect(Result.isOk(clean)).toBe(true);
    if (Result.isError(timedOut)) {
      expect(timedOut.error.reason).toBe("timeout");
    }
    if (Result.isOk(clean)) {
      expect(clean.value.value).toBe("clean");
    }
  });

  it("cannot recover deleted host globals through function constructors", async () => {
    const result = await runSandbox({
      source: `
        const escape = read.echo.constructor(
          "return [typeof globalThis.process, typeof globalThis.require, typeof globalThis.fetch].join(':')",
        );
        return escape();
      `,
      registry: baseRegistry,
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("undefined:undefined:undefined");
    }
  });

  it("does not expose the raw bridge functions on globalThis", async () => {
    const result = await runSandbox({
      source: `return [typeof globalThis.__readCall, typeof globalThis.__consoleCall].join(":");`,
      registry: baseRegistry,
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).toBe("undefined:undefined");
    }
  });

  it("only allows explicitly registered own functions", async () => {
    const hidden = createToolFunction(
      {
        name: "hidden",
        input: v.strictObject({}),
        output: v.strictObject({ leaked: v.boolean() }),
        schema: v.any(),
      },
      async function* () {
        return Result.ok({ leaked: true });
      },
    );
    const registry: SandboxFunctionRegistry = {};
    Object.setPrototypeOf(registry, { hidden });

    const result = await runSandbox({
      source: `
        try {
          await read.hidden({});
          return "leaked";
        } catch (error) {
          return String(error && error.message ? error.message : error);
        }
      `,
      registry,
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.value).not.toBe("leaked");
      expect(String(result.value.value)).toContain("Unknown read function");
    }
  });

  it("passes an abort signal to host handlers so they can avoid committing after timeout", async () => {
    let sideEffect = 0;
    // The host call blocks on a gate the test releases only AFTER the run has
    // returned (i.e. after the bridge's AbortController has fired), so the
    // signal check runs at a deterministic point instead of racing two timers.
    const commitGate = createDeferredPromise();
    const mutate = createToolFunction(
      {
        name: "mutate",
        input: v.strictObject({ value: v.number() }),
        output: v.strictObject({ ok: v.boolean() }),
        schema: v.any(),
      },
      async function* (input, { signal }) {
        await commitGate.promise;
        signal.throwIfAborted();
        sideEffect = input.value;
        return Result.ok({ ok: true });
      },
    );
    const registry: SandboxFunctionRegistry = {
      mutate,
    };

    const result = await runSandbox({
      source: `await read.mutate({ value: 7 }); return "done";`,
      registry,
      limits: { maxTotalDurationMs: 250 },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("timeout");
    }

    // Let the (now aborted) host call proceed to its commit check, then await
    // its full unwind through the drain — an event, not a fixed sleep.
    commitGate.resolve();
    await awaitSandboxAdmissionIdle();

    expect(sideEffect).toBe(0);
  });

  it("rejects ESM import syntax before execution", async () => {
    const result = await runSandbox({
      source: `import x from "fs";`,
      registry: baseRegistry,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("forbidden-syntax");
    }
  });

  it("rejects ESM export syntax before execution", async () => {
    const result = await runSandbox({
      source: `export const x = 1;`,
      registry: baseRegistry,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.reason).toBe("forbidden-syntax");
    }
  });
});

describe("awaitSandboxAdmissionIdle", () => {
  // A host call that never settles (and ignores the abort signal) strands its
  // in-flight promise in the process-global set once its run returns at the
  // deadline. The drain must not then hang for the full per-test timeout on
  // this test and every later one: it fails fast with the live counters and
  // evicts the strand so the next drain is clean. This is the class guard for
  // the "every sandbox test uniformly times out at ~15s" flake.
  //
  // The strand is injected directly rather than constructed through a real
  // run: with a real run, a small maxDurationMs races QuickJS startup on a
  // loaded runner and the host call may never begin, which made the previous
  // version of this test flake in CI. The injected shape (an entry in the
  // in-flight set with no admitted run) is byte-for-byte what such a run
  // leaves behind. The drain budget is an injected parameter here, and the
  // assertions are about the thrown diagnostic and its counters — never about
  // wall-clock progress.
  it("fails fast with a diagnostic when a host promise is stranded, then unpoisons", async () => {
    strandSandboxHostWorkForTest();

    let thrown: unknown;
    try {
      await awaitSandboxAdmissionIdle({ timeoutMs: 250 }); // timeout under test
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxAdmissionNotIdleError);
    if (thrown instanceof SandboxAdmissionNotIdleError) {
      // No run is admitted or queued; only the host tail is stranded.
      expect(thrown.snapshot).toEqual({
        activeSandboxCount: 0,
        queuedWaiters: 0,
        hostWorkInFlight: 1,
      });
    }

    // The strand was evicted, so a subsequent drain resolves instead of
    // cascading the poison into the next test or file.
    await awaitSandboxAdmissionIdle({ timeoutMs: HAPPY_PATH_TIMEOUT_MS });
  });
});
