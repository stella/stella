import { panic, Result } from "better-result";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { Temporal } from "@stll/time";

import { DEV_STATE_DIR, devStatePath } from "./dev-runtime";

// Whether a running stack is idle. Its web and API servers each count the
// requests they answer and write the count to a file every minute, used or not.
// The runner adds up the time in which no count moved. A count that is missing,
// unreadable or no longer written proves nothing, so it never stops a stack.

/** Set on the servers of a stack that stops when unused: where they count. */
export const STACK_USE_ROOT_ENV = "STELLA_DEV_USE_ROOT";
/** Set on a runner whose stack stops when unused. */
export const STOP_UNUSED_ENV = "STELLA_DEV_STOP_UNUSED";
/** `agent:up -- --keep-running`: the stack runs until `agent:down`. */
export const KEEP_RUNNING_FLAG = "--keep-running";

export const UNUSED_LIMIT_MS = 2 * 60 * 60_000;
const WRITE_INTERVAL_MS = 60_000;
const FRESH_MS = 3 * WRITE_INTERVAL_MS;

const KEEP_RUNNING_FILE = "keep-running";
const STOPPED_UNUSED_FILE = "stopped-unused";
const COMMAND_USE_FILE = "use-command";
const SERVERS = ["api", "web"] as const;
type StackServer = (typeof SERVERS)[number];
const serverUseFile = (server: StackServer) => `use-${server}`;

const writeState = (rootDir: string, fileName: string, contents: string) => {
  mkdirSync(path.join(rootDir, DEV_STATE_DIR), { recursive: true });
  const filePath = devStatePath(rootDir, fileName);
  const temporary = `${filePath}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, contents);
  renameSync(temporary, filePath);
};

/** What the runner sees: `null` when it cannot tell whether the stack is used. */
export const readStackUse = (rootDir: string): string | null => {
  const now = Temporal.Now.instant().epochMilliseconds;
  const read = Result.try(() => {
    const counts = SERVERS.map((server) => {
      const filePath = devStatePath(rootDir, serverUseFile(server));
      const count = readFileSync(filePath, "utf-8").trim();
      return now - statSync(filePath).mtimeMs <= FRESH_MS &&
        /^\d+$/u.test(count)
        ? count
        : null;
    });
    const commandFile = devStatePath(rootDir, COMMAND_USE_FILE);
    const command = existsSync(commandFile)
      ? readFileSync(commandFile, "utf-8")
      : "";
    return counts.includes(null) ? null : [...counts, command].join(" ");
  });
  return read.unwrapOr(null);
};

export type UnusedTime = { unusedMs: number; use: string | null };

type AddUnusedTimeOptions = {
  elapsedMs: number;
  /** Longest gap between two looks that counts: a computer that slept, or
   * was too busy to look, does not make the stack unused. */
  maxStepMs: number;
  previous: UnusedTime;
  use: string | null;
};

export const addUnusedTime = ({
  elapsedMs,
  maxStepMs,
  previous,
  use,
}: AddUnusedTimeOptions): UnusedTime => {
  if (use === null) {
    return previous;
  }
  return use === previous.use
    ? { unusedMs: previous.unusedMs + Math.min(elapsedMs, maxStepMs), use }
    : { unusedMs: 0, use };
};

type IsStackUnusedOptions = {
  keepRunning: boolean;
  time: UnusedTime;
  use: string | null;
};

export const isStackUnused = ({
  keepRunning,
  time,
  use,
}: IsStackUnusedOptions) =>
  !keepRunning &&
  use !== null &&
  use === time.use &&
  time.unusedMs >= UNUSED_LIMIT_MS;

/** Whether `agent:up` started this runner, for a stack that can count its use. */
export const stackStopsUnused = (
  env: Readonly<Record<string, string | undefined>>,
  hasBothServers: boolean,
) => env[STOP_UNUSED_ENV] === "true" && hasBothServers;

type WatchStackUseOptions = {
  maxStepMs: number;
  now?: () => number;
  rootDir: string;
  stopsUnused: boolean;
};

/**
 * Starts to watch a new stack. Each call looks once and tells whether to stop
 * it, which it also records for the next command.
 */
export const watchStackUse = ({
  maxStepMs,
  now = () => performance.now(),
  rootDir,
  stopsUnused,
}: WatchStackUseOptions): (() => boolean) => {
  if (!stopsUnused) {
    return () => false;
  }
  resetStackUse(rootDir);
  let time: UnusedTime = { unusedMs: 0, use: null };
  let lastLookAt = now();
  return () => {
    const lookAt = now();
    const use = readStackUse(rootDir);
    time = addUnusedTime({
      elapsedMs: lookAt - lastLookAt,
      maxStepMs,
      previous: time,
      use,
    });
    lastLookAt = lookAt;
    const unused = isStackUnused({
      keepRunning: isKeptRunning(rootDir),
      time,
      use,
    });
    if (unused) {
      writeState(rootDir, STOPPED_UNUSED_FILE, "");
    }
    return unused;
  };
};

/** Drops what an earlier stack of this checkout counted. */
export const resetStackUse = (rootDir: string) => {
  for (const fileName of [
    ...SERVERS.map(serverUseFile),
    COMMAND_USE_FILE,
    STOPPED_UNUSED_FILE,
  ]) {
    rmSync(devStatePath(rootDir, fileName), { force: true });
  }
};

/** An `agent:` command is use, also one that sends the stack no request. */
export const recordCommandUse = (rootDir: string) => {
  writeState(
    rootDir,
    COMMAND_USE_FILE,
    String(Temporal.Now.instant().epochMilliseconds),
  );
};

export const setKeepRunning = (rootDir: string, keep: boolean) => {
  if (keep) {
    writeState(rootDir, KEEP_RUNNING_FILE, "");
    return;
  }
  rmSync(devStatePath(rootDir, KEEP_RUNNING_FILE), { force: true });
};

export const isKeptRunning = (rootDir: string) =>
  existsSync(devStatePath(rootDir, KEEP_RUNNING_FILE));

export const wasStoppedUnused = (rootDir: string) =>
  existsSync(devStatePath(rootDir, STOPPED_UNUSED_FILE));

type CountStackUseOptions = {
  /** Whether a request or socket is open now: a stream counts as use. */
  isBusy: () => boolean;
  rootDir: string;
  /** Repeats the write; a test repeats it itself. */
  schedule?: (write: () => void) => void;
  server: StackServer;
};

const everyMinute = (write: () => void) => {
  setInterval(write, WRITE_INTERVAL_MS).unref();
};

/** Writes this server's count every minute; returns what counts a request. */
export const countStackUse = ({
  isBusy,
  rootDir,
  schedule = everyMinute,
  server,
}: CountStackUseOptions) => {
  let count = 0;
  const write = () => {
    if (isBusy()) {
      count += 1;
    }
    // An unwritten count grows stale, and a stale count never stops a stack.
    const written = Result.try(() =>
      writeState(rootDir, serverUseFile(server), String(count)),
    );
    if (written.isErr()) {
      console.warn(
        `Cannot record that the ${server} is in use:`,
        written.error,
      );
    }
  };
  write();
  schedule(write);
  return () => {
    count += 1;
  };
};

/** Where this server counts, `undefined` when its stack does not count. */
export const stackUseRoot = () => process.env[STACK_USE_ROOT_ENV];

/** Whether a server answers a request or holds a socket now. */
export const isServing = (server: unknown) =>
  isRecord(server) &&
  Number(server["pendingRequests"]) + Number(server["pendingWebSockets"]) > 0;

/** Asked by the runner itself and by load balancers, not by a user. */
const PROBE_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/live",
  "/ready",
  "/started",
]);

type Handler = (this: unknown, request: Request, ...rest: unknown[]) => unknown;
const isHandler = (value: unknown): value is Handler =>
  typeof value === "function";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Response);

/** `Bun.serve` options whose handlers call `onUse` for all but the probes. */
export const countServedRequests = (
  options: unknown,
  onUse: () => void,
): Record<string, unknown> => {
  if (!isRecord(options)) {
    return panic("Bun.serve takes an options object");
  }
  const counted = (value: unknown): unknown => {
    if (isHandler(value)) {
      return function countedHandler(
        this: unknown,
        request: Request,
        ...rest: unknown[]
      ) {
        if (!PROBE_PATHS.has(new URL(request.url).pathname)) {
          onUse();
        }
        return Reflect.apply(value, this, [request, ...rest]);
      };
    }
    return isRecord(value)
      ? Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [key, counted(entry)]),
        )
      : value;
  };
  return {
    ...options,
    fetch: counted(options["fetch"]),
    routes: counted(options["routes"]),
  };
};
