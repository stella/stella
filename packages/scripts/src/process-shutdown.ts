import { Result, TaggedError } from "better-result";

import type { WindowsProcessOwnership } from "./windows-process-ownership";

const SHUTDOWN_SIGNALS = [
  { signal: "SIGINT", number: 2 },
  { signal: "SIGTERM", number: 15 },
  { signal: "SIGHUP", number: 1 },
] as const;
const STOP_GRACE_MS = 1000;

class TestProcessSignalError extends TaggedError("TestProcessSignalError")<{
  message: string;
  cause: unknown;
}> {}

type OwnedTestProcess = {
  child: Pick<Bun.Subprocess, "pid" | "kill">;
  windowsProcesses?: WindowsProcessOwnership | undefined;
};

type AttachTestProcessShutdownOptions<Spawned extends OwnedTestProcess> = {
  spawn: () => Spawned;
  termination: "process" | "group";
  onWarning: (message: string) => void;
};

/**
 * Spawn a child and own its process tree until its pipes and exit have
 * settled. The stop-signal handlers are installed before `spawn` runs: a
 * signal that lands right after the spawn would otherwise meet the default
 * disposition, end this process without cleanup and orphan a detached child.
 * Bun dispatches signal handlers on a later tick, so they always see the child.
 */
export const attachTestProcessShutdown = <Spawned extends OwnedTestProcess>({
  spawn,
  termination,
  onWarning,
}: AttachTestProcessShutdownOptions<Spawned>) => {
  let spawned: Spawned | undefined;
  let exitCode: number | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let cleaned = false;
  const signalChild = (signal: NodeJS.Signals) => {
    if (spawned === undefined) {
      return;
    }
    const { child, windowsProcesses } = spawned;
    const signalled = Result.try({
      try: () => {
        if (termination === "group") {
          process.kill(-child.pid, signal);
          return Result.ok(undefined);
        }
        if (windowsProcesses !== undefined) {
          const windowsSignal = windowsProcesses.signal(signal);
          return windowsSignal.isErr()
            ? Result.err(
                new TestProcessSignalError({
                  message: windowsSignal.error.message,
                  cause: windowsSignal.error,
                }),
              )
            : Result.ok(undefined);
        }
        child.kill(signal);
        return Result.ok(undefined);
      },
      catch: (cause) =>
        new TestProcessSignalError({ message: String(cause), cause }),
    }).andThen((result) => result);
    if (
      signalled.isErr() &&
      !(
        signalled.error.cause instanceof Error &&
        "code" in signalled.error.cause &&
        signalled.error.cause.code === "ESRCH"
      )
    ) {
      onWarning(
        `Could not send ${signal} to test process ${child.pid}: ${signalled.error.message}`,
      );
    }
  };
  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    signalChild("SIGKILL");
  };
  const handlers = SHUTDOWN_SIGNALS.map(({ signal, number }) => {
    const handler = () => {
      if (exitCode !== undefined) {
        cleanup();
        process.exit(exitCode);
      }
      exitCode = 128 + number;
      signalChild(signal);
      escalation = setTimeout(() => {
        cleanup();
        process.exit(exitCode);
      }, STOP_GRACE_MS);
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  process.on("exit", cleanup);
  const dispose = () => {
    cleanup();
    clearTimeout(escalation);
    process.off("exit", cleanup);
    for (const { signal, handler } of handlers) {
      process.off(signal, handler);
    }
  };
  try {
    spawned = spawn();
  } finally {
    if (spawned === undefined) {
      dispose();
    }
  }
  return {
    ...spawned,
    exitCode: () => exitCode,
    dispose,
  };
};
