import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "concurrency-primitives",
  capability:
    "Sleeping, yielding to the event loop, computing retry delays, removing a folder that is still held, cleaning up after async work, and partitioning arrays",
  owner: ["packages/concurrency/"],
  summary:
    "`sleep` owns promise delays and cancellation rejection, `backoffDelay` " +
    "owns retry arithmetic with explicit jitter policies, `nextMacrotask` " +
    "and `createEventLoopSlicer` own giving way to timers and I/O during " +
    "long CPU passes, `withCleanup` owns lowering a component's in-flight " +
    "flag after work that may fail, `removeFolder` owns removing a folder " +
    "an ended program may still hold, and `chunk` owns " +
    "consecutive array partitions. Use their explicit package subpaths. " +
    "The `no-hand-rolled-concurrency` rule guards direct resolver timers " +
    "and named duplicate helpers. Native timers, atomic SQL retries, " +
    "overlapping windows, and token-budget slicing retain their contracts.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
