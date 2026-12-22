import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import { createTtlCache } from "./ttl-cache";

const KEYS = ["a", "b", "c"] as const;
const TTL_MS = 10;
const MAX_ENTRIES = 2;

type SimulatedLoadFailure = {
  readonly kind: "simulated-load-failure";
  readonly loadId: number;
};

const isSimulatedLoadFailure = (
  value: unknown,
): value is SimulatedLoadFailure =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  value.kind === "simulated-load-failure" &&
  "loadId" in value &&
  typeof value.loadId === "number";

type LoadResult = {
  loadId: number;
  key: string;
  loadStartedAt: number;
  degraded: boolean;
};

type PendingLoad = {
  loadId: number;
  key: string;
  loadStartedAt: number;
  resolve: (value: LoadResult) => void;
  reject: (err: SimulatedLoadFailure) => void;
};

type PendingRead = {
  readId: number;
  key: string;
  readStartedAt: number;
  readStartedSeq: number;
  /** The load this read ran itself, when it missed. */
  ownLoadId: number | null;
  settled: boolean;
  outcome?:
    | { ok: true; value: LoadResult; settledAt: number }
    | { ok: false; loadId: number; settledAt: number };
};

type SettledLoad = {
  key: string;
  loadStartedAt: number;
  kind: "kept" | "degraded" | "failed";
  settledAt: number;
  settledSeq: number;
};

type CacheHarness = {
  now: number;
  eventSeq: number;
  nextLoadId: number;
  nextReadId: number;
  cache: ReturnType<typeof createTtlCache<LoadResult>>;
  pendingLoads: PendingLoad[];
  settledLoads: Map<number, SettledLoad>;
  reads: PendingRead[];
};

type Act =
  | { op: "startRead"; key: string }
  | { op: "settleLoad"; loadId: number; kind: "kept" | "degraded" | "failed" }
  | { op: "tick"; delta: number };

type Reply =
  | {
      op: "startRead";
      readId: number;
      key: string;
      readStartedAt: number;
      startedLoadId: number | null;
    }
  | {
      op: "settleLoad";
      loadId: number;
      kind: "kept" | "degraded" | "failed";
      settledAt: number;
    }
  | { op: "tick"; now: number };

type Snap = {
  now: number;
  pendingLoadIds: number[];
  settledReads: {
    readId: number;
    key: string;
    readStartedAt: number;
    readStartedSeq: number;
    ownLoadId: number | null;
    outcome:
      | {
          ok: true;
          loadId: number;
          loadStartedAt: number;
          degraded: boolean;
          settledAt: number;
        }
      | { ok: false; loadId: number; settledAt: number };
  }[];
  settledLoads: ({ loadId: number } & SettledLoad)[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const cacheHost = host<CacheHarness, Act, Reply, Snap>({
  open: () => {
    let now = 0;
    const cache = createTtlCache<LoadResult>({
      ttlMs: TTL_MS,
      maxEntries: MAX_ENTRIES,
      now: () => now,
      keep: (value) => !value.degraded,
    });
    return {
      get now() {
        return now;
      },
      set now(value: number) {
        now = value;
      },
      eventSeq: 0,
      nextLoadId: 1,
      nextReadId: 1,
      cache,
      pendingLoads: [],
      settledLoads: new Map(),
      reads: [],
    };
  },
  act: async (h, a) => {
    if (a.op === "tick") {
      h.now += a.delta;
      return { op: "tick", now: h.now };
    }
    if (a.op === "startRead") {
      const readId = h.nextReadId++;
      const readStartedAt = h.now;
      const readStartedSeq = ++h.eventSeq;
      let startedLoadId: number | null = null;
      const rec: PendingRead = {
        readId,
        key: a.key,
        readStartedAt,
        readStartedSeq,
        ownLoadId: null,
        settled: false,
      };
      h.reads.push(rec);
      const read = h.cache.read(a.key, async () => {
        const loadId = h.nextLoadId++;
        startedLoadId = loadId;
        rec.ownLoadId = loadId;
        const loadStartedAt = h.now;
        return await new Promise<LoadResult>((resolve, reject) => {
          h.pendingLoads.push({
            loadId,
            key: a.key,
            loadStartedAt,
            resolve,
            reject,
          });
        });
      });
      const readPromise = Promise.allSettled([read]).then(([outcome]) => {
        rec.settled = true;
        if (outcome.status === "fulfilled") {
          rec.outcome = { ok: true, value: outcome.value, settledAt: h.now };
          return undefined;
        }
        const error: unknown = outcome.reason;
        const loadId = isSimulatedLoadFailure(error) ? error.loadId : -1;
        rec.outcome = { ok: false, loadId, settledAt: h.now };
        return undefined;
      });
      await flushMicrotasks();
      await Promise.race([readPromise, Promise.resolve()]);
      return {
        op: "startRead",
        readId,
        key: a.key,
        readStartedAt,
        startedLoadId,
      };
    }
    const idx = h.pendingLoads.findIndex((l) => l.loadId === a.loadId);
    if (idx === -1) {
      return {
        op: "settleLoad",
        loadId: a.loadId,
        kind: a.kind,
        settledAt: h.now,
      };
    }
    const [load] = h.pendingLoads.splice(idx, 1);
    if (load === undefined) {
      return {
        op: "settleLoad",
        loadId: a.loadId,
        kind: a.kind,
        settledAt: h.now,
      };
    }
    if (a.kind === "failed") {
      load.reject({
        kind: "simulated-load-failure",
        loadId: load.loadId,
      });
    } else {
      load.resolve({
        loadId: load.loadId,
        key: load.key,
        loadStartedAt: load.loadStartedAt,
        degraded: a.kind === "degraded",
      });
    }
    await flushMicrotasks();
    const settledAt = h.now;
    const settledSeq = ++h.eventSeq;
    h.settledLoads.set(load.loadId, {
      key: load.key,
      loadStartedAt: load.loadStartedAt,
      kind: a.kind,
      settledAt,
      settledSeq,
    });
    return { op: "settleLoad", loadId: a.loadId, kind: a.kind, settledAt };
  },
  observe: (h) => ({
    now: h.now,
    pendingLoadIds: h.pendingLoads.map((l) => l.loadId),
    settledReads: h.reads.flatMap((r) => {
      if (!r.settled || r.outcome === undefined) {
        return [];
      }
      return [
        {
          readId: r.readId,
          key: r.key,
          readStartedAt: r.readStartedAt,
          readStartedSeq: r.readStartedSeq,
          ownLoadId: r.ownLoadId,
          outcome: r.outcome.ok
            ? {
                ok: true as const,
                loadId: r.outcome.value.loadId,
                loadStartedAt: r.outcome.value.loadStartedAt,
                degraded: r.outcome.value.degraded,
                settledAt: r.outcome.settledAt,
              }
            : {
                ok: false as const,
                loadId: r.outcome.loadId,
                settledAt: r.outcome.settledAt,
              },
        },
      ];
    }),
    settledLoads: [...h.settledLoads.entries()].map(([loadId, info]) => ({
      loadId,
      ...info,
    })),
  }),
});

export default test<Act, Record<string, never>, { cache: typeof cacheHost }>({
  id: "ttl-cache",
  maxSteps: 16,
  concurrency: 3,
  hosts: { cache: cacheHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const key of KEYS) {
      out.push(choice<Act>({ op: "startRead", key }, 3));
    }
    out.push(choice<Act>({ op: "tick", delta: 4 }, 2));
    out.push(choice<Act>({ op: "tick", delta: 10 }, 1));
    for (const loadId of w.snapshots.cache.pendingLoadIds) {
      out.push(choice<Act>({ op: "settleLoad", loadId, kind: "kept" }, 2));
      out.push(choice<Act>({ op: "settleLoad", loadId, kind: "degraded" }, 2));
      out.push(choice<Act>({ op: "settleLoad", loadId, kind: "failed" }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.cache.send(a);
  },
  check(w) {
    const snap = w.snapshots.cache;
    const loadsById = new Map(snap.settledLoads.map((l) => [l.loadId, l]));

    for (const r of snap.settledReads) {
      const load = loadsById.get(r.outcome.loadId);
      assert(
        load !== undefined,
        "known-load",
        `read ${r.readId} got unknown load ${r.outcome.loadId}`,
      );
      expect(load.key, "same-key").toEqual(r.key);
      assert(
        load.loadStartedAt + TTL_MS > r.readStartedAt,
        "not-expired-at-read",
        `read ${r.readId} at t=${r.readStartedAt} got load ${load.loadId} started at t=${load.loadStartedAt}`,
      );
      // A read is answered by the load it ran itself, or by a kept answer
      // that had settled before it started: never by another read's load
      // still in flight, and never by another read's failure or refusal.
      if (r.ownLoadId !== load.loadId) {
        assert(
          load.kind === "kept" && load.settledSeq < r.readStartedSeq,
          "own-load-or-settled-answer",
          `read ${r.readId} at seq=${r.readStartedSeq} received ${load.kind} load ${load.loadId} of another read, settled at seq=${load.settledSeq}`,
        );
      }
    }
  },
});
