// CI installs retain verbose evidence. Budgets warn; only a lack of progress
// kills the installer. The job deadline bounds the complete operation.
// Only built-ins and the dependency-free exit-status owner are reachable before
// dependencies exist.
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { cpus, homedir } from "node:os";
import path from "node:path";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { parseInstallFlags } from "./ci-install-store";

const INSTALL_WARNING_BUDGET_MS = 120_000;
// Windows Bun 1.4.3 completed 1,680 extractions from a 2,502-package resolved
// graph before a cold install reached 120 s. Linear projection is 179 s;
// 240 s adds 34% margin.
// Count all packages conservatively, including those skipped on this platform.
const WINDOWS_COLD_INSTALL_WARNING_BUDGET_MS = 240_000;

class CiInstallConfigError extends Error {
  override name = "CiInstallConfigError";
  readonly _tag = "CiInstallConfigError";
}

export const installWarningBudgetMs = (
  platform: NodeJS.Platform,
  requested?: string,
) => {
  const maximum =
    platform === "win32"
      ? WINDOWS_COLD_INSTALL_WARNING_BUDGET_MS
      : INSTALL_WARNING_BUDGET_MS;
  if (requested === undefined || requested === "") {
    return maximum;
  }
  const budget = Number(requested);
  if (
    !/^[1-9]\d*$/u.test(requested) ||
    !Number.isSafeInteger(budget) ||
    budget > maximum
  ) {
    throw new CiInstallConfigError(
      "Installer budget must be positive integer milliseconds within the platform limit",
    );
  }
  return budget;
};
const CONSOLE_TAIL_BYTES = 4096;
// Across 40 healthy timestamped CI installs (26 store hits and 14 cold), the
// largest progress gap was 632 ms and the slowest cold install took 18.2 s.
// A 60 s no-progress window therefore leaves ample headroom without relying on
// buffered console gaps; the single retry remains the recovery boundary.
export const INSTALL_STALL_MS = 60_000;

// Bun's default HTTP idle timeout can outlive the install watchdog. Give its
// per-request retries a chance to recover before the whole attempt goes idle.
const INSTALL_HTTP_ENV = {
  BUN_CONFIG_HTTP_IDLE_TIMEOUT: "10",
  BUN_CONFIG_HTTP_RETRY_COUNT: "2",
  BUN_CONFIG_HTTP_RETRY_BACKOFF: "500",
  BUN_CONFIG_MAX_HTTP_REQUESTS: "32",
};
const INSTALL_RETRY_BACKOFF_MS = {
  stall: 1000,
  // Bun's own retries end within seconds; give a rate limit time to pass.
  transport: 15_000,
} as const;

export type InstallRestoreOutcome = "hit" | "cold" | "partial" | "uncached";

export const parseInstallRestoreOutcome = (
  value: string | undefined,
): InstallRestoreOutcome => {
  switch (value) {
    case "hit":
    case "cold":
    case "partial":
    case "uncached":
      return value;
    case undefined:
      return "cold";
    default:
      throw new CiInstallConfigError("Invalid installer cache restore outcome");
  }
};

type RetryableInstallFailure = keyof typeof INSTALL_RETRY_BACKOFF_MS;

export type InstallAttemptResult = {
  exitCode: number;
  failure: "none" | RetryableInstallFailure | "final";
};

// The errors Bun ends an install with once its own request retries are spent.
const TRANSPORT_ERROR =
  /^error: (?:(?:ConnectionClosed|ConnectionRefused|DNSResolveFailed|Timeout) downloading |GET \S+ - (?:429|5\d\d)$)/u;

/**
 * Whether the registry could not be reached or refused to serve. Any other
 * error (integrity, lock, missing package, script) fails the same way again.
 */
export const isTransportFailure = (log: string): boolean => {
  const errors = log
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("error:"));
  return (
    errors.length > 0 && errors.every((line) => TRANSPORT_ERROR.test(line))
  );
};

export const retryInstall = async (
  run: (attempt: number) => Promise<InstallAttemptResult>,
  beforeRetry?: (failure: RetryableInstallFailure) => Promise<void>,
) => {
  const first = await run(1);
  if (first.failure === "none" || first.failure === "final") {
    return { ...first, retriedAfter: undefined };
  }
  await beforeRetry?.(first.failure);
  const second = await run(2);
  return { ...second, retriedAfter: first.failure };
};

const retryAnnotation = ({
  failure,
  retriedAfter,
}: Awaited<ReturnType<typeof retryInstall>>) => {
  if (failure === "stall" || failure === "transport") {
    return { level: "error", title: `install-${failure}` };
  }
  return retriedAfter !== undefined && failure === "none"
    ? { level: "warning", title: `install-${retriedAfter}-retried` }
    : undefined;
};

type InstallWatchdogOptions = {
  budgetMs: number;
  stallMs: number;
  now: () => number;
  warn: () => void;
  kill: () => void;
};

export const createInstallWatchdog = ({
  budgetMs,
  stallMs,
  now,
  warn,
  kill,
}: InstallWatchdogOptions) => {
  const started = now();
  let progressAt = started;
  let warned = false;
  let stalled = false;
  let maximumGap = 0;
  const warning = () => {
    if (!warned && now() - started >= budgetMs) {
      warned = true;
      warn();
    }
  };
  return {
    progress: () => {
      maximumGap = Math.max(maximumGap, now() - progressAt);
      progressAt = now();
    },
    maximumGapMs: () => Math.max(maximumGap, now() - progressAt),
    finish: warning,
    wasStalled: () => stalled,
    idleMs: () => now() - progressAt,
    tick: () => {
      warning();
      if (!stalled && now() - progressAt >= stallMs) {
        stalled = true;
        kill();
      }
    },
  };
};

// Only inspect the store when output has stopped. Include metadata as well as
// sizes so extraction and hardlinking count as progress without console output.
export const installStoreProgress = async (
  roots: readonly string[],
  active = () => true,
) => {
  let files = 0;
  let bytes = 0;
  let modified = 0;
  let newest = 0;
  const pending = [...roots];
  for (const directory of pending) {
    if (!active()) {
      break;
    }
    try {
      const directoryMetadata = await stat(directory);
      modified += directoryMetadata.mtimeMs;
      newest = Math.max(newest, directoryMetadata.mtimeMs);
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!active()) {
          break;
        }
        const filename = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          continue;
        }
        const metadata = await stat(filename);
        files += 1;
        bytes += metadata.size;
        modified += metadata.mtimeMs;
        newest = Math.max(newest, metadata.mtimeMs);
        if (entry.isDirectory()) {
          pending.push(filename);
        }
      }
    } catch (error) {
      // Extraction can rename/remove a path while it is sampled.
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      )) {
        throw error;
      }
    }
  }
  return { signature: `${files}:${bytes}:${modified}`, newest };
};

// Bun returns null at runtime for ordinary exits despite its signalCode type.
const installTerminationSignal = (signal: string | number | null | undefined) =>
  signal ?? undefined;

type LoggedInstallOptions = {
  command: readonly string[];
  env?: NodeJS.ProcessEnv;
  beforeRetry?: (failure: RetryableInstallFailure) => Promise<void>;
  logFile: string;
  budgetMs?: number;
  stallMs?: number;
  restoreOutcome?: InstallRestoreOutcome;
  storeKey?: string | undefined;
  progressRoots?: readonly string[];
  report?: (message: string) => void;
  now?: () => number;
  record?: (descriptor: number, chunk: Uint8Array) => void;
  sampleStore?: typeof installStoreProgress;
  inspectProcess?: (pid: number) => Promise<string>;
  scheduleInterval?: (callback: () => void, milliseconds: number) => () => void;
  spawn?: (command: readonly string[]) => {
    pid: number;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exited: Promise<number>;
    exitCode: number | null;
    signalCode: string | number | null;
    kill: (signal: NodeJS.Signals) => void;
  };
};

const STALL_INSPECTION_TIMEOUT_MS = 1000;

const inspectStalledProcess = async (pid: number) => {
  if (process.platform === "win32") {
    return "Process wait-channel sampling is unavailable on Windows.\n";
  }
  // Inspect the installer's threads without walking the package cache or
  // including command-line arguments in the diagnostic.
  const columns =
    process.platform === "linux"
      ? ["-L", "-o", "pid=,tid=,ppid=,stat=,wchan:32=,comm="]
      : ["-o", "pid=,ppid=,stat=,wchan=,comm="];
  const inspection = Bun.spawn({
    cmd: ["ps", ...columns, "-p", String(pid)],
    stdout: "pipe",
    stderr: "pipe",
  });
  let evidence = "";
  const record = (chunk: Uint8Array) => {
    const remaining = CONSOLE_TAIL_BYTES - evidence.length;
    if (remaining > 0) {
      evidence += Buffer.from(chunk.subarray(0, remaining)).toString();
    }
  };
  const completed = Promise.all([
    inspection.stdout.pipeTo(new WritableStream({ write: record })),
    inspection.stderr.pipeTo(new WritableStream({ write: record })),
    inspection.exited,
  ]).then(() => "");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const note = await Promise.race([
      completed,
      new Promise<string>((resolve) => {
        timeout = setTimeout(() => {
          inspection.kill("SIGKILL");
          resolve(
            `Process inspection timed out after ${STALL_INSPECTION_TIMEOUT_MS} ms.\n`,
          );
        }, STALL_INSPECTION_TIMEOUT_MS);
      }),
    ]);
    return `Process wait channels (ps ${columns.join(" ")}):\n${evidence}${note}`;
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    void completed.catch(() => undefined);
  }
};

const spawnInstallAttempt = (
  command: readonly string[],
  spawn: NonNullable<LoggedInstallOptions["spawn"]>,
) => {
  const child = spawn(command);
  const completion = new AbortController();
  let stallTermination: "none" | "requested" = "none";
  let cancelTimer: (() => void) | undefined;
  let sampling: Promise<void> | undefined;
  let inspection:
    | Promise<{ status: "completed" } | { status: "failed"; error: unknown }>
    | undefined;
  return {
    child,
    completion,
    terminateStalledChild: () => {
      if (child.exitCode !== null) {
        return;
      }
      stallTermination = "requested";
      child.kill("SIGKILL");
    },
    wasTerminatedForStall: () => stallTermination === "requested",
    get sampling() {
      return sampling;
    },
    setSampling: (probe: Promise<void> | undefined) => {
      sampling = probe;
    },
    setInspection: (capture: Promise<void>) => {
      inspection = capture
        .then(() => ({ status: "completed" }) as const)
        .catch((error: unknown) => ({ status: "failed", error }) as const);
    },
    setCancelTimer: (cancel: () => void) => {
      cancelTimer = cancel;
    },
    dispose: async () => {
      completion.abort();
      cancelTimer?.();
      try {
        await sampling;
        const outcome = await inspection;
        if (outcome?.status === "failed") {
          throw outcome.error;
        }
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
    },
  };
};

const readLogFrom = (descriptor: number, start: number) => {
  const log = Buffer.alloc(fstatSync(descriptor).size - start);
  readSync(descriptor, log, 0, log.length, start);
  return log.toString();
};

type AttemptFailureOptions = {
  exitCode: number;
  stalled: boolean;
  signal: string | number | undefined;
  readLog: () => string;
};

const attemptFailure = ({
  exitCode,
  stalled,
  signal,
  readLog,
}: AttemptFailureOptions): InstallAttemptResult["failure"] => {
  if (exitCode === 0) {
    return "none";
  }
  if (stalled) {
    return "stall";
  }
  return signal === undefined && isTransportFailure(readLog())
    ? "transport"
    : "final";
};

export const runLoggedInstall = async ({
  command,
  env,
  beforeRetry,
  logFile,
  budgetMs = installWarningBudgetMs(process.platform),
  stallMs = INSTALL_STALL_MS,
  restoreOutcome = "cold",
  storeKey = "uncached:filtered-install",
  progressRoots = [
    process.env["BUN_INSTALL_CACHE_DIR"] ??
      path.join(homedir(), ".bun/install/cache"),
    path.join(process.cwd(), "node_modules"),
  ],
  report = (message) => {
    process.stdout.write(message);
  },
  now = Date.now,
  record: write = (descriptor, chunk) => {
    writeSync(descriptor, chunk);
  },
  sampleStore = installStoreProgress,
  inspectProcess = inspectStalledProcess,
  scheduleInterval = (callback, milliseconds) => {
    const timer = setInterval(callback, milliseconds);
    return () => {
      clearInterval(timer);
    };
  },
  spawn = (spawnCommand) =>
    Bun.spawn({
      cmd: [...spawnCommand],
      ...(env === undefined ? {} : { env }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }),
}: LoggedInstallOptions) => {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const descriptor = openSync(logFile, "w+");
  const started = now();
  const record = (chunk: string | Uint8Array) => {
    write(descriptor, typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  };
  const summary = (message: string) => {
    record(message);
    report(message);
  };
  try {
    const runAttempt = async (
      attempt: number,
    ): Promise<InstallAttemptResult> => {
      const attemptStarted = now();
      const attemptLogStart = fstatSync(descriptor).size;
      const attemptScope = spawnInstallAttempt(command, spawn);
      const { child, completion } = attemptScope;
      try {
        let previousStore: string | undefined;
        let lastProbe = attemptStarted;
        let probeDurationMs: number | undefined;
        const watchdog = createInstallWatchdog({
          budgetMs,
          stallMs,
          now,
          warn: () =>
            summary(
              `::warning title=install-budget::kind=infra class=${restoreOutcome === "cold" ? "install-cold-budget" : "install-budget"} ${telemetry()}\n`,
            ),
          kill: () => {
            const inspection = (async () => {
              let evidence: string;
              try {
                evidence = await inspectProcess(child.pid);
              } catch (error) {
                evidence = `Process inspection failed: ${String(error)}\n`;
              }
              try {
                summary(
                  `::group::Stalled install process evidence\nStore probe: ${previousStore ?? "unavailable"} (entries:bytes:mtime sum), duration_ms=${probeDurationMs ?? "unavailable"}\n${evidence}::endgroup::\n`,
                );
              } finally {
                attemptScope.terminateStalledChild();
              }
            })();
            attemptScope.setInspection(inspection);
          },
        });
        const telemetry = () =>
          `restore=${restoreOutcome} key=${storeKey} attempt=${attempt} install_ms=${now() - started} budget_ms=${budgetMs} stall_ms=${stallMs} max_progress_gap_ms=${watchdog.maximumGapMs()}`;
        summary(
          `Install started; warning budget ${budgetMs} ms; ${telemetry()}; log ${logFile}\n`,
        );
        const probeStore = async () => {
          try {
            const store = await sampleStore(
              progressRoots,
              () => !completion.signal.aborted,
            );
            if (completion.signal.aborted) {
              return;
            }
            if (
              (previousStore !== undefined &&
                store.signature !== previousStore) ||
              (store.newest >= attemptStarted && previousStore === undefined)
            ) {
              watchdog.progress();
            }
            previousStore = store.signature;
            probeDurationMs = now() - lastProbe;
            watchdog.tick();
          } catch (error) {
            // An unreadable store cannot prove a stall. Keep the job deadline and
            // surface the failed probe rather than killing a progressing install.
            if (!completion.signal.aborted) {
              summary(
                `::warning title=install-progress-probe::${String(error)}\n`,
              );
            }
          } finally {
            attemptScope.setSampling(undefined);
          }
        };
        attemptScope.setCancelTimer(
          scheduleInterval(
            () => {
              if (
                completion.signal.aborted ||
                attemptScope.sampling !== undefined
              ) {
                return;
              }
              watchdog.finish();
              const probeInterval = Math.min(10_000, stallMs / 2);
              if (watchdog.idleMs() < probeInterval) {
                watchdog.tick();
                return;
              }
              if (now() - lastProbe < probeInterval) {
                return;
              }
              lastProbe = now();
              attemptScope.setSampling(probeStore());
            },
            Math.min(1000, stallMs / 2),
          ),
        );
        const output = (chunk: Uint8Array) => {
          if (chunk.byteLength > 0) {
            watchdog.progress();
          }
          record(chunk);
        };
        // Verbose extraction can emit hundreds of thousands of lines. Keep the
        // artifact complete without coupling install throughput to the CI console.
        await Promise.all([
          child.stdout.pipeTo(new WritableStream({ write: output })),
          child.stderr.pipeTo(new WritableStream({ write: output })),
          child.exited,
        ]);
        watchdog.finish();
        const exitCode = childExitStatus(child);
        if (exitCode !== 0) {
          const size = fstatSync(descriptor).size;
          const length = Math.min(size, CONSOLE_TAIL_BYTES);
          const tail = Buffer.alloc(length);
          readSync(descriptor, tail, 0, length, size - length);
          report(`Installer log tail:\n${tail.toString()}\n`);
        }
        const signal = installTerminationSignal(child.signalCode);
        const stalled = attemptScope.wasTerminatedForStall() && exitCode !== 0;
        if (signal !== undefined && !stalled) {
          summary(
            `::error title=install-signal::kind=infra class=install-signal ${telemetry()} signal=${signal}\n`,
          );
        }
        summary(
          `Install finished; exit ${exitCode}; signal ${signal ?? "none"}; ${telemetry()}\n`,
        );
        return {
          exitCode,
          failure: attemptFailure({
            exitCode,
            stalled,
            signal,
            readLog: () => readLogFrom(descriptor, attemptLogStart),
          }),
        };
      } finally {
        await attemptScope.dispose();
      }
    };
    const result = await retryInstall(runAttempt, beforeRetry);
    const annotation = retryAnnotation(result);
    if (annotation !== undefined) {
      summary(
        `::${annotation.level} title=${annotation.title}::kind=infra class=${annotation.title} restore=${restoreOutcome} key=${storeKey} install_ms=${now() - started}\n`,
      );
    }
    return result.exitCode;
  } finally {
    closeSync(descriptor);
  }
};

if (import.meta.main) {
  const [logFile, ...args] = process.argv.slice(2);
  if (logFile === undefined || logFile === "") {
    console.error(
      "Usage: bun scripts/ci-install.ts <log-file> [install flags]",
    );
    process.exit(1);
  }
  const flags =
    args.length > 0
      ? args
      : parseInstallFlags(process.env["STELLA_CI_INSTALL_FLAGS"]);
  // Report once outside the retry loop. Diagnostics must never block an install.
  try {
    const model = cpus()[0]?.model.replace(/\s+/gu, " ").trim();
    console.log(`ci-processor=${model || "unknown"}`);
  } catch {
    // The host may not expose processor information.
  }
  process.exitCode = await runLoggedInstall({
    command: [process.execPath, "install", "--verbose", ...flags],
    env: { ...process.env, ...INSTALL_HTTP_ENV },
    beforeRetry: async (failure) => {
      await Bun.sleep(INSTALL_RETRY_BACKOFF_MS[failure]);
    },
    logFile,
    restoreOutcome: parseInstallRestoreOutcome(
      process.env["STELLA_CI_INSTALL_RESTORE"],
    ),
    storeKey: process.env["STELLA_CI_INSTALL_KEY"],
    budgetMs: installWarningBudgetMs(
      process.platform,
      process.env["STELLA_CI_INSTALL_BUDGET_MS"],
    ),
  });
}
