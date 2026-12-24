import { type InferOk, panic, Result } from "better-result";
import { existsSync } from "node:fs";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import {
  SUBPROCESS_TERMINATION_REASON,
  SubprocessError,
  type SubprocessTerminationReason,
} from "@/api/lib/errors/tagged-errors";
import {
  ZIP_NAME_CODE_PAGE_ENV,
  zipNameCodePageFromEnv,
} from "@/api/lib/files/zip-name-code-page";
import type { ZipNameCodePage } from "@/api/lib/files/zip-name-code-page";

/**
 * Writes a worker's answer to stdout and resolves once the pipe has taken all
 * of it. A worker exits right after answering, and `process.exit` drops what
 * is still queued on the pipe, so an unawaited large answer reaches the
 * parent cut short.
 */
export const writeWorkerStdout = async (
  output: string | Uint8Array,
): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(output, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
};

/**
 * Reads a child's stream to its end and keeps only its last `maxBytes`: a
 * chatty child never blocks on a full pipe, and a child that dies early
 * still leaves the lines that say why. Resolves once the stream closes,
 * which is when the child exits.
 */
export const drainStreamTail = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string> => {
  let tail = new Uint8Array(0);
  for await (const chunk of stream) {
    const joined = new Uint8Array(tail.byteLength + chunk.byteLength);
    joined.set(tail);
    joined.set(chunk, tail.byteLength);
    tail = joined.subarray(Math.max(0, joined.byteLength - maxBytes));
  }
  // The cut can land inside a character: skip its UTF-8 continuation bytes
  // (0x80 to 0xbf) and start at the next one.
  let start = 0;
  const isContinuation = (byte: number | undefined) =>
    byte !== undefined && byte >= 0x80 && byte < 0xc0;
  while (start < tail.byteLength && isContinuation(tail[start])) {
    start += 1;
  }
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(tail.subarray(start)),
  );
  return decoded.isOk() ? decoded.value.trim() : "(stderr is not UTF-8)";
};

/**
 * The variables a worker may be given besides `PATH`, each declared here so
 * the child environment stays a closed list: a worker never inherits the
 * API's environment.
 */
type WorkerEnv = Readonly<
  Partial<Record<typeof ZIP_NAME_CODE_PAGE_ENV, ZipNameCodePage>>
>;

// A caller can pass a structurally compatible object with other fields.
// Construct the child environment from the individual options it reads.
const workerEnvironment = (env: WorkerEnv = {}) => {
  const path = process.env["PATH"] ?? "";
  const codePage = env[ZIP_NAME_CODE_PAGE_ENV];
  return codePage === undefined
    ? { PATH: path }
    : {
        PATH: path,
        [ZIP_NAME_CODE_PAGE_ENV]: zipNameCodePageFromEnv(codePage),
      };
};

type SpawnWorkerOptions = {
  workerPath: string;
  args?: string[];
  /** Variables the worker reads for its whole run, whatever its mode. */
  env?: WorkerEnv;
  /** The worker's input: whole, or streamed in as it is read. */
  stdin: Blob | ReadableStream<Uint8Array>;
  timeoutMs: number;
  /** Aborting kills the subprocess instead of letting it run to timeout. */
  signal?: AbortSignal;
  /** Receives what a worker that exited successfully wrote to stderr. */
  onStderr?: (stderr: string) => void;
  /**
   * Resident memory the worker may reach. The parent reads it every
   * `WORKER_RSS_POLL_MS` and kills the worker past it, or when the read
   * fails while the worker runs, which fails as a `memory` termination.
   * Without it the worker is bounded only by its timeout and its
   * container's limit.
   */
  maxRssBytes?: number | undefined;
};

type SpawnBinaryWorkerOptions = SpawnWorkerOptions & {
  maxOutputBytes: number;
};

const CRASH_SIGNAL_CODES = new Set([
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGILL",
  "SIGSEGV",
  "SIGTRAP",
]);

const readBoundedOutput = async (
  stream: ReadableStream<Uint8Array>,
  maxOutputBytes: number,
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    if (chunk.byteLength > maxOutputBytes - totalBytes) {
      throw new SubprocessError({
        message: "Worker output exceeded the allowed size",
        exitCode: null,
        termination: null,
      });
    }
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
  }

  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
};

export const classifySubprocessTermination = ({
  callerAbort,
  memoryAbort,
  signalCode,
  timeoutAbort,
}: {
  callerAbort: boolean;
  memoryAbort: boolean;
  signalCode: NonNullable<SpawnedWorker["signalCode"]>;
  timeoutAbort: boolean;
}): SubprocessTerminationReason => {
  if (memoryAbort) {
    return SUBPROCESS_TERMINATION_REASON.memory;
  }
  if (timeoutAbort) {
    return SUBPROCESS_TERMINATION_REASON.timeout;
  }
  if (callerAbort) {
    return SUBPROCESS_TERMINATION_REASON.cancelled;
  }
  if (CRASH_SIGNAL_CODES.has(String(signalCode))) {
    return SUBPROCESS_TERMINATION_REASON.crashed;
  }
  return SUBPROCESS_TERMINATION_REASON.external;
};

const exitFailure = ({
  callerAbort,
  exitCode,
  memoryAbort,
  signalCode,
  stderr,
  timeoutAbort,
}: {
  callerAbort: boolean;
  memoryAbort: boolean;
  exitCode: number;
  signalCode: SpawnedWorker["signalCode"];
  stderr: string;
  timeoutAbort: boolean;
}): SubprocessError => {
  if (signalCode !== null) {
    const reason = classifySubprocessTermination({
      callerAbort,
      memoryAbort,
      signalCode,
      timeoutAbort,
    });
    return new SubprocessError({
      message: `Worker ${reason} (${signalCode})`,
      exitCode: null,
      termination: { reason, signalCode: String(signalCode) },
    });
  }
  return new SubprocessError({
    message: `Worker failed (exit ${exitCode})${stderr ? `: ${stderr.trim()}` : ""}`,
    exitCode,
    termination: null,
  });
};

type SpawnedWorker = InferOk<ReturnType<typeof spawn>>;

type SpawnWorkerProcessOptions = {
  args: string[];
  env: WorkerEnv;
  /** The worker's input: whole, or streamed in as it is read. */
  stdin: Blob | ReadableStream<Uint8Array>;
  workerPath: string;
};

type WorkerTermination = {
  callerAbort: boolean;
  dispose: () => void;
  memoryAbort: boolean;
  /** Asks the worker to exit, and kills it when it has not in time. */
  stop: () => void;
  timeoutAbort: boolean;
};

/** Time a worker has to exit once asked, before it is killed. */
const WORKER_STOP_GRACE_MS = 1000;

/**
 * How often a parent reads the resident memory of a worker that has a
 * ceiling. Kept here, not in `LIMITS`: workers and retention sources import
 * this module, and the limits module brings the API contract with it. At
 * 50 ms a worker growing 200 MB/s passes its ceiling by about 10 MB.
 */
const WORKER_RSS_POLL_MS = 50;

const HAS_PROC_FS = existsSync("/proc/self/status");
const VM_RSS = /^VmRSS:\s+(?<kilobytes>\d+) kB$/mu;
const BYTES_PER_KIB = 1024;

/** A zombie: exited, not yet reaped, and holding no memory. */
const ZOMBIE_STATE = /^State:\s+Z/mu;
const EXITED_ERROR_CODES = new Set(["ENOENT", "ESRCH"]);

/**
 * What reading another process's resident memory found: its size, that the
 * process has exited, or that the read failed while it may still be running.
 */
export type ProcessRss =
  | { type: "resident"; bytes: number }
  | { type: "exited" }
  | { type: "unreadable"; cause: unknown };

/** A resident size given in kibibytes, as both readers report it. */
const residentKilobytes = (token: string): ProcessRss => {
  const kilobytes = parseIntegerToken(token, { sign: "unsigned" });
  return Result.isOk(kilobytes)
    ? { type: "resident", bytes: kilobytes.value * BYTES_PER_KIB }
    : { type: "unreadable", cause: kilobytes.error };
};

const readProcStatusRss = async (pid: number): Promise<ProcessRss> => {
  const status = await Result.tryPromise(
    async () => await Bun.file(`/proc/${pid}/status`).text(),
  );
  if (Result.isError(status)) {
    const cause = status.error.cause;
    const code =
      cause instanceof Error && "code" in cause ? String(cause.code) : null;
    return code !== null && EXITED_ERROR_CODES.has(code)
      ? { type: "exited" }
      : { type: "unreadable", cause };
  }
  const kilobytes = VM_RSS.exec(status.value)?.groups?.["kilobytes"];
  if (kilobytes !== undefined) {
    return residentKilobytes(kilobytes);
  }
  return ZOMBIE_STATE.test(status.value)
    ? { type: "exited" }
    : { type: "unreadable", cause: "VmRSS is missing from a live process" };
};

const readPsRss = async (pid: number): Promise<ProcessRss> => {
  const answer = await Result.tryPromise(async () => {
    const ps = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], {
      env: workerEnvironment(),
      stdout: "pipe",
      stderr: "ignore",
    });
    const [kilobytes, exitCode] = await Promise.all([
      new Response(ps.stdout).text(),
      ps.exited,
    ]);
    return { exitCode, kilobytes: kilobytes.trim() };
  });
  if (Result.isError(answer)) {
    return { type: "unreadable", cause: answer.error };
  }
  const { exitCode, kilobytes } = answer.value;
  // ps lists nothing and exits 1 for a process that is gone.
  return exitCode === 1 && kilobytes === ""
    ? { type: "exited" }
    : residentKilobytes(kilobytes);
};

/**
 * Another process's resident memory. Linux, where every deployed process
 * runs, answers from `/proc/<pid>/status`; elsewhere (development on macOS)
 * `ps` does.
 */
export const readProcessRss = async (pid: number): Promise<ProcessRss> =>
  HAS_PROC_FS ? await readProcStatusRss(pid) : await readPsRss(pid);

/**
 * Reads a worker's resident memory every `WORKER_RSS_POLL_MS` and calls
 * `onExceeded` once it is past `maxRssBytes`, or once it cannot be read
 * while the worker runs: a ceiling nobody can check is not held, so the
 * watch fails closed. A read still running when the next one is due is not
 * doubled up.
 */
const watchWorkerMemory = ({
  maxRssBytes,
  onExceeded,
  pid,
}: {
  maxRssBytes: number;
  onExceeded: () => void;
  pid: number;
}): (() => void) => {
  // The read in progress; it never rejects.
  let reading: Promise<void> | null = null;
  const check = async () => {
    const rss = await readProcessRss(pid);
    reading = null;
    switch (rss.type) {
      case "resident": {
        if (rss.bytes > maxRssBytes) {
          onExceeded();
        }
        return;
      }
      case "exited": {
        return;
      }
      case "unreadable": {
        onExceeded();
        return;
      }
      default: {
        rss satisfies never;
        panic("Unhandled process RSS reading");
      }
    }
  };
  const poll = () => {
    reading ??= check();
  };
  const timer = setInterval(poll, WORKER_RSS_POLL_MS);
  return () => {
    clearInterval(timer);
  };
};

const watchWorkerTermination = ({
  maxRssBytes,
  signal,
  subprocess,
  timeoutSignal,
}: {
  maxRssBytes: number | undefined;
  signal: AbortSignal | undefined;
  subprocess: SpawnedWorker;
  timeoutSignal: AbortSignal;
}): (() => WorkerTermination) => {
  let callerAbort = false;
  let memoryAbort = false;
  let timeoutAbort = false;
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    // Set first, so a request to stop that fails is still followed by the kill.
    force ??= setTimeout(() => {
      subprocess.kill("SIGKILL");
    }, WORKER_STOP_GRACE_MS);
    subprocess.kill();
  };
  const killForCallerAbort = () => {
    callerAbort = true;
    stop();
  };
  const killForTimeout = () => {
    timeoutAbort = true;
    stop();
  };
  signal?.addEventListener("abort", killForCallerAbort, { once: true });
  timeoutSignal.addEventListener("abort", killForTimeout, { once: true });
  const stopMemoryWatch =
    maxRssBytes === undefined
      ? () => undefined
      : watchWorkerMemory({
          maxRssBytes,
          pid: subprocess.pid,
          // SIGKILL: a worker past its ceiling gets no time to grow further.
          onExceeded: () => {
            memoryAbort = true;
            subprocess.kill("SIGKILL");
          },
        });

  return () => ({
    callerAbort,
    memoryAbort,
    timeoutAbort,
    stop,
    dispose: () => {
      stopMemoryWatch();
      clearTimeout(force);
      signal?.removeEventListener("abort", killForCallerAbort);
      timeoutSignal.removeEventListener("abort", killForTimeout);
    },
  });
};

type FailureAfterStopOptions = {
  error: unknown;
  stop: () => void;
  subprocess: SpawnedWorker;
};

/**
 * Stops the worker and resolves once it is gone: the caller may give its
 * place away right after. The first error is the answer, also when the
 * request to stop fails; that failure goes along in the cause.
 */
const failureAfterStop = async ({
  error,
  stop,
  subprocess,
}: FailureAfterStopOptions): Promise<SubprocessError> => {
  const stopped = Result.try(stop);
  await subprocess.exited;
  return new SubprocessError({
    message: error instanceof Error ? error.message : String(error),
    exitCode: null,
    termination: null,
    cause: Result.isError(stopped)
      ? new AggregateError(
          [error, stopped.error],
          "The worker failed, and so did the request to stop it",
        )
      : error,
  });
};

// The image installs the launcher with the bundled workers. A missing
// launcher is a start failure in that layout.
export const DARKLINE_EXECUTABLE = "/usr/local/bin/darkline";
const DOCUMENT_WORKER = "/usr/local/bin/document-worker";

export const documentWorkerCommand = (workerPath: string, args: string[]) => {
  if (workerPath === DARKLINE_EXECUTABLE) {
    return [DOCUMENT_WORKER, DARKLINE_EXECUTABLE, ...args];
  }
  return [
    workerPath.startsWith("/app/runtime/workers/") ? DOCUMENT_WORKER : "bun",
    "run",
    "--no-env-file",
    workerPath,
    ...args,
  ];
};

/**
 * Starts a worker. A launch can throw (out of descriptors or processes, an
 * argument the OS refuses), and that is a worker failure like any other.
 */
const spawn = ({ args, env, stdin, workerPath }: SpawnWorkerProcessOptions) =>
  Result.try({
    try: () =>
      Bun.spawn(documentWorkerCommand(workerPath, args), {
        stdin,
        stdout: "pipe",
        stderr: "pipe",
        env: workerEnvironment(env),
      }),
    catch: (cause) =>
      new SubprocessError({
        message: `Worker did not start: ${cause instanceof Error ? cause.message : String(cause)}`,
        exitCode: null,
        termination: null,
        cause,
      }),
  });

export const spawnWorker = async ({
  workerPath,
  args = [],
  env = {},
  stdin,
  timeoutMs,
  signal,
  onStderr,
  maxRssBytes,
}: SpawnWorkerOptions): Promise<Result<string, SubprocessError>> => {
  signal?.throwIfAborted();
  const spawned = spawn({ args, env, stdin, workerPath });
  if (Result.isError(spawned)) {
    return Result.err(spawned.error);
  }
  const subprocess = spawned.value;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const getTermination = watchWorkerTermination({
    maxRssBytes,
    signal,
    subprocess,
    timeoutSignal,
  });

  try {
    const [exit, stdout, stderr] = await Promise.all([
      subprocess.exited.then((exitCode) => ({
        exitCode,
        termination: getTermination(),
      })),
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
    ]);

    if (exit.exitCode !== 0) {
      return Result.err(
        exitFailure({
          exitCode: exit.exitCode,
          signalCode: subprocess.signalCode,
          stderr,
          ...exit.termination,
        }),
      );
    }

    if (stderr.length > 0) {
      onStderr?.(stderr);
    }
    return Result.ok(stdout);
  } catch (error) {
    return Result.err(
      await failureAfterStop({
        error,
        stop: getTermination().stop,
        subprocess,
      }),
    );
  } finally {
    getTermination().dispose();
  }
};

export const spawnBinaryWorker = async ({
  workerPath,
  args = [],
  env = {},
  stdin,
  timeoutMs,
  signal,
  maxOutputBytes,
  maxRssBytes,
}: SpawnBinaryWorkerOptions): Promise<Result<Uint8Array, SubprocessError>> => {
  signal?.throwIfAborted();
  const spawned = spawn({ args, env, stdin, workerPath });
  if (Result.isError(spawned)) {
    return Result.err(spawned.error);
  }
  const subprocess = spawned.value;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const getTermination = watchWorkerTermination({
    maxRssBytes,
    signal,
    subprocess,
    timeoutSignal,
  });

  try {
    const [exit, stdout, stderr] = await Promise.all([
      subprocess.exited.then((exitCode) => ({
        exitCode,
        termination: getTermination(),
      })),
      readBoundedOutput(subprocess.stdout, maxOutputBytes),
      new Response(subprocess.stderr).text(),
    ]);
    if (exit.exitCode !== 0) {
      return Result.err(
        exitFailure({
          exitCode: exit.exitCode,
          signalCode: subprocess.signalCode,
          stderr,
          ...exit.termination,
        }),
      );
    }
    return Result.ok(stdout);
  } catch (error) {
    return Result.err(
      await failureAfterStop({
        error,
        stop: getTermination().stop,
        subprocess,
      }),
    );
  } finally {
    getTermination().dispose();
  }
};
