import { panic, Result } from "better-result";
import { isMainThread } from "node:worker_threads";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { createTypstWasmCompiler, type TypstRuntime } from "./compiler";
import type { TypstWorkerReply, TypstWorkerRequest } from "./protocol";
import { runTypstWatchdog, type TypstWatchdogData } from "./watchdog";

// Renderer process: compiles on its main thread, while a watchdog thread
// bounds its memory. The session kills the whole process on timeout, which is
// the only reliable way to stop a synchronous WASM compile. The watchdog
// thread runs this same entry (the source file, or the bundle the image
// ships), so the renderer has exactly one entry path to resolve.
const send = (reply: TypstWorkerReply) => {
  if (process.send === undefined) {
    return panic("The Typst renderer must run with an IPC channel");
  }
  return process.send(reply);
};

type WorkerHost = TypstRuntime & {
  watch: (data: TypstWatchdogData) => void;
};

const runRenderer = async (host: WorkerHost) => {
  const growthLimit = parseIntegerToken(process.argv.at(2), {
    sign: "unsigned",
    min: 1,
  });
  if (growthLimit.isErr()) {
    panic("The Typst renderer needs a positive memory growth limit");
  }
  const maxGrowthBytes = growthLimit.value;

  const compiler = await createTypstWasmCompiler(host);
  /** Starts the memory watchdog thread; returns the peak RSS it records. */
  const startWatchdog = () => {
    const peak = new Float64Array(new SharedArrayBuffer(8));
    peak[0] = process.memoryUsage.rss();
    host.watch({ capBytes: process.memoryUsage.rss() + maxGrowthBytes, peak });
    return peak;
  };
  const peak = startWatchdog();

  const replyTo = (request: TypstWorkerRequest): TypstWorkerReply => {
    const started = performance.now();
    const usage = () => ({
      memoryBytes: compiler.memoryBytes(),
      peakRssBytes: peak[0] ?? 0,
    });
    // A Rust panic surfaces as a thrown RuntimeError and leaves the module in
    // an undefined state; the session retires this process on "crashed".
    const compiled = Result.try(() => compiler.compile(request));
    if (compiled.isErr()) {
      return {
        type: "failed",
        id: request.id,
        reason: "crashed",
        diagnostics: [String(compiled.error.cause)],
        ...usage(),
      };
    }
    const outcome = compiled.value;
    if (outcome.status === "error") {
      return {
        type: "failed",
        id: request.id,
        reason: "diagnostics",
        diagnostics: outcome.diagnostics,
        ...usage(),
      };
    }
    if (outcome.bytes.byteLength > request.maxOutputBytes) {
      return {
        type: "failed",
        id: request.id,
        reason: "output-too-large",
        diagnostics: [
          `Output is ${String(outcome.bytes.byteLength)} bytes; the limit is ${String(request.maxOutputBytes)}`,
        ],
        ...usage(),
      };
    }
    return {
      type: "rendered",
      id: request.id,
      bytes: outcome.bytes,
      compileMs: performance.now() - started,
      ...usage(),
    };
  };

  process.on("message", (request: TypstWorkerRequest) => {
    send(replyTo(request));
  });

  send({ type: "ready" });
};

export const runInvoicePrintWorker = async (host: WorkerHost) => {
  if (isMainThread) {
    await runRenderer(host);
  } else {
    runTypstWatchdog();
  }
};
