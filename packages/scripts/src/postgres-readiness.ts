import { startupWatch } from "./dev-readiness";

// Docker returns stdout and stderr separately. Both tails carry RFC3339Nano timestamps.
export const orderedPostgresLogs = (stdout: string, stderr: string) =>
  [stdout, stderr].join("\n").trim().split("\n").toSorted().join("\n");

type PostgresStartup = {
  step: string;
  ready: () => boolean;
  status: () => string | { error: string };
  logTail: () => string;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  intervalMs: number;
};

// Keep pg_isready authoritative. A Docker entrypoint can start and stop a
// temporary socket-only server before exposing the final TCP listener.
export const waitForTestPostgres = async ({
  step,
  ready,
  status,
  logTail,
  now,
  sleep,
  intervalMs,
}: PostgresStartup) => {
  const watch = startupWatch(now);
  let nextLogRead = -Infinity;
  let output = "";
  let tail = "";
  while (!ready()) {
    const state = status();
    if (typeof state !== "string") {
      return `${step} status check failed: ${state.error}`;
    }
    const stopped =
      state === "exited" || state === "dead" || state === "removing";
    // Avoid an extra Docker CLI invocation on every fast readiness probe.
    if (stopped || now() >= nextLogRead) {
      tail = logTail().trimEnd() || tail;
      const lines = tail.split("\n");
      // pg_isready can itself produce a fresh timestamped FATAL on every
      // connection while the server is starting or recovering.
      const line = lines.findLast(
        (entry) => entry.length > 0 && !entry.includes("FATAL:"),
      );
      if (line) {
        // Ignore the Docker timestamp and Postgres time/PID prefix on retries.
        output = line
          .replace(/^\d{4}-\d{2}-\d{2}T\S+ /u, "")
          .replace(/^\d{4}-\d{2}-\d{2} [^[]+\[\d+\] /u, "");
      }
      nextLogRead = now() + 2000;
    }
    const error = watch({
      step,
      state,
      output,
      lastLine: stopped ? tail : tail.split("\n").at(-1),
      failure: stopped
        ? `stopped before accepting connections (${state})`
        : undefined,
    });
    if (error) {
      return error;
    }
    await sleep(intervalMs);
  }
  return undefined;
};
