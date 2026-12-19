/**
 * `wrong-deployment`: readiness answered for another commit or environment,
 * which no recovery makes the proved deployment again.
 */
export type ReadinessSample =
  | { status: "ready" }
  | { status: "not-ready" }
  | { status: "wrong-deployment" };

export const surfaces = ["api", "web"] as const;
type Surface = (typeof surfaces)[number];

export type ReadinessSource = (options: {
  surface: Surface;
  timeoutMs: number;
}) => Promise<ReadinessSample>;

type ReadinessOptions = {
  read: ReadinessSource;
  now: () => number;
  sleep: (durationMs: number) => Promise<void>;
  deadlineMs: number;
  intervalMs: number;
  readTimeoutMs: number;
  /**
   * How long readiness may stay away before the proof counts as interrupted.
   * A replaced task that comes back serving the same deployment within it is
   * a recovered gap, not an interruption.
   */
  gapToleranceMs: number;
};

export type Gap = { surface: Surface; durationMs: number };
export type ReadinessMonitorOutcome = {
  status: "ready" | "environment-interrupted";
  gaps: readonly Gap[];
};

type ReadinessMonitorOptions = ReadinessOptions & {
  signal: AbortSignal;
};

export const monitorStagingReadiness = async ({
  read,
  now,
  sleep,
  deadlineMs,
  intervalMs,
  readTimeoutMs,
  gapToleranceMs,
  signal,
}: ReadinessMonitorOptions): Promise<ReadinessMonitorOutcome> => {
  const gaps: Gap[] = [];
  const open = new Map<Surface, number>();
  const interrupted = (): ReadinessMonitorOutcome => ({
    status: "environment-interrupted",
    gaps: [
      ...gaps,
      ...Array.from(open, ([surface, start]) => ({
        surface,
        durationMs: now() - start,
      })),
    ],
  });
  // The signal can fire during any read or pause, so it is asked each time.
  const stopping = () => signal.aborted;
  while (now() < deadlineMs) {
    const finalCheck = stopping();
    const start = now();
    const timeoutMs = Math.min(readTimeoutMs, deadlineMs - start);
    // Timestamp each answer separately so a slow peer cannot extend a recovered gap.
    const samples = await Promise.all(
      surfaces.map(async (surface) => {
        const sample = await read({ surface, timeoutMs });
        return { surface, sample, end: now() };
      }),
    );
    let lost = false;
    for (const { surface, sample, end } of samples) {
      // A timeout spent the whole request without an answer.
      const since = open.get(surface) ?? start;
      if (sample.status !== "ready") {
        open.set(surface, since);
        lost ||=
          sample.status === "wrong-deployment" || end - since > gapToleranceMs;
      } else if (open.delete(surface)) {
        const durationMs = end - since;
        gaps.push({ surface, durationMs });
        lost ||= durationMs > gapToleranceMs;
      }
    }
    if (lost || now() >= deadlineMs) {
      return interrupted();
    }
    if (open.size === 0) {
      if (finalCheck) {
        return { status: "ready", gaps };
      }
      if (stopping()) {
        continue;
      }
    }
    await sleep(Math.min(intervalMs, deadlineMs - now()));
  }
  return interrupted();
};

export type ProofEnvironment =
  | ReadinessMonitorOutcome["status"]
  | "recovered"
  | "proof-tooling-failure"
  | "environment-unavailable";

type ProofVerdict = { description: string } & (
  | { state: "success" | "failure" }
  | { state: "error"; status: Exclude<ProofEnvironment, "ready" | "recovered"> }
);

export const isRepeatAttempt = (attempt: string | undefined) =>
  Number(attempt) > 1;

export const stagingProofVerdict = (
  env: Readonly<Record<string, string | undefined>>,
): ProofVerdict => {
  const run = env["GITHUB_RUN_ID"] ?? "unknown";
  const readiness = env["PROOF_READINESS"];
  const environment = env["PROOF_ENVIRONMENT"];
  if (
    !readiness ||
    readiness === "proof-tooling-failure" ||
    environment === "proof-tooling-failure" ||
    (readiness === "ready" && !environment)
  ) {
    return {
      state: "error",
      status: "proof-tooling-failure",
      description: `Staging proof tooling failure: ${run}`,
    };
  }
  if (readiness !== "ready") {
    return {
      state: "error",
      status: "environment-unavailable",
      description: `Staging environment unavailable; rerun proof: ${run}`,
    };
  }
  const gaps = env["PROOF_GAPS"];
  // A candidate that stops its own server would look interrupted on every
  // attempt, so the repeat names the gap as a failure.
  const interrupted =
    gaps && isRepeatAttempt(env["GITHUB_RUN_ATTEMPT"])
      ? ({
          state: "failure",
          description: `Staging readiness gap: ${gaps} (run ${run})`,
        } as const)
      : ({
          state: "error",
          status: "environment-interrupted",
          description: `Staging environment interrupted; rerun proof: ${run}`,
        } as const);
  if (environment !== "ready" && environment !== "recovered") {
    return interrupted;
  }
  if (
    [
      "WEB_SMOKE",
      "RESPONSE_POLICY",
      "API_SMOKE",
      "DEPLOYED_JOURNEYS",
      "MOCK_JOURNEYS",
      "JOB_STATUS",
    ].every((key) => env[key] === "success")
  ) {
    const corpus = env["CORPUS_PREFLIGHT"];
    const mcp = env["MCP_SMOKE"];
    if (corpus === "success" && mcp === "success") {
      return {
        state: "success",
        description: `Staging smoke success: run ${run}`,
      };
    }
    if (
      corpus === "success" &&
      env["CORPUS_DECLARED_GAP"] === "true" &&
      mcp === "skipped"
    ) {
      return {
        state: "success",
        description: `Staging smoke success, corpus_reads=search-only: run ${run}`,
      };
    }
    if (
      corpus === "failure" &&
      env["CORPUS_SEARCH_WAIVED"] === "true" &&
      mcp === "skipped"
    ) {
      return {
        state: "success",
        description: `waived: corpus-search (${env["WAIVE_REASON"] ?? "no reason given"})`,
      };
    }
  }
  return environment === "recovered"
    ? interrupted
    : { state: "failure", description: `Staging smoke failure: run ${run}` };
};
