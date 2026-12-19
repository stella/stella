import { expect, test } from "bun:test";

import {
  monitorStagingReadiness,
  type ProofEnvironment,
  type ReadinessSource,
  stagingProofVerdict,
} from "./staging-proof-readiness";

const fakeClock = () => {
  let time = 0;
  const waits: number[] = [];
  return {
    now: () => time,
    sleep: async (durationMs: number) => {
      waits.push(durationMs);
      time += durationMs;
    },
    advance: (durationMs: number) => {
      time += durationMs;
    },
    waits,
  };
};

const timing = {
  deadlineMs: 100,
  intervalMs: 30,
  readTimeoutMs: 20,
  gapToleranceMs: 40,
};

const monitorApi = async ({
  read,
  ...options
}: Parameters<typeof monitorStagingReadiness>[0]) =>
  await monitorStagingReadiness({
    ...options,
    read: async (probe) =>
      probe.surface === "api" ? await read(probe) : { status: "ready" },
  });

test("overlapping API and web gaps have independent durations", async () => {
  const clock = fakeClock();
  const controller = new AbortController();
  const outcome = await monitorStagingReadiness({
    ...timing,
    ...clock,
    intervalMs: 10,
    signal: controller.signal,
    read: async ({ surface }) => {
      const t = clock.now();
      if (t === 40) {
        controller.abort();
      }
      const away = surface === "web" ? t < 40 : t === 10;
      return { status: away ? "not-ready" : "ready" };
    },
  });
  expect(outcome).toEqual({
    status: "ready",
    gaps: [
      { surface: "api", durationMs: 10 },
      { surface: "web", durationMs: 40 },
    ],
  });
});

test("every journey and readiness combination has a verdict", () => {
  const matrix = {
    ready: ["success", "failure"],
    recovered: ["success", "error"],
    "environment-interrupted": ["error", "error"],
    "proof-tooling-failure": ["error", "error"],
    "environment-unavailable": ["error", "error"],
  } as const satisfies Record<ProofEnvironment, readonly [string, string]>;
  for (const [environment, expected] of Object.entries(matrix)) {
    for (const outcome of ["success", "failure"]) {
      const hasGap =
        environment === "recovered" ||
        environment === "environment-interrupted";
      const inputs = {
        PROOF_GAPS: hasGap ? "api 30000 ms" : "",
        PROOF_READINESS:
          environment === "environment-unavailable" ? environment : "ready",
        PROOF_ENVIRONMENT: environment,
        WEB_SMOKE: "success",
        RESPONSE_POLICY: "success",
        API_SMOKE: "success",
        MOCK_JOURNEYS: "success",
        DEPLOYED_JOURNEYS: outcome,
        JOB_STATUS: outcome,
        CORPUS_PREFLIGHT: "success",
        MCP_SMOKE: "success",
        GITHUB_RUN_ID: "7",
      };
      const verdict = stagingProofVerdict({
        ...inputs,
        GITHUB_RUN_ATTEMPT: "1",
      });
      const repeat = stagingProofVerdict({
        ...inputs,
        GITHUB_RUN_ATTEMPT: "2",
      });
      expect(repeat).toEqual(
        hasGap && verdict.state !== "success"
          ? {
              state: "failure",
              description: "Staging readiness gap: api 30000 ms (run 7)",
            }
          : verdict,
      );
      const state = expected[outcome === "success" ? 0 : 1];
      expect(verdict.state, `${environment} ${outcome}`).toBe(state);
      if (state === "error" && hasGap) {
        expect(verdict).toEqual({
          state: "error",
          status: "environment-interrupted",
          description: "Staging environment interrupted; rerun proof: 7",
        });
      }
    }
  }
});

test("healthy proof monitoring performs a final readiness check", async () => {
  const clock = fakeClock();
  const controller = new AbortController();
  let reads = 0;
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: controller.signal,
    read: async () => {
      reads += 1;
      if (reads === 2) {
        controller.abort();
      }
      return { status: "ready" };
    },
  });
  expect(outcome).toEqual({ status: "ready", gaps: [] });
  expect(reads).toBe(3);
  expect(clock.waits).toEqual([30]);
});

test("a replaced task back on the same deployment within the tolerance is a recovered gap", async () => {
  const clock = fakeClock();
  const controller = new AbortController();
  let reads = 0;
  const read: ReadinessSource = async () => {
    reads += 1;
    if (reads === 3) {
      controller.abort();
    }
    return { status: reads === 2 ? "not-ready" : "ready" };
  };
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: controller.signal,
    read,
  });
  // Away from the second sample (t=30) until the third (t=60).
  expect(outcome).toEqual({
    status: "ready",
    gaps: [{ surface: "api", durationMs: 30 }],
  });
  expect(reads).toBe(4);
});

test("readiness back only after the tolerance still interrupts the proof", async () => {
  const clock = fakeClock();
  let reads = 0;
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: new AbortController().signal,
    read: async () => {
      reads += 1;
      return { status: reads === 2 || reads === 3 ? "not-ready" : "ready" };
    },
  });
  // Away from t=30, back at t=90: the gap (60) exceeds the tolerance (40).
  expect(outcome).toEqual({
    status: "environment-interrupted",
    gaps: [{ surface: "api", durationMs: 60 }],
  });
  expect(reads).toBe(4);
});

test("a failed read counts toward the gap from when it began", async () => {
  const clock = fakeClock();
  let reads = 0;
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: new AbortController().signal,
    read: async ({ timeoutMs }) => {
      reads += 1;
      if (reads === 2) {
        // The probe times out: it spends its whole budget without an answer.
        clock.advance(timeoutMs);
        return { status: "not-ready" };
      }
      return { status: "ready" };
    },
  });
  // Started at t=30, timed out at t=50, back at t=80: a 50 gap, over 40.
  expect(outcome).toEqual({
    status: "environment-interrupted",
    gaps: [{ surface: "api", durationMs: 50 }],
  });
  expect(reads).toBe(3);
});

test("readiness away longer than the tolerance interrupts the proof", async () => {
  const clock = fakeClock();
  let reads = 0;
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: new AbortController().signal,
    read: async () => {
      reads += 1;
      return { status: reads === 1 ? "ready" : "not-ready" };
    },
  });
  // Away from t=30; at t=90 the gap (60) exceeds the tolerance (40).
  expect(outcome).toEqual({
    status: "environment-interrupted",
    gaps: [{ surface: "api", durationMs: 60 }],
  });
  expect(reads).toBe(4);
});

test("a sample from another deployment interrupts at once, within any tolerance", async () => {
  const clock = fakeClock();
  let reads = 0;
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    gapToleranceMs: 1000,
    signal: new AbortController().signal,
    read: async () => {
      reads += 1;
      return { status: reads === 2 ? "wrong-deployment" : "ready" };
    },
  });
  expect(outcome).toEqual({
    status: "environment-interrupted",
    gaps: [{ surface: "api", durationMs: 0 }],
  });
  expect(reads).toBe(2);
});

test("a failed final sample marks the proof interrupted", async () => {
  const clock = fakeClock();
  const controller = new AbortController();
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: controller.signal,
    read: async () => {
      if (controller.signal.aborted) {
        return { status: "not-ready" };
      }
      controller.abort();
      return { status: "ready" };
    },
  });
  expect(outcome).toEqual({
    status: "environment-interrupted",
    gaps: [{ surface: "api", durationMs: 60 }],
  });
});

test("monitoring has a bounded lifetime even when readiness stays healthy", async () => {
  const clock = fakeClock();
  const timeouts: number[] = [];
  const outcome = await monitorApi({
    ...timing,
    ...clock,
    signal: new AbortController().signal,
    read: async ({ timeoutMs }) => {
      timeouts.push(timeoutMs);
      return { status: "ready" };
    },
  });
  expect(outcome).toEqual({ status: "environment-interrupted", gaps: [] });
  expect(clock.now()).toBe(timing.deadlineMs);
  expect(timeouts).toEqual([20, 20, 20, 10]);
});

test("expired monitors never start a readiness read", async () => {
  const clock = fakeClock();
  let reads = 0;
  const options = {
    ...timing,
    ...clock,
    deadlineMs: 0,
    read: async () => {
      reads += 1;
      return { status: "ready" } as const;
    },
  };
  expect(
    await monitorApi({
      ...options,
      signal: new AbortController().signal,
    }),
  ).toEqual({ status: "environment-interrupted", gaps: [] });
  expect(reads).toBe(0);
});
