import { panic } from "better-result";
import { expect, test } from "bun:test";

import type { backfillHeartbeat } from "@stll/db-load-gate/health";

import {
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
  type schedulerBackfillProgressRecord,
} from "@/api/lib/scheduler/backfill-config";
import type {
  SchedulerDb,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  type OwnCheckpointRead,
  publishBackfillHeartbeats,
  readOwnCheckpoints,
  SCHEDULER_BACKFILL_CHECKPOINTS,
} from "./backfill-heartbeat";

const NOW = Date.parse("2026-10-02T12:00:00Z");

test.each([
  {
    name: "running",
    enabled: true,
    pausedUntil: null,
    heldSince: null,
    age: 0,
    yielded: 0,
    band: "normal",
  },
  {
    name: "persisted hold",
    enabled: true,
    pausedUntil: null,
    heldSince: NOW - 60_000,
    age: 0,
    yielded: 1,
    band: "stop",
  },
  {
    name: "operator pause",
    enabled: true,
    pausedUntil: new Date(NOW + 60_000),
    heldSince: null,
    age: 0,
    yielded: 1,
    band: "stop",
  },
  {
    name: "disabled job",
    enabled: false,
    pausedUntil: null,
    heldSince: null,
    age: 0,
    yielded: 1,
    band: "stop",
  },
  {
    name: "expired pause",
    enabled: true,
    pausedUntil: new Date(NOW),
    heldSince: null,
    age: 0,
    yielded: 0,
    band: "normal",
  },
  {
    name: "freshness boundary",
    enabled: true,
    pausedUntil: null,
    heldSince: null,
    age: schedulerBackfillConfig().maxStalenessMs,
    yielded: 0,
    band: "normal",
  },
  {
    name: "old runnable checkpoint",
    enabled: true,
    pausedUntil: null,
    heldSince: null,
    age: schedulerBackfillConfig().maxStalenessMs + 1,
    yielded: 0,
    band: "normal",
  },
])(
  "$name is represented durably without mutating operator state",
  ({ enabled, pausedUntil, heldSince, age, yielded, band }) => {
    const row = {
      id: SCHEDULER_BACKFILL_IDS.expressionIds,
      enabled,
      pausedUntil,
      parkedReason: null,
      lastFailureAt: null,
      batch: {
        heldSince,
        holdCause: heldSince === null ? null : ("load" as const),
      },
      updatedAt: new Date(NOW - age),
    };
    const before = JSON.stringify(row);
    const records: ReturnType<typeof backfillHeartbeat>[] = [];
    publishBackfillHeartbeats({
      rows: [row],
      now: NOW,
      emit: (record) => {
        records.push(record);
      },
    });
    expect(records.find(({ Backfill }) => Backfill === row.id)).toMatchObject({
      BackfillYielded: yielded,
      band,
      heldSince: heldSince ?? (yielded === 1 ? NOW : null),
    });
    expect(JSON.stringify(row)).toBe(before);
  },
);

test("boot and missing checkpoints emit one root EMF gauge per known backfill", () => {
  const records: ReturnType<typeof backfillHeartbeat>[] = [];
  publishBackfillHeartbeats({
    rows: [
      {
        id: SCHEDULER_BACKFILL_IDS.provisionState,
        enabled: true,
        pausedUntil: null,
        parkedReason: null,
        lastFailureAt: null,
        batch: null,
      },
    ],
    now: NOW,
    emit: (record) => {
      records.push(record);
    },
  });
  expect(records.map(({ Backfill }) => Backfill)).toEqual(
    Object.values(SCHEDULER_BACKFILL_IDS),
  );
  for (const record of records) {
    expect(record).toMatchObject({
      BackfillYielded: 1,
      band: "unknown",
      _aws: {
        Timestamp: NOW,
        CloudWatchMetrics: [
          {
            Namespace: "Stella/Backfill",
            Dimensions: [["Backfill"]],
            Metrics: [{ Name: "BackfillYielded", Unit: "Count" }],
          },
        ],
      },
    });
  }
});

test("minute sampling cannot replay transitions and distinguishes each hold cause", () => {
  const reasons = {
    load: "Durable backfill load hold",
    other: "Durable backfill priority or health hold",
    statement_timeout:
      "Durable backfill statement timeout hold at the minimum batch size",
    // An older row recorded no cause, and a newer build may write one this
    // build does not know: both name a hold instead of ending the minute.
    absent: "Durable backfill priority or health hold",
    unknown: "Durable backfill priority or health hold",
  } as const;
  for (const [kind, reason] of Object.entries(reasons)) {
    const records: ReturnType<typeof backfillHeartbeat>[] = [];
    const heldSince = NOW - 60_000;
    const stored = (() => {
      switch (kind) {
        case "absent":
          return { heldSince };
        case "unknown":
          return { heldSince, holdCause: "a_cause_from_a_newer_build" };
        default:
          return { heldSince, holdCause: kind };
      }
    })();
    publishBackfillHeartbeats({
      rows: [
        {
          id: SCHEDULER_BACKFILL_IDS.provisionState,
          enabled: true,
          pausedUntil: null,
          parkedReason: null,
          lastFailureAt: null,
          batch: stored,
        },
      ],
      now: NOW,
      emit: (record) => {
        records.push(record);
      },
    });
    const record = records.find(
      ({ Backfill }) => Backfill === SCHEDULER_BACKFILL_IDS.provisionState,
    );
    expect(record?.BackfillYielded).toBe(1);
    expect(record?.event).toBeNull();
    expect(record?.reason).toBe(reason);
  }
});

test("a parked job reports stop with its reason, held since it parked, over any checkpoint", () => {
  const parkedAt = NOW - 5 * 60_000;
  for (const batch of [
    null,
    { heldSince: null, holdCause: null },
    { heldSince: NOW - 60_000, holdCause: "load" as const },
  ]) {
    const records: ReturnType<typeof backfillHeartbeat>[] = [];
    publishBackfillHeartbeats({
      rows: [
        {
          id: SCHEDULER_BACKFILL_IDS.provisionState,
          enabled: true,
          pausedUntil: null,
          parkedReason: "statement-timeout",
          lastFailureAt: new Date(parkedAt),
          batch,
        },
      ],
      now: NOW,
      emit: (record) => {
        records.push(record);
      },
    });
    const record = records.find(
      ({ Backfill }) => Backfill === SCHEDULER_BACKFILL_IDS.provisionState,
    );
    expect(record).toMatchObject({
      BackfillYielded: 1,
      band: "stop",
      heldSince: parkedAt,
      reason:
        "Scheduler job parked (statement-timeout); the next release runs it again",
    });
  }
});

const IDENTIFIER_PROGRESS = {
  BackfillDecisionsScanned: 1200,
  BackfillCitationsScanned: 54_000,
  BackfillRepaired: 7,
};

const identifierRow = {
  id: SCHEDULER_BACKFILL_IDS.decisionIdentifiers,
  enabled: true,
  pausedUntil: null,
  parkedReason: null,
  lastFailureAt: null,
  batch: null,
};

/** The identifier backfill's heartbeat and progress records for one minute. */
const publishIdentifier = ({
  rows = [identifierRow],
  read,
}: {
  rows?: Parameters<typeof publishBackfillHeartbeats>[0]["rows"];
  read?: OwnCheckpointRead;
}) => {
  const heartbeats: ReturnType<typeof backfillHeartbeat>[] = [];
  const progress: ReturnType<typeof schedulerBackfillProgressRecord>[] = [];
  publishBackfillHeartbeats({
    rows,
    ownCheckpoints: new Map(
      read === undefined
        ? []
        : [[SCHEDULER_BACKFILL_IDS.decisionIdentifiers, read]],
    ),
    now: NOW,
    emit: (record) => {
      heartbeats.push(record);
    },
    emitProgress: (record) => {
      progress.push(record);
    },
  });
  return {
    heartbeat: heartbeats.find(
      ({ Backfill }) => Backfill === SCHEDULER_BACKFILL_IDS.decisionIdentifiers,
    ),
    progress,
  };
};

const IDENTIFIER_PASS = {
  version: "typed-identifiers-v2-us",
  phase: "citations",
};

const IDENTIFIER_CHECKPOINT = {
  pass: IDENTIFIER_PASS,
  progress: IDENTIFIER_PROGRESS,
};

const FOUND = { kind: "found", ...IDENTIFIER_CHECKPOINT } as const;

test("each backfill is read from its declared checkpoint and only from it", () => {
  const reasonsWith = ({
    shared,
    own,
  }: {
    shared: boolean;
    own: OwnCheckpointRead;
  }) => {
    const records: ReturnType<typeof backfillHeartbeat>[] = [];
    publishBackfillHeartbeats({
      rows: Object.values(SCHEDULER_BACKFILL_IDS).map((id) => ({
        ...identifierRow,
        id,
        batch: shared ? { heldSince: null, holdCause: null } : null,
      })),
      ownCheckpoints: new Map(
        Object.values(SCHEDULER_BACKFILL_IDS).map((id) => [id, own]),
      ),
      now: NOW,
      emit: (record) => {
        records.push(record);
      },
      emitProgress: () => {},
    });
    return new Map(records.map(({ Backfill, reason }) => [Backfill, reason]));
  };
  const runnable = "Durable backfill checkpoint is runnable";
  const missing = "Missing durable backfill checkpoint";
  const onlyShared = reasonsWith({ shared: true, own: { kind: "missing" } });
  const onlyOwn = reasonsWith({ shared: false, own: FOUND });
  for (const [key, source] of Object.entries(SCHEDULER_BACKFILL_CHECKPOINTS)) {
    const id =
      Object.entries(SCHEDULER_BACKFILL_IDS).find(
        ([candidate]) => candidate === key,
      )?.[1] ?? panic(`${key} has no backfill id`);
    expect([key, onlyShared.get(id), onlyOwn.get(id)]).toEqual([
      key,
      source.kind === "shared" ? runnable : missing,
      source.kind === "shared" ? missing : runnable,
    ]);
  }
  // The own reader is this backfill's; the rest keep the shared state.
  expect(
    Object.entries(SCHEDULER_BACKFILL_CHECKPOINTS)
      .filter(([, source]) => source.kind === "own")
      .map(([key]) => key),
  ).toEqual(["decisionIdentifiers"]);
});

test("a backfill with its own checkpoint is runnable and reports its pass counters", () => {
  const { heartbeat, progress } = publishIdentifier({ read: FOUND });
  expect(heartbeat).toMatchObject({
    BackfillYielded: 0,
    band: "normal",
    heldSince: null,
    reason: "Durable backfill checkpoint is runnable",
  });
  expect(progress).toEqual([
    {
      _aws: {
        Timestamp: NOW,
        CloudWatchMetrics: [
          {
            Namespace: "Stella/Backfill",
            Dimensions: [["Backfill"]],
            Metrics: [
              { Name: "BackfillDecisionsScanned", Unit: "Count" },
              { Name: "BackfillCitationsScanned", Unit: "Count" },
              { Name: "BackfillRepaired", Unit: "Count" },
            ],
          },
        ],
      },
      Backfill: SCHEDULER_BACKFILL_IDS.decisionIdentifiers,
      BackfillPass: "typed-identifiers-v2-us",
      BackfillPhase: "citations",
      event: "backfill.progress",
      ...IDENTIFIER_PROGRESS,
    },
  ]);
});

test.each([
  {
    name: "before its first page",
    read: { kind: "missing" } as const,
    reason: "Missing durable backfill checkpoint",
  },
  {
    name: "when it was not read",
    read: undefined,
    reason: "Missing durable backfill checkpoint",
  },
  {
    name: "when its read failed",
    read: { kind: "unreadable" } as const,
    reason: "Unreadable durable backfill checkpoint",
  },
])(
  "an own checkpoint $name is unknown and counts nothing",
  ({ read, reason }) => {
    const { heartbeat, progress } = publishIdentifier(
      read === undefined ? {} : { read },
    );
    expect(heartbeat).toMatchObject({
      band: "unknown",
      heldSince: NOW,
      reason,
    });
    expect(progress).toEqual([]);
  },
);

test("an own checkpoint does not stand in for a missing scheduler job", () => {
  const { heartbeat, progress } = publishIdentifier({ rows: [], read: FOUND });
  expect(heartbeat).toMatchObject({
    band: "unknown",
    reason: "Missing scheduler job",
  });
  expect(progress).toHaveLength(1);
});

test.each([
  {
    name: "operator pause",
    row: { ...identifierRow, enabled: false },
    heldSince: NOW,
    reason: "Scheduler job disabled or paused by operator",
  },
  {
    name: "park",
    row: {
      ...identifierRow,
      parkedReason: "statement-timeout" as const,
      lastFailureAt: new Date(NOW - 60_000),
    },
    heldSince: NOW - 60_000,
    reason:
      "Scheduler job parked (statement-timeout); the next release runs it again",
  },
])(
  "an $name stops a backfill with its own checkpoint, whose counters still report",
  ({ row, heldSince, reason }) => {
    const { heartbeat, progress } = publishIdentifier({
      rows: [row],
      read: FOUND,
    });
    expect(heartbeat).toMatchObject({ band: "stop", heldSince, reason });
    expect(progress).toHaveLength(1);
  },
);

test("a failed own checkpoint read is reported for that backfill alone", async () => {
  const warnings: string[] = [];
  const reads = await readOwnCheckpoints({
    db: asTestRaw<SchedulerDb>({}),
    logger: asTestRaw<SchedulerTaskContext["logger"]>({
      warn: (event: string) => {
        warnings.push(event);
      },
    }),
    now: new Date(NOW),
    backfills: [
      {
        id: SCHEDULER_BACKFILL_IDS.decisionIdentifiers,
        source: {
          kind: "own",
          read: async () =>
            await Promise.reject(new Error("checkpoint read failed")),
        },
      },
      {
        id: SCHEDULER_BACKFILL_IDS.provisionState,
        source: { kind: "own", read: async () => IDENTIFIER_CHECKPOINT },
      },
      {
        id: SCHEDULER_BACKFILL_IDS.coverage,
        source: { kind: "own", read: async () => null },
      },
      { id: SCHEDULER_BACKFILL_IDS.sitemapTouches, source: { kind: "shared" } },
    ],
  });
  expect([...reads]).toEqual([
    [SCHEDULER_BACKFILL_IDS.decisionIdentifiers, { kind: "unreadable" }],
    [SCHEDULER_BACKFILL_IDS.provisionState, FOUND],
    [SCHEDULER_BACKFILL_IDS.coverage, { kind: "missing" }],
  ]);
  expect(warnings).toEqual(["scheduler.backfill_checkpoint_unreadable"]);
});

test("an operator's pause outranks a park, and a park with no failure time is held from now", () => {
  const records: ReturnType<typeof backfillHeartbeat>[] = [];
  publishBackfillHeartbeats({
    rows: [
      {
        id: SCHEDULER_BACKFILL_IDS.decisionIdentifiers,
        enabled: false,
        pausedUntil: null,
        parkedReason: "statement-timeout",
        lastFailureAt: new Date(NOW - 5 * 60_000),
        batch: { heldSince: null, holdCause: null },
      },
      {
        id: SCHEDULER_BACKFILL_IDS.provisionState,
        enabled: true,
        pausedUntil: null,
        parkedReason: "statement-timeout",
        lastFailureAt: null,
        batch: { heldSince: null, holdCause: null },
      },
    ],
    now: NOW,
    emit: (record) => {
      records.push(record);
    },
  });
  const byId = (id: string) => records.find(({ Backfill }) => Backfill === id);
  expect(byId(SCHEDULER_BACKFILL_IDS.decisionIdentifiers)).toMatchObject({
    band: "stop",
    heldSince: NOW,
    reason: "Scheduler job disabled or paused by operator",
  });
  expect(byId(SCHEDULER_BACKFILL_IDS.provisionState)).toMatchObject({
    band: "stop",
    heldSince: NOW,
    reason:
      "Scheduler job parked (statement-timeout); the next release runs it again",
  });
});
