import { Result } from "better-result";

import {
  type ScheduleTimeout,
  scheduleTimeout,
} from "@stll/concurrency/schedule-timeout";

import {
  type ProtocolChannel,
  type ProtocolLog,
  protocolTap,
} from "../protocol-log";
import { createLineReader } from "./json-lines";
import {
  type HarnessSpawnError,
  spawnHarnessProcessTree,
} from "./process-tree";
import type { Detached, HarnessExit } from "./turn-lifecycle";

/**
 * One harness process spoken to as newline-delimited JSON over stdio, the
 * transport every harness client shares. It owns the process and bounds every
 * wait on it: a request the harness does not answer in time ends the process,
 * a process that outlives its termination signal is killed outright, and when
 * it exits every pending request settles as unanswered. Ending it ends every
 * process it started too (`process-tree.ts`), and so does its own exit.
 */

/** A line longer than this is refused rather than buffered without bound. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Maximum stderr tail kept in memory when `captureStderr` is on. */
const MAX_STDERR_BYTES = 16 * 1024;
/**
 * How long stdout and stderr get to reach EOF after the harness and its tree
 * have exited before their readers are cancelled.
 */
const DEFAULT_EOF_GRACE_MS = 250;

/**
 * Append a chunk to a bounded stderr tail without allocating more than
 * `limit` bytes when a single chunk is larger than the window.
 */
export const appendStderrTail = (
  tail: Uint8Array,
  chunk: Uint8Array,
  limit = MAX_STDERR_BYTES,
): Uint8Array => {
  if (chunk.length === 0 || limit <= 0) {
    return limit <= 0 ? new Uint8Array(0) : tail;
  }
  if (chunk.length >= limit) {
    return chunk.slice(chunk.length - limit);
  }
  const combined = tail.length + chunk.length;
  if (combined <= limit) {
    const next = new Uint8Array(combined);
    next.set(tail);
    next.set(chunk, tail.length);
    return next;
  }
  const keepFromTail = limit - chunk.length;
  const next = new Uint8Array(limit);
  next.set(tail.subarray(tail.length - keepFromTail));
  next.set(chunk, keepFromTail);
  return next;
};

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * A harness's stderr tail as text, for classifying its errors. The tail can
 * start inside a character, so leading continuation bytes are skipped; bytes
 * that still are not UTF-8 read as "?" rather than failing the read.
 */
export const decodeStderrTail = (bytes: Uint8Array): string => {
  // UTF-8 continuation bytes are 0x80 to 0xBF.
  const isContinuation = (byte: number) => byte >= 0x80 && byte <= 0xbf;
  let start = 0;
  while (start < bytes.length && isContinuation(bytes[start] ?? 0)) {
    start += 1;
  }
  const body = bytes.subarray(start);
  return Result.try(() => STRICT_UTF8.decode(body)).unwrapOr(
    Array.from(body, (byte) =>
      String.fromCodePoint(byte < 0x80 ? byte : 0x3f),
    ).join(""),
  );
};

/**
 * The part of a stderr tail written from byte `start` of the stream on, as
 * text. `seen` counts every byte read; the tail holds the newest of them, so
 * bytes before its start that were dropped are simply absent.
 */
export const stderrTailSince = (
  tail: Uint8Array,
  seen: number,
  start: number,
): string =>
  decodeStderrTail(tail.subarray(Math.max(0, start - (seen - tail.length))));

export type HarnessProcessDeadlines = {
  /** How long a request waits for its answer before the process is ended. */
  requestMs: number;
  /**
   * How long a startup request waits instead (the first launch, connecting
   * stella's MCP server): a slow computer is not a hung harness. `requestMs`
   * when unset.
   */
  startupRequestMs?: number | undefined;
  /**
   * How long the process, and every process it started, gets to exit on
   * SIGTERM before SIGKILL.
   */
  terminateMs: number;
  /**
   * How long stdout and stderr get to reach EOF after the process and its
   * tree have ended before the readers are cancelled, so a detached process
   * that inherited a pipe cannot hold `exited` open indefinitely.
   */
  eofGraceMs?: number | undefined;
  /** Times the requests; the system's timers when unset. */
  schedule?: ScheduleTimeout | undefined;
};

type StartHarnessProcessOptions<TError> = {
  command: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  detached: Detached;
  deadlines: HarnessProcessDeadlines;
  /** Names the process in detached failures, e.g. `claude-cli`. */
  name: string;
  /** Which protocol the process speaks, and where its lines are logged. */
  protocol: { channel: ProtocolChannel; log: ProtocolLog };
  /** The failure of a request the harness can no longer answer. */
  unanswered: (reason: "closed" | "timed_out", message: string) => TError;
  /** One JSON value the harness wrote. */
  message: (value: unknown) => void;
  /** Pipe stderr into a bounded in-memory tail buffer for failure classification. */
  captureStderr?: boolean | undefined;
  /** The harness wrote something that is not a protocol message. */
  violation: (message: string) => void;
  exit: (exit: HarnessExit) => void;
};

/** A request owns its progress callback only while awaiting an answer. */
export type HarnessRequestProgress = { refresh: (() => void) | null };

type RequestDeadline =
  number | { idleMs: number; maxMs: number; progress: HarnessRequestProgress };

type ScheduleRequestDeadlineOptions = {
  schedule: ScheduleTimeout;
  expire: () => void;
  timeout: RequestDeadline;
};

const scheduleRequestDeadline = ({
  schedule,
  expire,
  timeout,
}: ScheduleRequestDeadlineOptions) => {
  if (typeof timeout === "number") {
    return schedule(expire, timeout);
  }
  const cancelLimit = schedule(expire, timeout.maxMs);
  let cancelIdle = schedule(() => expire(), timeout.idleMs);
  timeout.progress.refresh = () => {
    cancelIdle();
    cancelIdle = schedule(() => expire(), timeout.idleMs);
  };
  return () => {
    timeout.progress.refresh = null;
    cancelIdle();
    cancelLimit();
  };
};

type HarnessProcess<TId, TError> = {
  /** The harness process's id, for the desktop to track it. */
  pid: number;
  /** Writes one message; dropped once the process has exited. */
  write: (message: object) => void;
  /**
   * Writes `message` as the request `id` and waits for `settle` with that id,
   * the deadline, or the process's exit, whichever comes first.
   * Progress can postpone the idle deadline, never the overall deadline.
   */
  request: (
    id: TId,
    label: string,
    message: object,
    timeout?: RequestDeadline,
  ) => Promise<Result<unknown, TError>>;
  /** Answers the pending request `id`; false when none is pending. */
  settle: (id: TId, result: Result<unknown, TError>) => boolean;
  /** Settles when the process has exited, however that happened. */
  exited: Promise<HarnessExit>;
  /** A request went unanswered past its deadline, which ended the process. */
  missedDeadline: () => boolean;
  /** Bytes of stderr read so far (0 unless `captureStderr` was enabled). */
  stderrBytesSeen: () => number;
  /**
   * Stderr written from byte `start` on, as far as the in-memory tail still
   * holds it (empty unless `captureStderr` was enabled).
   */
  stderrSince: (start: number) => string;
  /** Ends stdin, which asks the harness to finish and exit. */
  closeInput: () => void;
  /**
   * SIGTERM to the process and every process it started, then SIGKILL once
   * the termination deadline passes.
   */
  kill: () => Promise<HarnessExit>;
};

const drainStream = async (
  stream: ReadableStream<Uint8Array>,
  cancels: (() => Promise<void>)[],
  onChunk: (chunk: Uint8Array) => void,
  onEof?: () => void,
): Promise<void> => {
  const control = { cancelled: false, finished: false };
  const reader = stream.getReader();
  try {
    cancels.push(async () => {
      if (control.finished) {
        return;
      }
      control.cancelled = true;
      await reader.cancel();
    });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      onChunk(value);
    }
    if (!control.cancelled) {
      onEof?.();
    }
  } finally {
    // Stops the producer on every early exit; a no-op after EOF.
    try {
      control.finished = true;
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
};

type SettleOutputOptions = {
  schedule: ScheduleTimeout;
  graceMs: number;
  detached: Detached;
  name: string;
};

const settleOutputWithin = async (
  reading: Promise<unknown>,
  cancels: readonly (() => Promise<void>)[],
  { schedule, graceMs, detached, name }: SettleOutputOptions,
): Promise<void> => {
  const grace = Promise.withResolvers<"timed_out">();
  const cancelGrace = schedule(() => grace.resolve("timed_out"), graceMs);
  const drained = await Promise.race([
    reading.then(() => "eof" as const),
    grace.promise,
  ]);
  cancelGrace();
  if (drained === "timed_out") {
    for (const cancel of cancels) {
      detached(cancel(), `${name}.cancel-output`);
    }
  }
};

/** Start the harness; refused when its executable is missing or cannot run. */
export const startHarnessProcess = <TId, TError>({
  command,
  cwd,
  env,
  detached,
  deadlines,
  name,
  protocol,
  unanswered,
  captureStderr = false,
  message,
  violation,
  exit,
}: StartHarnessProcessOptions<TError>): Result<
  HarnessProcess<TId, TError>,
  HarnessSpawnError
> => {
  const spawned = spawnHarnessProcessTree({
    command,
    cwd,
    env,
    terminateMs: deadlines.terminateMs,
    captureStderr,
  });
  if (Result.isError(spawned)) {
    return spawned;
  }
  const tree = spawned.value;
  const { child } = tree;
  const tap = protocolTap(protocol.log, {
    channel: protocol.channel,
    source: `pid=${String(child.pid)}`,
  });
  const pending = new Map<TId, (result: Result<unknown, TError>) => void>();
  const state = { closed: false, terminating: false, missedDeadline: false };

  /**
   * The one way the process is ended: SIGTERM to it and everything it
   * started, then SIGKILL to what is left by the deadline, so no wait on its
   * exit is unbounded.
   */
  const terminate = () => {
    if (state.closed || state.terminating) {
      return;
    }
    state.terminating = true;
    detached(tree.end(), `${name}.terminate`);
  };

  /**
   * Stdin is the only way to reach the harness. Once an operation on it
   * throws, nothing more can be sent, so the process is ended and its exit
   * settles every pending request; a throw racing an exit already under way
   * changes nothing, because that exit is reported through `exit` anyway.
   */
  const onInput = (operation: () => void) => {
    const done = Result.try(operation);
    if (Result.isError(done)) {
      terminate();
    }
  };

  const write = (outgoing: object) => {
    if (state.closed) {
      return;
    }
    onInput(() => {
      const line = JSON.stringify(outgoing);
      tap("out", line);
      detached(child.stdin.write(`${line}\n`), `${name}.write`);
      detached(child.stdin.flush(), `${name}.flush`);
    });
  };

  const dispatch = (line: string) => {
    if (state.closed || line.trim() === "") {
      return;
    }
    tap("in", line);
    const json = Result.try((): unknown => JSON.parse(line));
    if (Result.isError(json)) {
      violation("The harness wrote a line that is not JSON.");
      return;
    }
    // A message stella cannot handle fails the turn and ends the process: a
    // throw left here would stop the reading, and the harness would block on
    // a full pipe with the turn waiting on it.
    const handled = Result.try(() => {
      message(json.value);
    });
    if (Result.isError(handled)) {
      violation("Stella could not handle a message from the harness.");
      terminate();
    }
  };

  const lines = createLineReader({
    maxLineBytes: MAX_LINE_BYTES,
    line: dispatch,
    oversized: () => {
      violation("The harness wrote an oversized message.");
      terminate();
    },
  });
  const cancels: (() => Promise<void>)[] = [];
  const readStdout = drainStream(
    child.stdout,
    cancels,
    (value) => lines.push(value),
    () =>
      lines.end(
        protocol.channel === "claude-code"
          ? () =>
              violation("The harness wrote a message without a final newline.")
          : undefined,
      ),
  );

  // The newest bytes of stderr, decoded only when they are read. The tail
  // holds bytes [stderrSeen - stderrTail.length, stderrSeen) of the stream.
  let stderrTail: Uint8Array = new Uint8Array(0);
  let stderrSeen = 0;
  const stderrStream = child.stderr;
  const readStderr =
    captureStderr &&
    stderrStream !== undefined &&
    typeof stderrStream !== "number"
      ? drainStream(stderrStream, cancels, (value) => {
          stderrSeen += value.length;
          stderrTail = appendStderrTail(stderrTail, value);
        })
      : Promise.resolve();
  const reading = Promise.allSettled([readStdout, readStderr]);
  const exited = (async (): Promise<HarnessExit> => {
    await child.exited;
    // What it started goes with it, however it exited: a turn's end, a stop
    // or a crash leaves nothing running in the chat's folder. They may hold
    // its stdout, which ends only once they are gone.
    await tree.end();
    // A process that started its own session (`setsid`) is outside the tree
    // and can still hold a pipe open; bound the EOF wait so `exited` and
    // pending requests always settle.
    await settleOutputWithin(reading, cancels, {
      schedule: deadlines.schedule ?? scheduleTimeout,
      graceMs: deadlines.eofGraceMs ?? DEFAULT_EOF_GRACE_MS,
      detached,
      name,
    });
    state.closed = true;
    for (const settle of pending.values()) {
      settle(
        Result.err(
          unanswered("closed", "The harness exited before it answered."),
        ),
      );
    }
    pending.clear();
    const ended = {
      exitCode: child.exitCode,
      signal: child.signalCode === null ? null : String(child.signalCode),
    };
    exit(ended);
    return ended;
  })();

  return Result.ok({
    pid: child.pid,
    write,
    request: async (id, label, outgoing, timeout = deadlines.requestMs) => {
      if (state.closed) {
        return Result.err(unanswered("closed", "The harness is not running."));
      }
      const { promise, resolve } =
        Promise.withResolvers<Result<unknown, TError>>();
      pending.set(id, resolve);
      const { schedule = scheduleTimeout } = deadlines;
      const cancelDeadline = scheduleRequestDeadline({
        schedule,
        timeout,
        expire: () => {
          if (!pending.delete(id)) {
            return;
          }
          resolve(
            Result.err(
              unanswered(
                "timed_out",
                `The harness did not answer ${label} in time.`,
              ),
            ),
          );
          // A harness that stops answering cannot be trusted with the session.
          state.missedDeadline = true;
          terminate();
        },
      });
      write(outgoing);
      const result = await promise;
      cancelDeadline();
      return result;
    },
    settle: (id, result) => {
      const settle = pending.get(id);
      if (settle === undefined) {
        return false;
      }
      pending.delete(id);
      settle(result);
      return true;
    },
    exited,
    missedDeadline: () => state.missedDeadline,
    stderrBytesSeen: () => stderrSeen,
    stderrSince: (start) => stderrTailSince(stderrTail, stderrSeen, start),
    closeInput: () => {
      if (!state.closed) {
        onInput(() => {
          detached(child.stdin.end(), `${name}.close`);
        });
      }
    },
    kill: async () => {
      terminate();
      return exited;
    },
  });
};
