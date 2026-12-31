/**
 * The API's side of one script run: starts the script's process, answers its
 * host calls, holds its limits and ends it. The process is gone when a run
 * resolves, whatever way it ended.
 */
import { panic, Result } from "better-result";
import * as v from "valibot";

import type { SandboxLimits } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import { SANDBOX_NAME_GUIDE_ERROR_NAME } from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox-prelude";
import {
  type GuidedAnswer,
  type HostCallOutcome,
  type HostMessage,
  MAX_HOST_CALL_INPUT_LENGTH,
  MAX_SANDBOX_LOG_ENTRIES,
  MAX_SANDBOX_LOG_ENTRY_LENGTH,
  MAX_SCRIPT_MESSAGE_BYTES,
  type ScriptFailure,
  type ScriptMessage,
  scriptMessageSchema,
} from "@/api/handlers/chat/tools/execute/sandbox/sandbox-protocol";
import { detached } from "@/api/lib/analytics/capture";
import { headOf } from "@/api/lib/chat/text-head";
import {
  SandboxError,
  SUBPROCESS_TERMINATION_REASON,
  SubprocessError,
} from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import { openMessageWorker } from "@/api/lib/subprocess";

type SandboxFunctionExecuteProps = {
  input: unknown;
  signal: AbortSignal;
};

type SandboxFunction = {
  execute: (props: SandboxFunctionExecuteProps) => Promise<unknown>;
};

export type SandboxFunctionRegistry = Record<string, SandboxFunction>;

/** What a guided name stands for, decided by the host. */
export type SandboxNameVerdict =
  /** Run the registry function `target` in its place, and log `note`. */
  | { kind: "run"; target: string; note: string }
  /** Fail the call with `message`, which names the call to make instead. */
  | { kind: "explain"; message: string }
  /** Not a guided name: the script gets the ReferenceError it would have. */
  | { kind: "none" };

/**
 * Names a script may call that are not script functions (a tool it must call
 * directly, a function spelled without its prefix, a tool this run does not
 * offer), and what each stands for. `names` are predefined as globals the
 * script can still shadow; `resolve` says what calling one answers, so a
 * script that catches the failure still reads the explanation.
 * `explainMissing` rewrites an uncaught ReferenceError for a name the guide
 * did not predefine (a typo), or keeps it when it returns undefined.
 */
export type SandboxNameGuide = {
  names: readonly string[];
  resolve: (name: string) => SandboxNameVerdict;
  explainMissing: (name: string) => string | undefined;
};

/** Time a process has to load the engine before the run is given up. */
const START_TIMEOUT_MS = 10_000;

export const SANDBOX_LOG_OVERFLOW_MARKER =
  `[console output truncated after ${MAX_SANDBOX_LOG_ENTRIES} entries]` as const;
const SANDBOX_LOG_ENTRY_TRUNCATION_SUFFIX = "… [truncated]";

/**
 * Prefixes match what `@tanstack/ai-code-mode` parses back out of log lines
 * ("ERROR: ", "WARN: ", "INFO: ") when emitting `code_mode:console` events;
 * plain `log` lines stay unprefixed.
 */
const SANDBOX_LOG_LEVEL_PREFIXES = new Map<string, string>(
  Object.entries({
    warn: "WARN: ",
    error: "ERROR: ",
    info: "INFO: ",
    debug: "DEBUG: ",
  }),
);

const SCRIPT_PROCESS_FAILED_SINK = failureSink({
  event: "chat.script_process_failed",
  expected: [],
});

const reportProcessFailure = (error: SubprocessError, operation: string) => {
  observeFailure(error, {
    sink: SCRIPT_PROCESS_FAILED_SINK,
    ctx: { operation },
  });
};

/**
 * Host calls still running, of every run: a run that ended leaves its calls
 * to settle on their own. Only the tests' idle check reads it.
 */
const hostWorkInFlight = new Set<symbol>();

export const countHostWork = (): number => hostWorkInFlight.size;

/** Test-only: forgets calls that will never settle. */
export const forgetHostWork = (): void => {
  hostWorkInFlight.clear();
};

/**
 * Counts running `work` until it settles. The work has started: `detached`
 * may wait for a transaction to end, and here it only reports a rejection.
 */
export const trackHostWork = (work: Promise<void>): void => {
  const id = Symbol("host work");
  hostWorkInFlight.add(id);
  const settled = work.finally(() => {
    hostWorkInFlight.delete(id);
  });
  // loss-ok: the script that waits for the call ends with this process.
  detached(async () => await settled, "chat.host-call");
};

/** Which of the two clocks expired, for the message a reader gets. */
type ExpiredClock = "script" | "total";

type CreateRunClocksOptions = {
  limits: SandboxLimits;
  onExpired: (clock: ExpiredClock) => void;
};

/**
 * Time after the script's budget in which its last message may still arrive.
 * The API's loop can be late: a message already in the pipe must be read
 * before the process is ended for its silence.
 */
const LAST_MESSAGE_GRACE_MS = 50;

/**
 * The two wall clocks a run answers to. The script's own budget is spent only
 * while the script runs, which its process measures, so neither a slow host
 * call nor a busy API is charged to it; a timer here ends a process that says
 * nothing. The total never stops, so a process that lies about its time gains
 * no more than that.
 */
const createRunClocks = ({ limits, onExpired }: CreateRunClocksOptions) => {
  let ranMs = 0;
  let endsAt = Number.POSITIVE_INFINITY;
  let scriptTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const resume = () => {
    clearTimeout(scriptTimer);
    scriptTimer = setTimeout(() => {
      scriptTimer = setTimeout(() => {
        onExpired("script");
      }, LAST_MESSAGE_GRACE_MS);
    }, limits.maxDurationMs - ranMs);
  };

  return {
    start: () => {
      endsAt = performance.now() + limits.maxTotalDurationMs;
      totalTimer = setTimeout(() => {
        onExpired("total");
      }, limits.maxTotalDurationMs);
      resume();
    },
    /** False once the total is over, even when its timer has yet to fire. */
    withinTotal: (): boolean => {
      if (performance.now() < endsAt) {
        return true;
      }
      onExpired("total");
      return false;
    },
    resume,
    /** Takes the script's own count; false once its budget is spent. */
    spend: (reportedMs: number): boolean => {
      ranMs = Math.max(ranMs, reportedMs);
      if (ranMs < limits.maxDurationMs) {
        return true;
      }
      onExpired("script");
      return false;
    },
    suspend: () => {
      clearTimeout(scriptTimer);
    },
    stop: () => {
      clearTimeout(scriptTimer);
      clearTimeout(totalTimer);
    },
  };
};

const timeoutError = (limits: SandboxLimits, clock: ExpiredClock) =>
  new SandboxError({
    reason: "timeout",
    message:
      clock === "script"
        ? `Sandbox execution exceeded maxDurationMs (${limits.maxDurationMs}ms) of script time, which excludes time spent in tool calls.`
        : `Sandbox execution exceeded maxTotalDurationMs (${limits.maxTotalDurationMs}ms) of total time, including time spent in tool calls.`,
  });

const cancelledError = () =>
  new SandboxError({ reason: "cancelled", message: "The script was stopped." });

const memoryError = (detail: string) =>
  new SandboxError({
    reason: "memory",
    message: `Sandbox exceeded memory limit: ${detail}`,
  });

const unavailableError = (cause?: unknown) =>
  new SandboxError({
    reason: "unavailable",
    message:
      "Scripts cannot be started right now. Use the direct tools, or try the script again later.",
    cause,
  });

const brokenRunError = () =>
  new SandboxError({
    reason: "runtime",
    message: "The script could not be run to its end.",
  });

/**
 * Why a process ended without an answer: its memory watch, a crash, or the
 * system. All but the first are reported.
 */
const silentExitError = (
  exit: Result<void, SubprocessError>,
  status: "starting" | "running",
): SandboxError => {
  if (Result.isError(exit)) {
    const { termination } = exit.error;
    if (termination?.reason === SUBPROCESS_TERMINATION_REASON.memory) {
      return memoryError("out of memory");
    }
    reportProcessFailure(exit.error, status === "starting" ? "start" : "run");
  }
  return status === "starting" ? unavailableError() : brokenRunError();
};

const nonSerialisableError = () =>
  new SandboxError({
    reason: "non-serialisable-return",
    message: "Sandbox return value is not JSON-serialisable.",
  });

const returnTooLargeError = (bytes: number, limits: SandboxLimits) =>
  new SandboxError({
    reason: "return-too-large",
    message: `Sandbox return value (${bytes} bytes) exceeds limit of ${limits.maxReturnBytes} bytes.`,
  });

/** The name an uncaught `ReferenceError` reports as undefined. */
const MISSING_NAME_PATTERN = /^'?([A-Za-z_$][\w$]*)'? is not defined$/u;

const explainScriptError = (
  { name, message }: Extract<ScriptFailure, { kind: "error" }>,
  nameGuide: SandboxNameGuide | undefined,
): string | undefined => {
  if (nameGuide === undefined) {
    return undefined;
  }
  if (name === SANDBOX_NAME_GUIDE_ERROR_NAME) {
    return message;
  }
  const missing =
    name === "ReferenceError"
      ? MISSING_NAME_PATTERN.exec(message)?.[1]
      : undefined;
  return missing === undefined ? undefined : nameGuide.explainMissing(missing);
};

type ScriptErrorContext = {
  limits: SandboxLimits;
  nameGuide: SandboxNameGuide | undefined;
};

const scriptError = (
  failure: ScriptFailure,
  { limits, nameGuide }: ScriptErrorContext,
): SandboxError => {
  switch (failure.kind) {
    case "error": {
      const explained = explainScriptError(failure, nameGuide);
      if (explained !== undefined) {
        return new SandboxError({
          reason: "not-a-script-function",
          message: explained,
        });
      }
      return /memory/iu.test(failure.message)
        ? memoryError(failure.message)
        : new SandboxError({ reason: "runtime", message: failure.message });
    }
    case "memory": {
      return memoryError("out of memory");
    }
    case "stack": {
      return new SandboxError({
        reason: "runtime",
        message:
          "stack overflow: the script, or a value it uses, nests or recurses too deeply",
      });
    }
    case "stalled": {
      return new SandboxError({
        reason: "timeout",
        message:
          "Sandbox execution stalled: the script awaits a promise that can never settle.",
      });
    }
    case "non-serialisable-return": {
      return nonSerialisableError();
    }
    case "return-too-large": {
      return returnTooLargeError(failure.bytes, limits);
    }
    default: {
      failure satisfies never;
      return panic("Unhandled script failure");
    }
  }
};

const readMessage = (line: string): ScriptMessage | null => {
  const parsed = Result.try((): unknown => JSON.parse(line));
  if (Result.isError(parsed)) {
    return null;
  }
  const checked = v.safeParse(scriptMessageSchema, parsed.value);
  return checked.success ? checked.output : null;
};

const errorMessageOf = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : // A thrown value need not have a text.
      Result.try(() => String(error)).unwrapOr("The call failed.");

type CallHostFunctionOptions = {
  registry: SandboxFunctionRegistry;
  name: string | null;
  input: string | null;
  signal: AbortSignal;
};

/** Runs one host call; every failure is an answer the script can catch. */
const callHostFunction = async ({
  registry,
  name,
  input,
  signal,
}: CallHostFunctionOptions): Promise<HostCallOutcome> => {
  const fn =
    name !== null && Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (name === null || fn === undefined) {
    return {
      status: "error",
      name: "SandboxUnknownFunction",
      message: `Unknown read function: ${name === null ? "its name is too long" : headOf(name, 200)}`,
    };
  }
  if (input === null) {
    return {
      status: "error",
      name: "SandboxInvalidArgs",
      message: `The input of ${name} is longer than ${MAX_HOST_CALL_INPUT_LENGTH} characters.`,
    };
  }
  const parsedInput = Result.try({
    try: (): unknown => JSON.parse(input),
    catch: errorMessageOf,
  });
  if (Result.isError(parsedInput)) {
    return {
      status: "error",
      name: "SandboxInvalidArgs",
      message: `Failed to parse args for ${name}: ${parsedInput.error}`,
    };
  }
  const answered = await Result.tryPromise({
    try: async () => await fn.execute({ input: parsedInput.value, signal }),
    catch: errorMessageOf,
  });
  if (Result.isError(answered)) {
    return {
      status: "error",
      name: "SandboxHostError",
      message: answered.error,
    };
  }
  if (answered.value === undefined) {
    return { status: "ok", json: null };
  }
  const json = Result.try((): string | undefined =>
    JSON.stringify(answered.value),
  );
  return Result.isError(json) || json.value === undefined
    ? {
        status: "error",
        name: "SandboxHostError",
        message: "Host function return value is not JSON-serialisable.",
      }
    : { status: "ok", json: json.value };
};

type ScriptSuccess = {
  value: unknown;
  hostCalls: number;
  logs: readonly string[];
  /** Time the process took to be ready for the script. */
  startMs: number;
};

export type RunScriptProcessOptions = {
  script: string;
  registry: SandboxFunctionRegistry;
  limits: SandboxLimits;
  nameGuide: SandboxNameGuide | undefined;
  signal: AbortSignal | undefined;
};

const createLogCapture = () => {
  const entries: string[] = [];
  const append = (method: string, text: string): void => {
    if (entries.length > MAX_SANDBOX_LOG_ENTRIES) {
      return;
    }
    if (entries.length === MAX_SANDBOX_LOG_ENTRIES) {
      entries.push(SANDBOX_LOG_OVERFLOW_MARKER);
      return;
    }
    const entry = `${SANDBOX_LOG_LEVEL_PREFIXES.get(method) ?? ""}${text}`;
    entries.push(
      entry.length > MAX_SANDBOX_LOG_ENTRY_LENGTH
        ? `${headOf(entry, MAX_SANDBOX_LOG_ENTRY_LENGTH)}${SANDBOX_LOG_ENTRY_TRUNCATION_SUFFIX}`
        : entry,
    );
  };
  return { entries, append };
};

const readReturned = (
  json: string | null,
  limits: SandboxLimits,
): Result<unknown, SandboxError> => {
  if (json === null) {
    return Result.ok(undefined);
  }
  const bytes = Buffer.byteLength(json);
  return bytes > limits.maxReturnBytes
    ? Result.err(returnTooLargeError(bytes, limits))
    : Result.try({
        try: (): unknown => JSON.parse(json),
        catch: nonSerialisableError,
      });
};

type RunMessageOptions = Pick<
  RunScriptProcessOptions,
  "script" | "registry" | "limits"
> & { guided: ReadonlyMap<string, SandboxNameVerdict> };

const runMessage = ({
  script,
  registry,
  limits,
  guided,
}: RunMessageOptions): HostMessage => ({
  type: "run",
  script,
  guided: [...guided].flatMap(([name, verdict]): [string, GuidedAnswer][] => {
    switch (verdict.kind) {
      case "run": {
        // A guide can redirect a call but never widen what a script can reach.
        return Object.hasOwn(registry, verdict.target)
          ? [[name, { kind: "run", target: verdict.target }]]
          : [];
      }
      case "explain": {
        return [[name, { kind: "explain", message: verdict.message }]];
      }
      case "none": {
        return [];
      }
      default: {
        verdict satisfies never;
        return panic("Unhandled sandbox name verdict");
      }
    }
  }),
  limits: {
    maxMemoryBytes: limits.maxMemoryBytes,
    maxStackBytes: limits.maxStackBytes,
    maxReturnBytes: limits.maxReturnBytes,
  },
});

type CreateScriptRunOptions = Pick<
  RunScriptProcessOptions,
  "registry" | "limits" | "nameGuide"
> & {
  guided: ReadonlyMap<string, SandboxNameVerdict>;
  answer: (message: HostMessage) => void;
};

/**
 * What the API knows of one run: whether it has ended and with what, its
 * clocks, calls and logs. Every message from the process goes through
 * `receive`, which ends the run on one that a sound process never sends.
 */
const createScriptRun = ({
  registry,
  limits,
  nameGuide,
  guided,
  answer,
}: CreateScriptRunOptions) => {
  const ended = Promise.withResolvers<Result<unknown, SandboxError>>();
  // Set by the first end; whatever arrives after it is ignored.
  let status: "starting" | "running" | "ended" = "starting";
  const logs = createLogCapture();
  const redirected = new Set<string>();
  const hostCalls = new AbortController();
  const startedAt = performance.now();
  let startMs = 0;
  let calls = 0;

  const end = (result: Result<unknown, SandboxError>) => {
    if (status === "ended") {
      return;
    }
    status = "ended";
    ended.resolve(result);
  };
  const clocks = createRunClocks({
    limits,
    onExpired: (clock) => {
      end(Result.err(timeoutError(limits, clock)));
    },
  });
  /** The process broke the protocol, which no script can make it do. */
  const breach = () => {
    end(Result.err(brokenRunError()));
  };

  const startTimer = setTimeout(() => {
    const error = new SubprocessError({
      message: "Worker did not start in time",
      exitCode: null,
      termination: null,
    });
    reportProcessFailure(error, "start");
    end(Result.err(unavailableError(error)));
  }, START_TIMEOUT_MS);

  const answerCall = ({
    id,
    name,
    input,
  }: Extract<ScriptMessage, { type: "call" }>) => {
    if (
      id !== calls + 1 ||
      (input !== null && input.length > MAX_HOST_CALL_INPUT_LENGTH)
    ) {
      breach();
      return;
    }
    if (calls >= limits.maxHostCalls) {
      end(
        Result.err(
          new SandboxError({
            reason: "host-call-limit",
            message: `Host call limit (${limits.maxHostCalls}) exceeded.`,
          }),
        ),
      );
      return;
    }
    calls += 1;
    const work = async () => {
      const outcome = await callHostFunction({
        registry,
        name,
        input,
        signal: hostCalls.signal,
      });
      if (status === "ended") {
        return;
      }
      answer({ type: "answer", id, outcome });
    };
    trackHostWork(
      // A script never waits for an answer that could not be given.
      Result.tryPromise(work).then((answered) => {
        if (Result.isError(answered)) {
          breach();
        }
        return undefined;
      }),
    );
  };

  // Each call brings itself, one wait and its end; the rest is said once per
  // run.
  let messagesLeft =
    3 * (limits.maxHostCalls + 1) + MAX_SANDBOX_LOG_ENTRIES + guided.size + 4;

  const receive = (message: ScriptMessage) => {
    if (status === "ended") {
      return;
    }
    messagesLeft -= 1;
    if (messagesLeft < 0) {
      breach();
      return;
    }
    if (message.type === "started") {
      if (status !== "starting") {
        breach();
        return;
      }
      status = "running";
      startMs = performance.now() - startedAt;
      clearTimeout(startTimer);
      clocks.start();
      return;
    }
    if (!clocks.withinTotal()) {
      return;
    }
    if (message.type === "failed") {
      end(Result.err(scriptError(message.failure, { limits, nameGuide })));
      return;
    }
    if (status !== "running") {
      breach();
      return;
    }
    switch (message.type) {
      case "log": {
        logs.append(message.method, message.text);
        return;
      }
      case "redirected": {
        const verdict = guided.get(message.name);
        if (verdict?.kind !== "run" || redirected.has(message.name)) {
          breach();
          return;
        }
        redirected.add(message.name);
        logs.append("warn", verdict.note);
        return;
      }
      case "call": {
        answerCall(message);
        return;
      }
      case "waiting": {
        if (clocks.spend(message.ranMs)) {
          clocks.suspend();
        }
        return;
      }
      case "resumed": {
        clocks.resume();
        return;
      }
      case "returned": {
        if (clocks.spend(message.ranMs)) {
          end(readReturned(message.json, limits));
        }
        return;
      }
      default: {
        message satisfies never;
        panic("Unhandled script message");
      }
    }
  };

  /** The process is gone. Without an answer, that is the run's end. */
  const processGone = (exit: Result<void, SubprocessError>) => {
    if (status !== "ended") {
      end(Result.err(silentExitError(exit, status)));
    }
  };

  return {
    ended: ended.promise,
    end,
    processGone,
    receiveLine: (line: string) => {
      const message = readMessage(line);
      if (message === null) {
        breach();
        return;
      }
      receive(message);
    },
    /** Stops the clocks and tells the calls still running. */
    dispose: () => {
      clearTimeout(startTimer);
      clocks.stop();
      hostCalls.abort();
    },
    report: () => ({ hostCalls: calls, logs: logs.entries, startMs }),
  };
};

export const runScriptProcess = async ({
  script,
  registry,
  limits,
  nameGuide,
  signal,
}: RunScriptProcessOptions): Promise<Result<ScriptSuccess, SandboxError>> => {
  if (signal?.aborted === true) {
    return Result.err(cancelledError());
  }
  const guided = new Map<string, SandboxNameVerdict>(
    nameGuide?.names.map((name) => [name, nameGuide.resolve(name)]),
  );
  const run = createScriptRun({
    registry,
    limits,
    nameGuide,
    guided,
    answer: (message) => {
      worker.send(JSON.stringify(message));
    },
  });
  const opened = openMessageWorker({
    workerPath: resolveRuntimeWorkerPath({
      outputFile: RUNTIME_WORKER_FILES.chatScript,
      sourceDir: import.meta.dir,
      sourceFile: "script-worker.ts",
    }),
    maxRssBytes: LIMITS.chatScriptWorkerRssMaxBytes,
    maxLineBytes: MAX_SCRIPT_MESSAGE_BYTES,
    onLine: run.receiveLine,
  });
  if (Result.isError(opened)) {
    run.dispose();
    reportProcessFailure(opened.error, "start");
    return Result.err(unavailableError(opened.error));
  }
  const worker = opened.value;
  const onAbort = () => {
    run.end(Result.err(cancelledError()));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const gone = (async () => {
    run.processGone(await worker.readToExit());
  })();
  worker.send(JSON.stringify(runMessage({ script, registry, limits, guided })));

  const result = await run.ended;
  signal?.removeEventListener("abort", onAbort);
  worker.kill();
  run.dispose();
  await gone;

  const { hostCalls, logs, startMs } = run.report();
  return result
    .map((value) => ({ value, hostCalls, logs, startMs }))
    .mapError((error) =>
      logs.length === 0
        ? error
        : new SandboxError({
            reason: error.reason,
            message: error.message,
            logs,
            cause: error.cause,
          }),
    );
};
