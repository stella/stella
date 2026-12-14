import { existsSync } from "node:fs";
import { appendFile, readFile, rename, rm, writeFile } from "node:fs/promises";

import {
  ApiDeploymentMismatchError,
  readApiDeployment,
  readDeploymentProbePolicy,
} from "./check-api-deployment";
import { readStagingEcsReadiness } from "./staging-ecs-readiness";
import {
  type Gap,
  isRepeatAttempt,
  monitorStagingReadiness,
  type ProofEnvironment,
  type ReadinessMonitorOutcome,
  type ReadinessSample,
  type ReadinessSource,
  stagingProofVerdict,
  surfaces,
} from "./staging-proof-readiness";

const MONITOR_DEADLINE_MS = 180 * 60_000;
const SAMPLE_INTERVAL_MS = 10_000;
const READ_TIMEOUT_MS = 10_000;
// A replaced task (a Spot reclaim, a failed health check) is back in well under
// a minute; readiness away for longer interrupts the proof.
const READINESS_GAP_TOLERANCE_MS = 60_000;
// Finishing waits for the monitor's verdict, which a gap open at the end of the
// journeys may take the whole tolerance plus one read and one interval to reach.
const FINISH_DEADLINE_MS =
  READINESS_GAP_TOLERANCE_MS + READ_TIMEOUT_MS + SAMPLE_INTERVAL_MS + 15_000;

type ReadStagingReadinessOptions = {
  surface: Gap["surface"];
  url: URL;
  headers: Headers;
  expectedCommit: string;
  timeoutMs: number;
};

// Kept dependency-free so the workflow can preserve its own tooling across checkout.
export const readStagingReadiness = async ({
  surface,
  url,
  headers,
  expectedCommit,
  timeoutMs,
}: ReadStagingReadinessOptions): Promise<ReadinessSample> => {
  try {
    const probe = await readApiDeployment({
      url,
      headers,
      timeoutMs,
      expectedEnvironment: surface === "api" ? "staging" : undefined,
    });
    if (probe.commit !== expectedCommit) {
      return { status: "wrong-deployment" };
    }
    if (probe.statusCode !== 200) {
      return { status: "not-ready" };
    }
    // The web marker contains the commit only. The API also declares health.
    return { status: surface === "web" ? "ready" : probe.status };
  } catch (error) {
    return {
      status:
        error instanceof ApiDeploymentMismatchError
          ? "wrong-deployment"
          : "not-ready",
    };
  }
};

const isGap = (gap: unknown): gap is Gap =>
  typeof gap === "object" &&
  gap !== null &&
  "surface" in gap &&
  surfaces.some((surface) => surface === gap.surface) &&
  "durationMs" in gap &&
  typeof gap.durationMs === "number" &&
  Number.isFinite(gap.durationMs) &&
  gap.durationMs >= 0;

type MonitorState =
  | { status: "monitoring" }
  | ReadinessMonitorOutcome
  | { status: "proof-tooling-failure" };

const readMonitorState = async (statePath: string): Promise<MonitorState> => {
  const body: unknown = JSON.parse(await readFile(statePath, "utf-8"));
  if (typeof body === "object" && body !== null) {
    const status = Reflect.get(body, "status");
    if (status === "ready" || status === "environment-interrupted") {
      const gaps = Reflect.get(body, "gaps");
      return Array.isArray(gaps) && gaps.every(isGap)
        ? { status, gaps }
        : { status: "proof-tooling-failure" };
    }
    if (status === "monitoring" || status === "proof-tooling-failure") {
      return { status };
    }
  }
  return { status: "proof-tooling-failure" };
};

const writeMonitorState = async (statePath: string, state: MonitorState) => {
  const temporary = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state));
  await rename(temporary, statePath);
};

const toolingFailureMessage =
  "Staging proof tooling failed; inspect the proof tooling configuration and logs.";

const annotationData = (value: string) =>
  value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const report = async (status: ProofEnvironment, detail = "") => {
  const message = {
    ready: "Staging proof environment is ready.",
    recovered: "Staging proof environment recovered.",
    "environment-unavailable":
      "Staging proof environment unavailable; rerun after readiness recovers.",
    "environment-interrupted": isRepeatAttempt(
      process.env["GITHUB_RUN_ATTEMPT"],
    )
      ? "Readiness interrupted during the repeated staging proof."
      : "Environment interrupted during proof; rerun the staging proof.",
    "proof-tooling-failure": toolingFailureMessage,
  } as const satisfies Record<ProofEnvironment, string>;
  const line = message[status];
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined) {
    await appendFile(
      summary,
      `${line}\n${detail === "" ? "" : `<pre>${detail.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</pre>\n`}`,
    );
  }
  const output = process.env["GITHUB_OUTPUT"];
  if (output !== undefined) {
    await appendFile(output, `status=${status}\n`);
  }
  if (status === "ready" || status === "recovered") {
    console.log(line);
    return 0;
  }
  console.log(`::error title=${status}::${annotationData(line)}`);
  const exitCodes = {
    ready: 0,
    recovered: 0,
    "environment-unavailable": 78,
    "environment-interrupted": 79,
    "proof-tooling-failure": 80,
  } as const satisfies Record<ProofEnvironment, number>;
  return exitCodes[status];
};

// Report observations here. The final verdict also accounts for the journeys.
const reportGaps = async ({ status, gaps }: ReadinessMonitorOutcome) => {
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  const output = process.env["GITHUB_OUTPUT"];
  if (output !== undefined && gaps.length > 0) {
    // Keep the longest gap per surface within the commit status description limit.
    const longest = new Map<Gap["surface"], number>();
    for (const { surface, durationMs } of gaps) {
      longest.set(surface, Math.max(longest.get(surface) ?? 0, durationMs));
    }
    const detail = Array.from(
      longest,
      ([surface, ms]) => `${surface} ${Math.round(ms)} ms`,
    ).join(", ");
    await appendFile(output, `gaps=${detail}\n`);
  }
  for (const { surface, durationMs } of gaps) {
    if (status === "environment-interrupted") {
      const detail = `${surface} readiness interrupted for ${String(Math.round(durationMs))} ms`;
      console.log(detail);
      if (summary !== undefined) {
        await appendFile(summary, `${detail}\n`);
      }
      continue;
    }
    const line = `task replaced during proof: readiness returned to the same commit after ${String(Math.round(durationMs / 1000))} s (${surface})`;
    console.log(`::warning title=task-replaced::${annotationData(line)}`);
    if (summary !== undefined) {
      await appendFile(summary, `WARNING: ${line}\n`);
    }
  }
};

const finishMonitor = async (statePath: string): Promise<ProofEnvironment> => {
  await writeFile(`${statePath}.stop`, "finish");
  const deadline = performance.now() + FINISH_DEADLINE_MS;
  while (performance.now() < deadline) {
    const state = await readMonitorState(statePath);
    if (
      state.status === "ready" ||
      state.status === "environment-interrupted"
    ) {
      if (state.gaps.length === 0) {
        return state.status;
      }
      // A recovered gap on the repeat must also fail the job when every journey passed.
      const status = isRepeatAttempt(process.env["GITHUB_RUN_ATTEMPT"])
        ? "environment-interrupted"
        : state.status;
      await reportGaps({ status, gaps: state.gaps });
      return status === "ready" ? "recovered" : status;
    }
    if (state.status !== "monitoring") {
      return state.status;
    }
    await Bun.sleep(250);
  }
  return "environment-interrupted";
};

const run = async (): Promise<number> => {
  const mode = process.argv.at(2);
  if (mode === "verdict") {
    const verdict = stagingProofVerdict(process.env);
    if (verdict.state === "error") {
      console.error(
        `::error title=${verdict.status}::${annotationData(verdict.description)}`,
      );
    }
    console.log(JSON.stringify(verdict));
    return 0;
  }
  const statePath = process.env["STAGING_PROOF_STATE_PATH"];
  if (statePath === undefined) {
    return await report("proof-tooling-failure");
  }
  if (mode !== "wait" && mode !== "monitor" && mode !== "finish") {
    return await report("proof-tooling-failure");
  }
  if (mode === "finish") {
    const preflight = process.env["STAGING_PROOF_PREFLIGHT"];
    if (preflight === "ready") {
      return await report(await finishMonitor(statePath));
    }
    return await report(
      preflight === "environment-unavailable"
        ? "environment-unavailable"
        : "proof-tooling-failure",
    );
  }
  const apiUrl = process.env["E2E_API_URL"];
  const expectedCommit = process.env["EXPECTED_COMMIT"];
  if (
    apiUrl === undefined ||
    expectedCommit === undefined ||
    !/^[a-f0-9]{40}$/u.test(expectedCommit)
  ) {
    return await report("proof-tooling-failure");
  }
  const url = new URL("/ready", apiUrl);
  const headers = new Headers({ "cache-control": "no-cache" });
  const edgeName = process.env["E2E_EDGE_HEADER_NAME"];
  const edgeValue = process.env["E2E_EDGE_HEADER_VALUE"];
  if (edgeName !== undefined && edgeValue !== undefined) {
    headers.set(edgeName, edgeValue);
  }
  const webUrl = process.env["E2E_WEB_URL"];
  if (!webUrl) {
    return await report("proof-tooling-failure");
  }
  const urls = {
    api: url,
    web: new URL("/version.json", webUrl),
  } satisfies Record<Gap["surface"], URL>;
  const read: ReadinessSource = async ({ surface, timeoutMs }) => {
    const probe = new URL(urls[surface]);
    if (surface === "web") {
      // Older deployments can still have a cacheable version document during rollout.
      probe.searchParams.set("probe", crypto.randomUUID());
    }
    return await readStagingReadiness({
      surface,
      url: probe,
      headers,
      expectedCommit,
      timeoutMs,
    });
  };
  if (mode === "wait") {
    await Promise.all([
      rm(statePath, { force: true }),
      rm(`${statePath}.stop`, { force: true }),
    ]);
    const ecs = await readStagingEcsReadiness(
      `${statePath}.ecs.json`,
      expectedCommit,
    );
    if (ecs.status === "environment-unavailable") {
      return await report(ecs.status, ecs.reason);
    }
    if (ecs.status === "unrecorded") {
      // A present receipt is checked strictly; an absent one is never silent.
      console.log(
        `::warning title=receipt-unrecorded::${annotationData(ecs.reason)}`,
      );
      const summary = process.env["GITHUB_STEP_SUMMARY"];
      if (summary !== undefined) {
        await appendFile(summary, `WARNING: ${ecs.reason}\n`);
      }
    }
    const { attempts, delayMs, requiredStableProbes } =
      readDeploymentProbePolicy();
    let streak = 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const samples = await Promise.all(
        surfaces.map(async (surface) => {
          const { status } = await read({
            surface,
            timeoutMs: READ_TIMEOUT_MS,
          });
          return { surface, status };
        }),
      );
      streak = samples.every(({ status }) => status === "ready")
        ? streak + 1
        : 0;
      console.log(
        `Readiness ${attempt}/${attempts}: ${samples.map(({ surface, status }) => `${surface}=${status}`).join(", ")}`,
      );
      if (streak === requiredStableProbes) {
        return await report("ready");
      }
      if (attempt < attempts) {
        await Bun.sleep(delayMs);
      }
    }
    return await report("environment-unavailable");
  }
  const controller = new AbortController();
  const options = {
    read,
    now: () => performance.now(),
    sleep: async (durationMs: number) => {
      await Bun.sleep(durationMs);
      if (existsSync(`${statePath}.stop`)) {
        controller.abort();
      }
    },
    intervalMs: SAMPLE_INTERVAL_MS,
    readTimeoutMs: READ_TIMEOUT_MS,
    gapToleranceMs: READINESS_GAP_TOLERANCE_MS,
  };
  await writeMonitorState(statePath, { status: "monitoring" });
  const outcome = await monitorStagingReadiness({
    ...options,
    deadlineMs: performance.now() + MONITOR_DEADLINE_MS,
    signal: controller.signal,
  });
  await writeMonitorState(statePath, outcome);
  return 0;
};

if (import.meta.main) {
  try {
    process.exitCode = await run();
  } catch {
    process.exitCode = 80;
    // Reporting and monitor persistence can fail independently of the gate.
    console.log(
      `::error title=proof-tooling-failure::${annotationData(toolingFailureMessage)}`,
    );
    const statePath = process.env["STAGING_PROOF_STATE_PATH"];
    const reports = await Promise.allSettled([
      report("proof-tooling-failure"),
      ...(process.argv.at(2) === "monitor" && statePath !== undefined
        ? [writeMonitorState(statePath, { status: "proof-tooling-failure" })]
        : []),
    ]);
    if (reports.some((result) => result.status === "rejected")) {
      console.log(
        `::error title=proof-tooling-failure::${annotationData(toolingFailureMessage)}`,
      );
    }
  }
}
