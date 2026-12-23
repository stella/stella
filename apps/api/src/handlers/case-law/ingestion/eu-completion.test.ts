import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  parkPublisherReadRefusal,
  readPublisherTextPage,
} from "@stll/case-law-ingestion-core/publisher-page";
import { initialBatchState } from "@stll/db-load-gate/health";
import { Temporal } from "@stll/time";

import { createSafeId } from "@/api/lib/branded-types";

import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "./adapters/publisher-request-gate";
import {
  type EuCompletionRowOptions,
  type EuCompletionRowOutcome,
  EuCompletionStop,
  runEuCompletionTick,
  type RunEuCompletionTickOptions,
} from "./eu-completion";
import type { EuCompletionReceipt } from "./eu-completion-store";

registerSharedPublisherGate();

const sourceId = createSafeId<"caseLawSource">();
const receipt = (id: string): EuCompletionReceipt => ({
  id,
  sourceId,
  decisionId: createSafeId<"caseLawDecision">(),
  mode: "dry-run",
  parserVersion: 1,
  status: "pending",
  target: null,
  claimedSourceHash: null,
  completionSourceHash: null,
  claimedObservationOrder: null,
  claimedFingerprint: null,
  payload: null,
  payloadHash: null,
  provenance: null,
  detail: null,
  attempts: 0,
  attemptState: "idle",
  systemicFailures: 0,
  systemicProgress: 0,
  refusalCount: 0,
  refusalProgress: 0,
  refusalHoldUntil: null,
  mirrorWaits: 0,
  retryAt: null,
  writtenAt: null,
  writtenSourceHash: null,
  writtenParserVersion: null,
  writtenObservationOrder: null,
  supersededAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  completedAt: null,
});
const fixture = () => {
  const events: string[] = [];
  let enabled = true;
  let clock = 0;
  let sourceHoldUntil: number | null = null;
  let publisherHoldUntil: number | undefined;
  let control: "on" | "off" = "on";
  let ticks = 0;
  let requests = 0;
  let admissions = 0;
  const rows = [receipt("first"), receipt("second")];
  const dependencies = {
    store: {
      loadControls: async () => {
        admissions++;
        return { global: control, source: control };
      },
      loadSourceGateState: async () => ({
        ...initialBatchState(),
        holdUntil: sourceHoldUntil,
      }),
      loadPublisherHold: async () => publisherHoldUntil,
      getApproval: async () => null,
      readSweepCursor: async () => null,
      reserve: async ({ limit }: { limit: number }) => {
        events.push("reserve");
        return rows.slice(0, limit);
      },
      pickup: async (id: string) => {
        events.push(`pickup:${id}`);
        return "ready" as const;
      },
      recordFailure: async (row: EuCompletionReceipt) => {
        events.push(`refund:${row.id}`);
        return "retryable" as const;
      },
      releaseBenign: async (id: string) => {
        events.push(`refund:${id}`);
        return null;
      },
      recordTick: async ({
        mode,
        healthyCompleted,
        intentionallyHeld,
      }: Parameters<
        RunEuCompletionTickOptions["dependencies"]["store"]["recordTick"]
      >[0]) => {
        ticks =
          mode === "apply" && healthyCompleted === 0 && !intentionallyHeld
            ? ticks + 1
            : 0;
        return { ticksWithoutProgress: ticks, lastCompletedAt: null };
      },
    },
    isEnabled: async () => enabled,
    readGate: async () => ({ kind: "normal" as const, signals: [] }),
    fence: async () => {},
    requestCount: () => requests,
    runRow: async (
      row: EuCompletionReceipt,
      options: EuCompletionRowOptions,
    ): Promise<Result<EuCompletionRowOutcome, unknown>> => {
      const checked = await options.check();
      if (checked.isErr()) {
        return checked;
      }
      events.push(`run:${row.id}`);
      requests++;
      return Result.ok({ type: "dry-run" });
    },
  } satisfies RunEuCompletionTickOptions["dependencies"];
  const run = async (overrides: Partial<RunEuCompletionTickOptions> = {}) =>
    await runEuCompletionTick({
      sourceId,
      mode: "dry-run",
      parserVersion: 1,
      maxRows: 2,
      signal: new AbortController().signal,
      now: () => clock,
      dependencies,
      ...overrides,
    });
  return {
    events,
    admissions: () => admissions,
    dependencies,
    run,
    rows,
    disable: () => {
      enabled = false;
    },
    setControl: (state: "on" | "off") => {
      control = state;
    },
    setTime: (time: number) => {
      clock = time;
    },
    hold: () => {
      sourceHoldUntil = 1000;
    },
    holdPublisher: (untilMs: number | undefined) => {
      publisherHoldUntil = untilMs;
    },
  };
};

describe("bounded EU completion orchestration", () => {
  test("per-request fences do not repeat document admission reads", async () => {
    const state = fixture();
    state.dependencies.runRow = async (_row, options) => {
      for (let request = 0; request < 4; request++) {
        const checked = await options.check();
        if (checked.isErr()) {
          return checked;
        }
        const immediate = options.checkBeforeSend();
        if (immediate.isErr()) {
          return immediate;
        }
      }
      return Result.ok({ type: "dry-run" });
    };
    expect((await state.run()).status).toBe("completed");
    expect(state.admissions()).toBe(state.rows.length);
  });
  test("a source its publisher refused is not asked until the hold ends", async () => {
    const state = fixture();
    state.holdPublisher(1000);
    expect(await state.run()).toMatchObject({
      status: "publisher-refused",
      publisherCooldownUntil: 1000,
      attempted: 0,
      requests: 0,
    });
    expect(state.events).toEqual([]);
    // The store reads the database's clock; this worker's changes nothing.
    state.setTime(2000);
    expect(await state.run()).toMatchObject({ status: "publisher-refused" });
    state.holdPublisher(undefined);
    expect(await state.run()).toMatchObject({
      status: "completed",
      attempted: 2,
    });
  });
  test("a hold stored between two rows stops the rest", async () => {
    const state = fixture();
    state.dependencies.runRow = async () => {
      state.holdPublisher(1000);
      return Result.ok({ type: "dry-run" });
    };
    expect(await state.run()).toMatchObject({
      status: "publisher-refused",
      attempted: 1,
    });
  });
  test.each([
    "off",
    "held",
    "time-limit",
    "request-budget",
    "byte-budget",
    "cancelled",
  ] as const)(
    "benign %s refunds without recording a source failure",
    async (reason) => {
      const state = fixture();
      let failures = 0;
      state.dependencies.store.recordFailure = async () => {
        failures++;
        return "retryable";
      };
      state.dependencies.runRow = async () =>
        Result.err(
          new EuCompletionStop({ message: "fixture benign stop", reason }),
        );
      const report = await state.run();
      expect(report.status).toBe(reason);
      expect(failures).toBe(0);
      expect(state.events).toEqual(["reserve", "pickup:first", "refund:first"]);
      expect(report.noProgress).toBe(0);
    },
  );

  test.each(["env", "durable", "source-backoff"] as const)(
    "%s admission stops before queue selection",
    async (kind) => {
      const state = fixture();
      if (kind === "env") {
        state.disable();
      }
      if (kind === "durable") {
        state.setControl("off");
      }
      if (kind === "source-backoff") {
        state.hold();
      }
      const report = await state.run();
      expect(report.status).toBe(kind === "source-backoff" ? "held" : "off");
      expect(state.events).toEqual([]);
      expect(report.noProgress).toBe(0);
    },
  );
  test("apply cannot infer supervised approval from enabled controls", async () => {
    const state = fixture();
    expect((await state.run({ mode: "apply" })).status).toBe(
      "approval-required",
    );
    expect(state.events).toEqual([]);
  });
  test("pickup precedes every effect and the run reports actual request charges", async () => {
    const state = fixture();
    const report = await state.run();
    expect(state.events).toEqual([
      "reserve",
      "pickup:first",
      "run:first",
      "pickup:second",
      "run:second",
    ]);
    expect(report.attempted).toBe(2);
    expect(report.requests).toBe(2);
  });
  test.each([
    "applied",
    "unchanged",
    "review-required",
    "failed",
    "isolated",
  ] as const)(
    "row outcome %s continues to the adjacent receipt",
    async (type) => {
      const state = fixture();
      state.dependencies.runRow = async (row) => {
        state.events.push(`run:${row.id}`);
        return Result.ok({ type });
      };
      const report = await state.run();
      expect(report.status).toBe("completed");
      expect(report.attempted).toBe(2);
    },
  );
  test.each(["retryable", "publisher-refused"] as const)(
    "%s stops the tick before a second pickup",
    async (type) => {
      const state = fixture();
      state.dependencies.runRow = async () => Result.ok({ type });
      const report = await state.run();
      expect(report.status).toBe(type === "retryable" ? "failed" : type);
      expect(state.events).toEqual(["reserve", "pickup:first"]);
    },
  );
  test.each(["mirror-repair-required", "withdrawn"] as const)(
    "%s cannot supply healthy evidence for isolating the adjacent document",
    async (type) => {
      const state = fixture();
      const evidence: EuCompletionRowOptions["healthyEvidence"][] = [];
      state.dependencies.runRow = async (row, options) => {
        if (row.id === "first") {
          return Result.ok({ type });
        }
        evidence.push(options.healthyEvidence);
        return Result.ok({ type: "dry-run" });
      };
      const report = await state.run();
      expect(evidence).toEqual(["none"]);
      expect(report.status).toBe("completed");
      expect(report.noProgress).toBe(0);
    },
  );
  test("returned Err from a check after pickup stops effects, refunds its attempt and leaves following receipts untouched", async () => {
    const state = fixture();
    state.dependencies.runRow = async (_row, options) => {
      state.disable();
      const checked = await options.check();
      if (checked.isErr()) {
        return checked;
      }
      state.events.push("unexpected-effect");
      return Result.ok({ type: "applied" });
    };
    const report = await state.run();
    expect(report.status).toBe("off");
    expect(state.events).toEqual(["reserve", "pickup:first", "refund:first"]);
  });
  test("completion resumes at the shared Formex refusal deadline", async () => {
    const state = fixture();
    let clock = Temporal.Now.instant().epochMilliseconds;
    let storedDeadline = 0;
    let sends = 0;
    const setTime = (time: number) => {
      clock = time;
      state.setTime(time);
    };
    setTime(clock);
    const ordinaryRun = state.dependencies.runRow;
    state.dependencies.runRow = async (row, options) => {
      sends++;
      if (sends > 1) {
        return await ordinaryRun(row, options);
      }
      const page = readPublisherTextPage({
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: null,
        refusalScope: "part",
        body: "",
        headers: new Headers({ "Retry-After": "259200" }),
        httpStatus: 200,
        isEmpty: () => true,
        inspect: () => Result.err({ type: "expected-content-missing" }),
      });
      if (page.isOk()) {
        expect.unreachable();
      }
      await parkPublisherReadRefusal("cellar-eu", page.error, {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: null,
      });
      return Result.ok({ type: "publisher-refused" });
    };
    await withPublisherGateFixture(
      {
        sleep: async () => {
          expect.unreachable();
        },
        redis: () => ({
          send: (_command, args) => {
            const delay = args.at(3);
            if (delay !== undefined) {
              storedDeadline = clock + Number(delay);
              return storedDeadline;
            }
            return storedDeadline > clock ? storedDeadline : 0;
          },
        }),
      },
      async () => {
        const deadline = clock + 72 * 3_600_000;
        const first = await state.run();
        expect(first.status).toBe("publisher-refused");
        expect(first.publisherCooldownUntil).toBe(deadline);

        setTime(deadline - 1);
        const early = await state.run();
        expect(early.status).toBe("publisher-refused");
        expect(early.publisherCooldownUntil).toBe(deadline);
        expect(early.attempted).toBe(0);
        expect(sends).toBe(1);

        // A worker clock ahead of Redis still sees the active shared hold.
        state.setTime(deadline + 1000);
        const skewed = await state.run();
        expect(skewed.publisherCooldownUntil).toBe(deadline);
        expect(skewed.attempted).toBe(0);
        expect(sends).toBe(1);

        setTime(deadline);
        const due = await state.run({ maxRows: 1 });
        expect(due.status).toBe("completed");
        expect(due.requests).toBe(1);
        expect(sends).toBe(2);
      },
    );
  });
  test("soft deadline stops before the next pickup", async () => {
    const state = fixture();
    state.dependencies.runRow = async () => {
      state.setTime(4 * 60_000);
      return Result.ok({ type: "dry-run" });
    };
    expect((await state.run()).status).toBe("time-limit");
    expect(state.events).toEqual(["reserve", "pickup:first"]);
  });
  test("hard cancellation during work is durably refunded", async () => {
    const state = fixture();
    state.dependencies.runRow = async () =>
      Result.err(
        new EuCompletionStop({
          message: "fixture deadline",
          reason: "cancelled",
        }),
      );
    expect((await state.run()).status).toBe("cancelled");
    expect(state.events).toEqual(["reserve", "pickup:first", "refund:first"]);
  });
});
