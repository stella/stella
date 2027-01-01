import { Result } from "better-result";
import { expect, test } from "bun:test";

import { defaultConfig, initialBatchState } from "@stll/db-load-gate/health";

import {
  type BackgroundReplayBatch,
  type BackgroundReplayDependencies,
  type BackgroundReplayReservation,
  type BackgroundReplaySource,
  type BackgroundReplayTickReport,
  runBackgroundReplayTick,
} from "@/api/handlers/case-law/ingestion/background-replay";
import type { ReplayRunReport } from "@/api/handlers/case-law/ingestion/replay";
import {
  emptyCitationTotals,
  emptyLawLinkTotals,
} from "@/api/handlers/case-law/ingestion/replay-citations";
import { createSafeId } from "@/api/lib/branded-types";

import {
  REPLAY_FAILURE_CODES,
  replayFailure,
  ReplayStageError,
} from "./replay-failure";

const fixture = (
  dailyBudget = 3,
  nonDecision?: (source: BackgroundReplaySource) => BackgroundReplayReservation,
) => {
  const source: BackgroundReplaySource = {
    id: createSafeId<"caseLawSource">(),
    adapterKey: "cz-nss",
    currentParserVersion: 3,
    dailyBudget,
    mode: "enrolled",
    rowsBehind: 20,
  };
  let clock = Date.UTC(2026, 9, 1);
  let spent = 0;
  let completed = 0;
  let pending: BackgroundReplayBatch | null = null;
  let preview: BackgroundReplayBatch | null = null;
  let leased = false;
  let slotted = false;
  let writes = 0;
  const batch = (): BackgroundReplayBatch => ({
    id: `receipt-${spent}`,
    source,
    decisionId: createSafeId<"caseLawDecision">(),
    parserVersionFrom: 1,
    targetParserVersion: 3,
    targetSharedTextRuleEpoch: 0,
    sourceRawS3Key: `fixture/receipt-${spent}`,
    claimReadmission: 0,
  });
  const success = (current: BackgroundReplayBatch): ReplayRunReport => ({
    visited: 1,
    keptObservation: 0,
    unnamedPayloads: { packed: 0, other: 0 },
    writeOutcomes: { unchanged: 0, rewritten: 1, failed: 0 },
    unwritten: { "taken-down": 0, standing: 0 },
    outcomes: {
      applied: 1,
      unchanged: 0,
      "would-apply": 0,
      rederived: 0,
      "would-rederive": 0,
      "not-written": 0,
      rejected: 0,
      "missing-payload": 0,
      "payload-mismatch": 0,
      retryable: 0,
      failed: 0,
      "held-lost-citations": 0,
      "held-until-complete": 0,
      withdrawn: 0,
      "withdraw-incomplete": 0,
      "would-withdraw": 0,
    },
    rejections: {
      "incomplete-metadata": 0,
      "identity-mismatch": 0,
      "raw-fidelity-lost": 0,
      "unsupported-content": 0,
      "no-document": 0,
      "unsettled-document": 0,
      supplement: 0,
      "unresolved-overlap": 0,
    },
    problems: [],
    omittedProblems: 0,
    resumeAfter: current.decisionId,
    haltReason: null,
    citations: emptyCitationTotals(),
    lawLinks: emptyLawLinkTotals(),
  });
  const dependencies: BackgroundReplayDependencies = {
    chooseSource: async () => source,
    killRequested: async () => false,
    acquireLease: async () => {
      if (leased) {
        return null;
      }
      leased = true;
      return async () => {
        leased = false;
      };
    },
    acquireBatchLane: async () => async () => {},
    assertBatchOwnership: async () => {},
    acquireHeavySlot: async () => {
      if (slotted) {
        return null;
      }
      slotted = true;
      return async () => {
        slotted = false;
      };
    },
    loadGateState: async () => null,
    saveGateState: async () => {
      writes += 1;
    },
    gate: async () => ({ kind: "normal", signals: [] }),
    pendingBatch: async () =>
      pending === null
        ? { type: "empty" }
        : { type: "reserved", batch: pending },
    reserveBatch: async () => {
      if (spent >= source.dailyBudget) {
        return { type: "budget-exhausted" };
      }
      spent += 1;
      writes += 1;
      if (spent === 1 && nonDecision !== undefined) {
        return nonDecision(source);
      }
      pending = batch();
      return { type: "reserved", batch: pending };
    },
    previewBatch: async () => {
      if (preview === null) {
        if (spent >= source.dailyBudget) {
          return { type: "budget-exhausted" };
        }
        spent += 1;
        preview = batch();
      }
      writes += 1;
      return { type: "reserved", batch: preview };
    },
    replay: async (current, { apply }) => {
      if (apply) {
        expect(leased).toBe(true);
        expect(slotted).toBe(true);
      }
      const report = success(current);
      if (!apply) {
        report.outcomes.applied = 0;
        report.outcomes["would-apply"] = 1;
      }
      return report;
    },
    completeBatch: async () => {
      pending = null;
      completed += 1;
      writes += 1;
      return "applied";
    },
    pickUpBatch: async () => "ready",
    recordFailure: async () => "retryable",
    advancePreview: async () => {
      preview = null;
      writes += 1;
    },
    trackReport: () => {},
    metric: () => {},
    now: () => clock,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
  };
  const run = async (maxRows = 10) =>
    runBackgroundReplayTick({
      dependencies,
      maxRows,
      maxDurationMs: 60_000,
      healthConfig: { ...defaultConfig, minSleepMs: 0 },
    });
  return {
    source,
    dependencies,
    run,
    success,
    counts: () => ({ spent, completed, writes, leased, slotted }),
    nextDay: () => {
      clock += 86_400_000;
      spent = 0;
    },
  };
};

test("every tick respects both the daily reservation budget and its own bound", async () => {
  for (let budget = 1; budget <= 8; budget += 1) {
    for (let limit = 1; limit <= 8; limit += 1) {
      const state = fixture(budget);
      const report = await state.run(limit);
      expect(report.applied).toBe(Math.min(budget, limit));
      expect(state.counts().spent).toBe(Math.min(budget, limit));
      expect(state.counts().completed).toBe(report.applied);
      expect(state.counts().leased).toBe(false);
      expect(state.counts().slotted).toBe(false);
    }
  }
});

test("metadata-only rule advancement consumes the normal budget without reading publisher raw", async () => {
  const state = fixture(1, () => ({ type: "advanced-rule-metadata" }));
  let rawReads = 0;
  const replay = state.dependencies.replay;
  state.dependencies.replay = async (batch, options) => {
    rawReads += 1;
    return await replay(batch, options);
  };

  const report = await state.run(2);
  expect(report).toMatchObject({
    status: "budget-exhausted",
    attempted: 1,
    applied: 0,
  });
  expect(rawReads).toBe(0);
  expect(state.counts().leased).toBe(false);
  expect(state.counts().slotted).toBe(false);
});

const withRetainedEvidence = () => {
  const state = fixture(2, ({ id }) => ({
    type: "reserved-evidence",
    reservation: {
      claimId: "retained-claim",
      sourceId: id,
      recordIdentity: "record",
      payloadHash: "payload",
      errorType: "failure",
      observationOrder: 1n,
      targetRuleVersion: null,
      utcDay: "2026-12-05",
    },
  }));
  state.source.retainedEvidence = "enrolled";
  return state;
};

test("evidence and decision replay consume one budget and one slot each", async () => {
  const state = withRetainedEvidence();
  const evidenceAttempts: string[] = [];
  state.dependencies.replayFailureEvidence = async (_source, claim) => {
    expect(state.counts().leased).toBe(true);
    expect(state.counts().slotted).toBe(true);
    evidenceAttempts.push(claim.claimId);
    return { outcome: "applied" };
  };
  const report = await state.run();
  expect(report).toMatchObject({
    status: "budget-exhausted",
    attempted: 2,
    applied: 2,
  });
  expect(evidenceAttempts).toEqual(["retained-claim"]);
  expect(state.counts()).toMatchObject({
    spent: 2,
    completed: 1,
    leased: false,
    slotted: false,
  });
});

test.each([
  ["writer-retryable", "failed", 1],
  ["adapter-exception", "budget-exhausted", 2],
] as const)(
  "retained %s decides whether the next row runs",
  async (code, status, attempted) => {
    for (const outcome of ["retryable", "retry-exhausted"] as const) {
      const state = withRetainedEvidence();
      state.dependencies.replayFailureEvidence = async () => ({
        outcome,
        failure: replayFailure(code),
      });
      expect(await state.run()).toMatchObject({
        status,
        attempted,
        errors: 1,
        retryExhausted: outcome === "retry-exhausted" ? 1 : 0,
      });
      expect(state.counts()).toMatchObject({
        spent: attempted,
        leased: false,
        slotted: false,
      });
    }
  },
);

test("an admitted retained receipt does not dispatch after the operator stops the tick", async () => {
  const state = withRetainedEvidence();
  state.dependencies.killRequested = async () => state.counts().spent !== 0;
  let dispatches = 0;
  state.dependencies.replayFailureEvidence = async () => {
    dispatches += 1;
    return { outcome: "applied" };
  };
  expect(await state.run()).toMatchObject({ status: "killed", attempted: 0 });
  expect(state.counts()).toMatchObject({
    spent: 1,
    leased: false,
    slotted: false,
  });
  expect(dispatches).toBe(0);
});

test("invalid invocation bounds fail before reading or reserving a source", async () => {
  const cases = [
    ...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map((maxRows) => ({
      maxRows,
    })),
    ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((maxDurationMs) => ({
      maxDurationMs,
    })),
  ];
  for (const bounds of cases) {
    const state = fixture();
    let selected = false;
    state.dependencies.chooseSource = async () => {
      selected = true;
      return state.source;
    };
    const result = await Result.tryPromise({
      try: async () =>
        await runBackgroundReplayTick({
          dependencies: state.dependencies,
          maxRows: 1,
          maxDurationMs: 60_000,
          ...bounds,
        }),
      catch: (cause) => cause,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toMatchObject({
        message: "Replay tick bounds must be positive",
      });
    }
    expect(selected).toBe(false);
    expect(state.counts().spent).toBe(0);
  }
});

test("an empty selection exits without acquiring ownership or charging rows", async () => {
  const state = fixture();
  state.dependencies.chooseSource = async () => null;
  expect(await state.run()).toMatchObject({
    status: "empty",
    source: null,
    attempted: 0,
  });
  expect(state.counts()).toEqual({
    spent: 0,
    completed: 0,
    writes: 0,
    leased: false,
    slotted: false,
  });
});

test("budget exhaustion exits and a fresh UTC day's budget permits more work", async () => {
  const state = fixture(2);
  expect((await state.run()).status).toBe("budget-exhausted");
  expect((await state.run()).applied).toBe(0);
  state.nextDay();
  expect((await state.run()).applied).toBe(2);
});

test("a gate stop after one row holds without reserving the next row", async () => {
  const state = fixture();
  state.dependencies.gate = async () => ({
    kind: state.counts().completed === 0 ? "normal" : "unknown",
    signals: [],
  });
  const report = await state.run();
  expect(report.status).toBe("held");
  expect(state.counts().spent).toBe(1);
  expect(state.counts().completed).toBe(1);
});

test("kill switches at batch boundaries and during health I/O prevent new reservations", async () => {
  const state = fixture();
  state.dependencies.killRequested = async () => state.counts().completed === 1;
  expect((await state.run()).status).toBe("killed");
  expect(state.counts().spent).toBe(1);
  const duringHealth = fixture();
  let killed = false;
  duringHealth.dependencies.killRequested = async () => killed;
  duringHealth.dependencies.gate = async () => {
    killed = true;
    return { kind: "normal", signals: [] };
  };
  expect((await duringHealth.run()).status).toBe("killed");
  expect(duringHealth.counts().spent).toBe(0);
});

test("dry runs charge durable admission without acquiring apply ownership", async () => {
  const state = fixture();
  state.source.mode = "dry-run";
  const report = await state.run(4);
  expect(report.attempted).toBe(3);
  expect(report.applied).toBe(0);
  expect(state.counts()).toEqual({
    spent: 3,
    completed: 0,
    writes: 6,
    leased: false,
    slotted: false,
  });
});

test("cancellation or elapsed bounds during admission prevent replay and release ownership", async () => {
  for (const boundary of ["slot", "pending", "reservation"] as const) {
    for (const stop of ["killed", "time-limit"] as const) {
      const state = fixture();
      let killed = false;
      state.dependencies.killRequested = async () => killed;
      const interrupt = async () => {
        if (stop === "killed") {
          killed = true;
        } else {
          await state.dependencies.sleep(60_000);
        }
      };
      if (boundary === "slot") {
        const acquire = state.dependencies.acquireHeavySlot;
        state.dependencies.acquireHeavySlot = async () => {
          const release = await acquire();
          await interrupt();
          return release;
        };
      } else if (boundary === "pending") {
        const pending = state.dependencies.pendingBatch;
        state.dependencies.pendingBatch = async (...args) => {
          const result = await pending(...args);
          await interrupt();
          return result;
        };
      } else {
        const reserve = state.dependencies.reserveBatch;
        state.dependencies.reserveBatch = async (...args) => {
          const result = await reserve(...args);
          await interrupt();
          return result;
        };
      }
      const report = await state.run();
      expect(report.status).toBe(stop);
      expect(report.attempted).toBe(0);
      expect(state.counts().spent).toBe(boundary === "reservation" ? 1 : 0);
      expect(state.counts().completed).toBe(0);
      expect(state.counts().leased).toBe(false);
      expect(state.counts().slotted).toBe(false);
    }
  }
});

test("overlapping ticks admit only one owner while replay waits on external I/O", async () => {
  const state = fixture();
  const entered = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  state.dependencies.replay = async (batch) => {
    entered.resolve(undefined);
    await resume.promise;
    return state.success(batch);
  };
  const first = state.run(1);
  await entered.promise;
  expect((await state.run(1)).status).toBe("lease-unavailable");
  expect(state.counts().spent).toBe(1);
  resume.resolve(undefined);
  expect((await first).applied).toBe(1);
  expect(state.counts().completed).toBe(1);
});

test("a failed receipt completion resumes the charged reservation before selecting new work", async () => {
  const state = fixture(1);
  const complete = state.dependencies.completeBatch;
  state.dependencies.completeBatch = async () => {
    throw new TypeError("receipt unavailable");
  };
  const failed = await state.run();
  expect(failed.errors).toBe(1);
  expect(failed.applied).toBe(0);
  expect(state.counts().spent).toBe(1);
  expect(state.counts().leased).toBe(false);
  state.dependencies.completeBatch = complete;
  const report = await state.run();
  expect(report.applied).toBe(1);
  expect(state.counts().spent).toBe(1);
  expect(state.counts().completed).toBe(1);
});

test("retryable outcomes persist a deferred receipt before ending a bounded tick", async () => {
  const state = fixture(1);
  state.dependencies.replay = async (batch) => {
    const report = state.success(batch);
    report.outcomes.applied = 0;
    report.outcomes.retryable = 1;
    return report;
  };
  expect((await state.run()).status).toBe("failed");
  expect(state.counts().completed).toBe(0);
  state.dependencies.replay = async (batch) => state.success(batch);
  expect((await state.run()).applied).toBe(1);
  expect(state.counts().spent).toBe(1);
});

test("a halted replay without visited rows never completes its reservation", async () => {
  const state = fixture();
  state.dependencies.replay = async (batch) => {
    const report = state.success(batch);
    report.visited = 0;
    report.outcomes.applied = 0;
    report.haltReason = "source lease lost";
    return report;
  };
  const report = await state.run();
  expect(report.status).toBe("failed");
  expect(report.errors).toBe(1);
  expect(state.counts().completed).toBe(0);
});

test("higher priority work can claim the heavy slot at the next batch boundary", async () => {
  const state = fixture();
  const acquire = state.dependencies.acquireHeavySlot;
  const order: string[] = [];
  state.dependencies.acquireBatchLane = async () => {
    order.push("lane");
    return async () => {
      order.push("release lane");
    };
  };
  state.dependencies.acquireHeavySlot = async () => {
    order.push("slot");
    if (state.counts().completed !== 0) {
      return null;
    }
    const release = await acquire();
    if (release === null) {
      return null;
    }
    return async () => {
      order.push("release slot");
      await release();
    };
  };
  expect((await state.run()).status).toBe("slot-unavailable");
  expect(order).toEqual([
    "lane",
    "slot",
    "release slot",
    "release lane",
    "lane",
    "slot",
    "release lane",
  ]);
  expect(state.counts().completed).toBe(1);
  expect(state.counts().spent).toBe(1);
  expect(state.counts().leased).toBe(false);
  expect(state.counts().slotted).toBe(false);
});

test("a deferred throwing row yields to later rows within the same tick", async () => {
  const state = fixture(4);
  const pending = state.dependencies.pendingBatch;
  let deferred = false;
  const seen: string[] = [];
  const failures: string[] = [];
  state.dependencies.pendingBatch = async (...args) =>
    deferred ? { type: "empty" } : await pending(...args);
  state.dependencies.recordFailure = async (batch, failure) => {
    deferred = true;
    failures.push(batch.id);
    expect(failure).toMatchObject({
      code: "adapter-exception",
      messageClass: "adapter",
      scope: "row",
    });
    return "retryable";
  };
  state.dependencies.replay = async (batch) => {
    seen.push(batch.id);
    if (seen.length === 1) {
      throw new ReplayStageError({
        message: "fixture exception with content that must not persist",
        failure: replayFailure("adapter-exception"),
      });
    }
    return state.success(batch);
  };
  const report = await state.run(4);
  expect(failures).toEqual(seen.slice(0, 1));
  expect(new Set(seen).size).toBe(4);
  expect(report).toMatchObject({
    attempted: 4,
    errors: 1,
    applied: 3,
    failed: 0,
  });
  expect(state.counts().leased).toBe(false);
  expect(state.counts().slotted).toBe(false);
});

// A row held for the references its write would drop is recorded the same
// way: background replay has no flag to accept the loss.
test.each([
  ["failed", "adapter-exception"],
  ["held-lost-citations", "lost-citations"],
] as const)(
  "a row the replay recorded as %s is the reservation's failure, never a completion",
  async (outcome, code) => {
    const state = fixture(1);
    const failures: unknown[] = [];
    let completed = 0;
    state.dependencies.completeBatch = async () => {
      completed += 1;
      return await Promise.resolve("applied" as const);
    };
    state.dependencies.recordFailure = async (_batch, failure) => {
      failures.push(failure);
      return await Promise.resolve("retryable" as const);
    };
    state.dependencies.replay = async (batch) => {
      const report = state.success(batch);
      report.outcomes.applied = 0;
      report.outcomes[outcome] = 1;
      report.rowFailure = replayFailure(code);
      return await Promise.resolve(report);
    };
    const report = await state.run(1);
    expect(completed).toBe(0);
    expect(failures).toEqual([expect.objectContaining({ code, scope: "row" })]);
    expect(report).toMatchObject({ attempted: 1, errors: 1, applied: 0 });
  },
);

test("tick counts use the verified completion disposition rather than the replay claim", async () => {
  const state = fixture(1);
  state.dependencies.completeBatch = async () => "blocked";
  const report = await state.run(1);
  expect(report.applied).toBe(0);
  expect(report.blocked).toBe(1);
});

test("a persisted hold short-circuits before a lease or reservation", async () => {
  const state = fixture(1);
  state.dependencies.loadGateState = async () => ({
    ...initialBatchState(),
    heldSince: state.dependencies.now(),
    holdUntil: state.dependencies.now() + 60_000,
  });
  state.dependencies.acquireLease = async () => {
    throw new TypeError("held tick reached lease");
  };
  expect((await state.run()).status).toBe("held");
  expect(state.counts().spent).toBe(0);
});

test("an unknown or failed preflight gate never selects or leases a source", async () => {
  for (const kind of ["unknown", "stop", "error"] as const) {
    const state = fixture();
    state.dependencies.chooseSource = async () => {
      throw new TypeError("held tick reached probe");
    };
    state.dependencies.gate = async () => {
      if (kind === "error") {
        throw new TypeError("fixture gate unavailable");
      }
      return { kind, signals: [] };
    };
    expect((await state.run()).status).toBe("held");
    expect(state.counts().writes).toBe(0);
  }
});

test("a dry run records each preview cursor without completing an apply reservation", async () => {
  const state = fixture(3);
  state.source.mode = "dry-run";
  const previews: string[] = [];
  const advance = state.dependencies.advancePreview;
  state.dependencies.advancePreview = async (batch) => {
    previews.push(batch.decisionId);
    await advance(batch);
  };
  expect((await state.run(3)).attempted).toBe(3);
  expect(new Set(previews).size).toBe(3);
  expect(state.counts().spent).toBe(3);
  expect(state.counts().completed).toBe(0);
});

test("systemic failures stop before another row, while pick-up precedes every writer", async () => {
  for (const code of [
    "stored-raw-read",
    "receipt-write",
    "writer-retryable",
    "unexpected",
  ] as const) {
    const state = fixture(20);
    let pickedUp = false;
    let settlements = 0;
    state.dependencies.pickUpBatch = async () => {
      pickedUp = true;
      return "ready";
    };
    state.dependencies.replay = async () => {
      expect(pickedUp).toBe(true);
      throw new ReplayStageError({
        message: "fixture outage",
        failure: replayFailure(code),
      });
    };
    state.dependencies.recordFailure = async (_batch, failure) => {
      expect(failure.scope).toBe("systemic");
      settlements += 1;
      return "retryable";
    };
    expect(await state.run(20)).toMatchObject({
      status: "failed",
      attempted: 1,
      failed: 0,
    });
    expect(settlements).toBe(1);
    expect(state.counts().leased).toBe(false);
    expect(state.counts().slotted).toBe(false);
  }
});

test("the hard deadline settles as systemic and yields a successful time limit", async () => {
  const state = fixture();
  const controller = new AbortController();
  state.dependencies.replay = async () => {
    controller.abort();
    throw controller.signal.reason;
  };
  let settled = false;
  state.dependencies.recordFailure = async (_batch, failure) => {
    expect(failure).toMatchObject({ code: "tick-deadline", scope: "systemic" });
    settled = true;
    return "retryable";
  };
  const report = await runBackgroundReplayTick({
    dependencies: state.dependencies,
    maxRows: 3,
    maxDurationMs: 60_000,
    signal: controller.signal,
  });
  expect(report.status).toBe("time-limit");
  expect(settled).toBe(true);
});

test("exhausted and terminal pickups remain visible and yield without invoking their writer", async () => {
  for (const outcome of ["retry-exhausted", "retry-terminal"] as const) {
    const state = fixture(3);
    const pending = state.dependencies.pendingBatch;
    let exhausted = false;
    state.dependencies.pendingBatch = async (...args) =>
      exhausted ? { type: "empty" } : await pending(...args);
    state.dependencies.pickUpBatch = async () => {
      if (!exhausted) {
        exhausted = true;
        return outcome;
      }
      return "ready";
    };
    const report = await state.run(3);
    expect(report).toMatchObject({
      status: "row-limit",
      attempted: 3,
      failed: 1,
      errors: 1,
      applied: 2,
      retryExhausted: Number(outcome === "retry-exhausted"),
      retryTerminal: Number(outcome === "retry-terminal"),
    });
    expect(state.counts().completed).toBe(2);
    expect(state.counts().leased).toBe(false);
    expect(state.counts().slotted).toBe(false);
  }
});

test("completion and failure settlement expose exhausted and terminal rows while allowing later work", async () => {
  for (const outcome of ["retry-exhausted", "retry-terminal"] as const) {
    for (const path of ["completion", "failure"] as const) {
      const state = fixture(2);
      let first = true;
      if (path === "completion") {
        const complete = state.dependencies.completeBatch;
        state.dependencies.completeBatch = async (...args) => {
          if (first) {
            first = false;
            return outcome;
          }
          return await complete(...args);
        };
      } else {
        state.dependencies.recordFailure = async () => outcome;
        state.dependencies.replay = async (batch) => {
          if (first) {
            first = false;
            throw new ReplayStageError({
              message: "fixture systemic failure",
              failure: replayFailure("adapter-exception"),
            });
          }
          return state.success(batch);
        };
      }
      expect(await state.run(2)).toMatchObject({
        status: "row-limit",
        attempted: 2,
        failed: 1,
        errors: 1,
        applied: 1,
        retryExhausted: Number(outcome === "retry-exhausted"),
        retryTerminal: Number(outcome === "retry-terminal"),
      });
    }
  }
});

test("an isolated systemic row yields while a real outage stops without exhausting a row", async () => {
  for (const disposition of ["isolated", "retryable"] as const) {
    const state = fixture(4);
    const pending = state.dependencies.pendingBatch;
    let deferred = false;
    let work = 0;
    state.dependencies.pendingBatch = async (...args) =>
      deferred ? { type: "empty" } : await pending(...args);
    state.dependencies.replay = async (batch) => {
      work += 1;
      if (work === 1) {
        throw new ReplayStageError({
          message: "fixture row timeout",
          failure: replayFailure("stored-raw-timeout"),
        });
      }
      return state.success(batch);
    };
    state.dependencies.recordFailure = async () => {
      deferred = true;
      return disposition;
    };
    const result = await state.run(4);
    expect(result).toMatchObject(
      disposition === "isolated"
        ? { status: "row-limit", attempted: 4, applied: 3, failed: 0 }
        : { status: "failed", attempted: 1, applied: 0, failed: 0 },
    );
  }
});

test("dry-run failures preserve the cursor and retry the same charged row on the next tick", async () => {
  for (const code of REPLAY_FAILURE_CODES) {
    for (const outcome of ["report", "throw"] as const) {
      const state = fixture(1);
      state.source.mode = "dry-run";
      const failure = replayFailure(code);
      const seen: string[] = [];
      const recorded: string[] = [];
      const advanced: string[] = [];
      const advance = state.dependencies.advancePreview;
      state.dependencies.advancePreview = async (batch) => {
        advanced.push(batch.decisionId);
        await advance(batch);
      };
      state.dependencies.recordFailure = async (batch, recordedFailure) => {
        expect(recordedFailure).toMatchObject(failure);
        recorded.push(batch.decisionId);
        return "retryable";
      };
      state.dependencies.replay = async (batch, { apply }) => {
        expect(apply).toBe(false);
        seen.push(batch.decisionId);
        if (outcome === "throw") {
          throw new ReplayStageError({
            message: "fixture preview failure",
            failure,
          });
        }
        const report = state.success(batch);
        report.outcomes.applied = 0;
        report.outcomes.retryable = 1;
        report.failure = failure;
        return report;
      };
      const failed = await state.run(10);
      const failureStatus = failure.scope === "row" ? "retryable" : "failed";
      expect(failed).toMatchObject({
        status: code === "tick-deadline" ? "time-limit" : failureStatus,
        attempted: 1,
        errors: 1,
        applied: 0,
      });
      expect(recorded).toEqual(seen);
      expect(recorded).toHaveLength(1);
      expect(advanced).toEqual([]);
      expect(state.counts().spent).toBe(1);
      state.dependencies.replay = async (batch) => {
        seen.push(batch.decisionId);
        const report = state.success(batch);
        report.outcomes.applied = 0;
        report.outcomes["would-apply"] = 1;
        return report;
      };
      expect((await state.run(1)).attempted).toBe(1);
      expect(seen).toHaveLength(2);
      expect(new Set(seen).size).toBe(1);
      expect(advanced).toEqual(recorded);
      expect(recorded).toHaveLength(1);
      expect(state.counts().spent).toBe(1);
      expect(state.counts().completed).toBe(0);
    }
  }
});

test("terminal dry-run failures count as reviewed failures and allow later previews", async () => {
  const state = fixture(10);
  state.source.mode = "dry-run";
  const seen: string[] = [];
  const advance = state.dependencies.advancePreview;
  state.dependencies.recordFailure = async (batch) => {
    // The store atomically persists the terminal receipt and preview cursor.
    await advance(batch);
    return "failed";
  };
  state.dependencies.replay = async (batch) => {
    seen.push(batch.decisionId);
    const report = state.success(batch);
    report.outcomes.applied = 0;
    if (seen.length === 1) {
      report.outcomes.retryable = 1;
      report.failure = replayFailure("adapter-exception");
    } else {
      report.outcomes["would-apply"] = 1;
    }
    return report;
  };
  expect(await state.run(2)).toMatchObject({
    status: "row-limit",
    attempted: 2,
    failed: 1,
    errors: 1,
    applied: 0,
  });
  expect(new Set(seen).size).toBe(2);
});

test("a dry-run row out of attempts counts as failed, unread, and the tick goes on behind it", async () => {
  const state = fixture(10);
  state.source.mode = "dry-run";
  const exhausted = createSafeId<"caseLawDecision">();
  const resumedAfter: (string | null)[] = [];
  const { previewBatch, replay } = state.dependencies;
  state.dependencies.previewBatch = async (source, after) => {
    resumedAfter.push(after);
    return resumedAfter.length === 1
      ? { type: "preview-exhausted", decisionId: exhausted }
      : await previewBatch(source, after);
  };
  const read: string[] = [];
  state.dependencies.replay = async (batch, options) => {
    read.push(batch.decisionId);
    return await replay(batch, options);
  };
  expect(await state.run(2)).toMatchObject({
    status: "row-limit",
    attempted: 2,
    failed: 1,
    errors: 1,
    applied: 0,
  });
  expect(resumedAfter).toEqual([null, exhausted]);
  expect(read).toHaveLength(1);
  expect(read).not.toContain(exhausted);
});

test("a dry-run tick stopped between admission and reading gives the attempt back", async () => {
  for (const stop of ["killed", "time-limit"] as const) {
    const state = fixture(10);
    state.source.mode = "dry-run";
    const { previewBatch } = state.dependencies;
    state.dependencies.previewBatch = async (...args) => {
      const admission = await previewBatch(...args);
      if (stop === "killed") {
        state.dependencies.killRequested = async () => true;
      } else {
        await state.dependencies.sleep(60_000);
      }
      return admission;
    };
    state.dependencies.replay = async () => {
      throw new TypeError("a stopped tick read its row");
    };
    const returned: unknown[] = [];
    state.dependencies.recordFailure = async (_batch, failure) => {
      returned.push(failure);
      return "retryable";
    };
    expect(await state.run()).toMatchObject({ status: stop, attempted: 0 });
    expect(returned).toEqual([
      expect.objectContaining({ code: "tick-cancelled", scope: "systemic" }),
    ]);
  }
});

test("dry-run retryable or halted reports without failure metadata never advance the cursor", async () => {
  for (const outcome of [
    "retryable",
    "withdraw-incomplete",
    "halted",
  ] as const) {
    const state = fixture(1);
    state.source.mode = "dry-run";
    let recorded = 0;
    let advanced = 0;
    state.dependencies.recordFailure = async (_batch, failure) => {
      expect(failure).toMatchObject({
        code: "writer-retryable",
        scope: "systemic",
      });
      recorded += 1;
      return "retryable";
    };
    state.dependencies.advancePreview = async () => {
      advanced += 1;
    };
    state.dependencies.replay = async (batch) => {
      const report = state.success(batch);
      report.outcomes.applied = 0;
      if (outcome === "halted") {
        report.visited = 0;
        report.haltReason = "source lease lost";
      } else {
        report.outcomes[outcome] = 1;
      }
      return report;
    };
    expect(await state.run(10)).toMatchObject({
      status: "failed",
      attempted: 1,
      errors: 1,
    });
    expect(recorded).toBe(1);
    expect(advanced).toBe(0);
  }
});

test("dry-run admission propagates exhaustion and deferred retries without using apply receipts", async () => {
  for (const admission of ["budget-exhausted", "waiting", "empty"] as const) {
    const state = fixture();
    state.source.mode = "dry-run";
    state.dependencies.previewBatch = async () => ({ type: admission });
    state.dependencies.pendingBatch = async () => {
      throw new TypeError("preview reached apply recovery");
    };
    state.dependencies.reserveBatch = async () => {
      throw new TypeError("preview reached apply reservation");
    };
    state.dependencies.pickUpBatch = async () => {
      throw new TypeError("preview reached apply pickup");
    };
    state.dependencies.completeBatch = async () => {
      throw new TypeError("preview reached apply completion");
    };
    state.dependencies.replay = async () => {
      throw new TypeError("unadmitted preview reached replay");
    };
    const statuses = {
      "budget-exhausted": "budget-exhausted",
      waiting: "retryable",
      empty: "complete",
    } as const;
    expect(await state.run()).toMatchObject({
      status: statuses[admission],
      attempted: 0,
      errors: 0,
    });
    expect(state.counts().spent).toBe(0);
  }
});

test("dry-run ticks share a durable UTC-day budget with apply reservations", async () => {
  const state = fixture(3);
  state.source.mode = "dry-run";
  expect((await state.run(2)).attempted).toBe(2);
  expect(await state.run(2)).toMatchObject({
    status: "budget-exhausted",
    attempted: 1,
  });
  expect(await state.run(2)).toMatchObject({
    status: "budget-exhausted",
    attempted: 0,
  });
  state.source.mode = "enrolled";
  expect(await state.run(2)).toMatchObject({
    status: "budget-exhausted",
    attempted: 0,
  });
  expect(state.counts().spent).toBe(3);
  state.nextDay();
  expect((await state.run(2)).applied).toBe(2);
});

test("a waiting chunk runs between every pair of replay batches, including previews", async () => {
  for (const mode of ["enrolled", "dry-run"] as const) {
    const state = fixture();
    state.source.mode = mode;
    const order: string[] = [];
    let held = false;
    state.dependencies.acquireBatchLane = async () => {
      expect(held).toBe(false);
      held = true;
      return async () => {
        held = false;
        order.push("chunk");
      };
    };
    const { reserveBatch, previewBatch, completeBatch, advancePreview } =
      state.dependencies;
    state.dependencies.reserveBatch = async (...args) => {
      expect(held).toBe(true);
      return await reserveBatch(...args);
    };
    state.dependencies.previewBatch = async (...args) => {
      expect(held).toBe(true);
      return await previewBatch(...args);
    };
    state.dependencies.completeBatch = async (...args) => {
      expect(held).toBe(true);
      return await completeBatch(...args);
    };
    state.dependencies.advancePreview = async (batch) => {
      expect(held).toBe(true);
      await advancePreview(batch);
    };
    const replay = state.dependencies.replay;
    state.dependencies.replay = async (...args) => {
      order.push("row");
      return await replay(...args);
    };
    const gate = state.dependencies.gate;
    state.dependencies.gate = async () => {
      expect(held).toBe(false);
      return await gate();
    };
    expect((await state.run(3)).attempted).toBe(3);
    expect(order).toEqual(["row", "chunk", "row", "chunk", "row", "chunk"]);
  }
});

test("lane refusal spends only the remaining tick time and resumes without another charge", async () => {
  const state = fixture();
  const waits: number[] = [];
  const reports: string[] = [];
  state.dependencies.metric = ({ status }) => {
    reports.push(status);
  };
  state.dependencies.acquireBatchLane = async (ms) => {
    waits.push(ms);
    if (waits.length === 2) {
      await state.dependencies.sleep(ms);
      return null;
    }
    await state.dependencies.sleep(1000);
    return async () => {};
  };
  expect(await state.run(2)).toMatchObject({
    status: "time-limit",
    applied: 1,
  });
  expect(waits).toEqual([60_000, 59_000]);
  expect(reports).toEqual(["time-limit"]);
  expect(state.counts()).toMatchObject({
    spent: 1,
    completed: 1,
    leased: false,
    slotted: false,
  });
  expect(await state.run(2)).toMatchObject({ applied: 2 });
  expect(state.counts().spent).toBe(3);
});

test("a kill or deadline at lane grant releases before slot acquisition or preview admission", async () => {
  for (const mode of ["dry-run", "enrolled"] as const) {
    for (const stop of ["killed", "time-limit"] as const) {
      const state = fixture();
      state.source.mode = mode;
      let released = false;
      let slotRequests = 0;
      state.dependencies.acquireHeavySlot = async () => {
        slotRequests += 1;
        return null;
      };
      state.dependencies.acquireBatchLane = async (ms) => {
        if (stop === "killed") {
          state.dependencies.killRequested = async () => true;
        } else {
          await state.dependencies.sleep(ms);
        }
        return async () => {
          released = true;
        };
      };
      expect((await state.run()).status).toBe(stop);
      expect(released).toBe(true);
      expect(slotRequests).toBe(0);
      expect(state.counts().spent).toBe(0);
    }
  }
});

test("a kill between rows stops before joining the lane again", async () => {
  const state = fixture();
  let entries = 0;
  let killed = false;
  state.dependencies.killRequested = async () => killed;
  state.dependencies.acquireBatchLane = async () => {
    entries += 1;
    return async () => {
      killed = true;
    };
  };
  expect((await state.run()).status).toBe("killed");
  expect(entries).toBe(1);
});

test("each grant rechecks slot and lease before charging another reservation", async () => {
  const state = fixture();
  let held = false;
  state.dependencies.acquireBatchLane = async () => {
    held = true;
    return async () => {
      held = false;
    };
  };
  state.dependencies.assertBatchOwnership = async () => {
    expect(held).toBe(true);
    expect(state.counts()).toMatchObject({ leased: true, slotted: true });
    if (state.counts().completed > 0) {
      throw new DOMException("ownership lost", "AbortError");
    }
  };
  const result = await Result.tryPromise(async () => await state.run());
  expect(result.isErr()).toBe(true);
  expect(held).toBe(false);
  expect(state.counts()).toMatchObject({
    spent: 1,
    completed: 1,
    leased: false,
    slotted: false,
  });
});

test("an aborted row yields the lane and its exact reservation resumes", async () => {
  const state = fixture();
  const controller = new AbortController();
  const rows: string[] = [];
  let held = false;
  let session = controller;
  // Cancellation terminates the dedicated backend and rejects further SQL.
  controller.signal.addEventListener("abort", () => {
    held = false;
  });
  state.dependencies.acquireBatchLane = async () => {
    expect(held).toBe(false);
    held = true;
    const signal = session.signal;
    return async () => {
      signal.throwIfAborted();
      held = false;
    };
  };
  state.dependencies.replay = async (batch) => {
    rows.push(batch.id);
    controller.abort();
    return state.success(batch);
  };
  const report = await runBackgroundReplayTick({
    dependencies: state.dependencies,
    maxRows: 1,
    maxDurationMs: 60_000,
    signal: controller.signal,
  });
  expect(report.status).toBe("time-limit");
  expect(held).toBe(false);
  session = new AbortController();
  expect((await state.run(1)).applied).toBe(1);
  expect(rows).toEqual(["receipt-1", "receipt-1"]);
  expect(state.counts().spent).toBe(1);
});

test("a stop that arrives while either lock is released ends the tick with its row kept", async () => {
  for (const lock of ["slot", "lane"] as const) {
    for (const stop of ["time-limit", "killed"] as const) {
      const state = fixture();
      const now = state.dependencies.now;
      let stopped = false;
      state.dependencies.now = () =>
        now() + (stopped && stop === "time-limit" ? 60_000 : 0);
      state.dependencies.killRequested = async () =>
        stopped && stop === "killed";
      if (lock === "slot") {
        state.dependencies.acquireHeavySlot = async () => async () => {
          stopped = true;
        };
        state.dependencies.replay = async (batch) => state.success(batch);
      } else {
        state.dependencies.acquireBatchLane = async () => async () => {
          stopped = true;
        };
      }
      expect(await state.run(1)).toMatchObject({
        status: stop,
        attempted: 1,
        applied: 1,
      });
    }
  }
});

test("a lane that fails to release leaves the committed rows in the tracked report", async () => {
  const state = fixture();
  const failure = new Error("unlock lost its backend");
  const tracked: BackgroundReplayTickReport[] = [];
  let grants = 0;
  state.dependencies.trackReport = (report) => {
    tracked.push(report);
  };
  state.dependencies.acquireBatchLane = async () => {
    grants += 1;
    const grant = grants;
    return async () => {
      if (grant === 2) {
        throw failure;
      }
    };
  };
  const result = await Result.tryPromise({
    try: async () => await state.run(3),
    catch: (cause) => cause,
  });
  expect(result.isErr() && result.error).toBe(failure);
  expect(grants).toBe(2);
  expect(tracked).toHaveLength(1);
  expect(tracked.at(0)).toMatchObject({ attempted: 2, applied: 2 });
});

test("less than a millisecond left never starts a lane wait", async () => {
  const state = fixture();
  let requests = 0;
  state.dependencies.acquireBatchLane = async () => {
    requests += 1;
    return null;
  };
  const report = await runBackgroundReplayTick({
    dependencies: state.dependencies,
    maxRows: 1,
    maxDurationMs: 0.5,
  });
  expect(report.status).toBe("time-limit");
  expect(requests).toBe(0);
});
