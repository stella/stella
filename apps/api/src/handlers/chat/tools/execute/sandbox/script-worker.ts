/**
 * The process one chat script runs in: one engine, one script, then it ends.
 *
 * It holds nothing of the API's: no environment, no database, no network
 * client. Host calls go to the API as messages, and the API owns the clocks,
 * the call limit and the end of the run; it ends this process. Nothing
 * here is cleaned up for a next run, because there is none.
 */
import { panic, Result } from "better-result";
import { writeSync } from "node:fs";
import { isMainThread, Worker } from "node:worker_threads";
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
} from "quickjs-emscripten-core";
import * as v from "valibot";

import {
  SANDBOX_CONSOLE_BRIDGE_GLOBAL,
  SANDBOX_HOST_BRIDGE_GLOBAL,
  SANDBOX_NAME_GUIDE_BRIDGE_GLOBAL,
} from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox-prelude";
import {
  type GuidedAnswer,
  type HostCallOutcome,
  type HostMessage,
  hostMessageSchema,
  MAX_FUNCTION_NAME_LENGTH,
  MAX_HOST_CALL_INPUT_LENGTH,
  MAX_SANDBOX_LOG_ENTRIES,
  MAX_SANDBOX_LOG_ENTRY_LENGTH,
  MAX_SCRIPT_ERROR_LENGTH,
  type ScriptFailure,
  type ScriptMessage,
} from "@/api/handlers/chat/tools/execute/sandbox/sandbox-protocol";
import { headOf } from "@/api/lib/chat/text-head";
import { openQuickJs } from "@/api/lib/quickjs-runtime";

const STDOUT = 1;
const PARENT_POLL_MS = 250;
/** The process that adopts a child whose parent is gone. */
const ADOPTING_PID = 1;

type RunMessage = Extract<HostMessage, { type: "run" }>;

/**
 * Written synchronously: a line the script logged must reach the API even
 * when the script never gives the event loop another turn.
 */
const send = (message: ScriptMessage): void => {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
  let written = 0;
  while (written < bytes.byteLength) {
    written += writeSync(STDOUT, bytes, written);
  }
};

const readHostMessages = async function* (): AsyncGenerator<HostMessage> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending: string[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    const [first = "", ...rest] = decoder
      .decode(chunk, { stream: true })
      .split("\n");
    pending.push(first);
    for (const next of rest) {
      yield v.parse(hostMessageSchema, JSON.parse(pending.join("")));
      pending = [next];
    }
  }
};

const createLog = () => {
  let sent = 0;
  return (method: string, text: string): void => {
    // One past the limit, so the API can mark the overflow.
    if (sent > MAX_SANDBOX_LOG_ENTRIES) {
      return;
    }
    sent += 1;
    send({
      type: "log",
      method: headOf(method, 16),
      text: text.slice(0, MAX_SANDBOX_LOG_ENTRY_LENGTH + 1),
    });
  };
};

/** Counts from its creation, except while it is paused. */
const createStopwatch = () => {
  let countedMs = 0;
  let since: number | null = performance.now();
  const ranMs = () =>
    countedMs + (since === null ? 0 : performance.now() - since);
  return {
    ranMs,
    pause: () => {
      countedMs = ranMs();
      since = null;
    },
    resume: () => {
      since ??= performance.now();
    },
  };
};

type ThrownError = { name: string | null; message: string };

const readThrown = (
  context: QuickJSContext,
  handle: QuickJSHandle,
): ThrownError | null => {
  const thrown: unknown = context.dump(handle);
  if (thrown === null || thrown === undefined) {
    return null;
  }
  if (typeof thrown === "string") {
    return { name: null, message: thrown };
  }
  if (typeof thrown === "object" && "message" in thrown) {
    return {
      name: "name" in thrown ? String(thrown.name) : null,
      message: String(thrown.message),
    };
  }
  return {
    name: null,
    message: Result.try(() => JSON.stringify(thrown)).unwrapOr(
      "Unknown sandbox error",
    ),
  };
};

const startScript = async ({ guided, limits, script }: RunMessage) => {
  const { context, memory } = await openQuickJs(limits);
  context.runtime.setMemoryLimit(limits.maxMemoryBytes);
  context.runtime.setMaxStackSize(limits.maxStackBytes);

  const pending = new Map<number, QuickJSDeferredPromise>();
  let calls = 0;
  const log = createLog();
  const guidedAnswers = new Map<string, GuidedAnswer>(guided);

  const define = (
    name: string,
    call: (...handles: QuickJSHandle[]) => QuickJSHandle | undefined,
  ) => {
    context.setProp(context.global, name, context.newFunction(name, call));
  };

  define(SANDBOX_HOST_BRIDGE_GLOBAL, (nameHandle, inputHandle) => {
    const deferred = context.newPromise();
    const name = context.getString(nameHandle);
    const input = context.getString(inputHandle);
    calls += 1;
    pending.set(calls, deferred);
    send({
      type: "call",
      id: calls,
      name: name.length > MAX_FUNCTION_NAME_LENGTH ? null : name,
      input: input.length > MAX_HOST_CALL_INPUT_LENGTH ? null : input,
    });
    return deferred.handle;
  });

  define(SANDBOX_CONSOLE_BRIDGE_GLOBAL, (methodHandle, textHandle) => {
    log(context.getString(methodHandle), context.getString(textHandle));
    return undefined;
  });

  const redirected = new Set<string>();
  define(SANDBOX_NAME_GUIDE_BRIDGE_GLOBAL, (nameHandle) => {
    const name = context.getString(nameHandle);
    const answer = guidedAnswers.get(name);
    if (answer?.kind === "run" && !redirected.has(name)) {
      redirected.add(name);
      send({ type: "redirected", name });
    }
    return context.newString(
      JSON.stringify(
        answer?.kind === "run"
          ? { run: answer.target }
          : { explain: answer?.message },
      ),
    );
  });

  /** A null error at the memory limit is that limit's, not a `throw null`. */
  const failureOf = (thrown: ThrownError | null): ScriptFailure => {
    if (thrown !== null) {
      return {
        kind: "error",
        name: thrown.name === null ? null : headOf(thrown.name, 200),
        message: headOf(thrown.message, MAX_SCRIPT_ERROR_LENGTH),
      };
    }
    return memory.buffer.byteLength >= limits.maxMemoryBytes
      ? { kind: "memory" }
      : { kind: "error", name: null, message: "null" };
  };

  const fail = (handle: QuickJSHandle): ScriptMessage => ({
    type: "failed",
    failure: failureOf(readThrown(context, handle)),
  });

  const answered = (handle: QuickJSHandle): ScriptMessage => {
    const json = Result.try((): string | null | undefined => {
      const value: unknown = context.dump(handle);
      return value === undefined ? null : JSON.stringify(value);
    });
    if (Result.isError(json) || json.value === undefined) {
      return { type: "failed", failure: { kind: "non-serialisable-return" } };
    }
    const bytes = json.value === null ? 0 : Buffer.byteLength(json.value);
    return bytes > limits.maxReturnBytes
      ? { type: "failed", failure: { kind: "return-too-large", bytes } }
      : { type: "returned", json: json.value, ranMs: stopwatch.ranMs() };
  };

  const settle = (id: number, outcome: HostCallOutcome): void => {
    const deferred = pending.get(id);
    if (deferred === undefined) {
      return;
    }
    pending.delete(id);
    // The script holds what it keeps; this side must not keep every answer.
    if (outcome.status === "error") {
      using error = context.newError(outcome);
      deferred.reject(error);
      return;
    }
    if (outcome.json === null) {
      deferred.resolve(context.undefined);
      return;
    }
    using json = context.newString(outcome.json);
    deferred.resolve(json);
  };

  // The API starts the script's clocks here, once the engine is loaded.
  send({ type: "started" });
  const stopwatch = createStopwatch();
  const evaluated = context.evalCode(script, "sandbox.js");

  /** Runs the script until it ends (its message) or needs an answer (null). */
  const advance = (): ScriptMessage | null => {
    if (evaluated.error) {
      return fail(evaluated.error);
    }
    const drained = context.runtime.executePendingJobs();
    if (drained.error) {
      return fail(drained.error);
    }
    const state = context.getPromiseState(evaluated.value);
    switch (state.type) {
      case "fulfilled": {
        return answered(state.value);
      }
      case "rejected": {
        return fail(state.error);
      }
      case "pending": {
        // Every job has run, so only an answer can still move the script.
        return pending.size === 0
          ? { type: "failed", failure: { kind: "stalled" } }
          : null;
      }
      default: {
        state satisfies never;
        return panic("Unhandled script promise state");
      }
    }
  };

  return { advance, settle, stopwatch };
};

/** The limit a thrown error stands for. */
const hostFailure = (cause: unknown): ScriptFailure => {
  if (cause instanceof RangeError) {
    return { kind: "stack" };
  }
  return /memory|allocat/iu.test(String(cause))
    ? { kind: "memory" }
    : {
        kind: "error",
        name: null,
        message: "The script could not be run to its end.",
      };
};

const runScript = async (): Promise<ScriptMessage> => {
  const messages = readHostMessages();
  const first = await messages.next();
  if (first.done === true || first.value.type !== "run") {
    return panic("A script process starts with a run message");
  }
  const engine = await startScript(first.value);
  while (true) {
    const ended = engine.advance();
    if (ended !== null) {
      return ended;
    }
    engine.stopwatch.pause();
    send({ type: "waiting", ranMs: engine.stopwatch.ranMs() });
    const next = await messages.next();
    if (next.done === true || next.value.type !== "answer") {
      return panic("A waiting script only gets answers");
    }
    send({ type: "resumed" });
    engine.stopwatch.resume();
    engine.settle(next.value.id, next.value.outcome);
  }
};

/**
 * Linux ends this process with its parent (`--no-orphans`). Elsewhere that
 * needs a free event loop, so a thread asks.
 */
const watchParent = (): void => {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent || parent === ADOPTING_PID) {
      process.kill(process.pid, "SIGKILL");
    }
  }, PARENT_POLL_MS);
};

const main = async (): Promise<void> => {
  if (process.platform !== "linux") {
    new Worker(Bun.main).unref();
  }
  const ended = await Result.tryPromise({
    try: runScript,
    catch: hostFailure,
  });
  send(
    Result.isError(ended)
      ? { type: "failed", failure: ended.error }
      : ended.value,
  );
  process.exit(0);
};

if (isMainThread) {
  await main();
} else {
  watchParent();
}
