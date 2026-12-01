import { Result } from "better-result";

import type { ContinuationStore } from "@/api/lib/legal-search/public-read-continuation";

/** One coordination store two API tasks share, on a clock the test moves. */
export const createFakeContinuationStore = () => {
  const values = new Map<string, { value: string; expiresAt: number }>();
  let available = true;
  let clock = 0;
  const live = (key: string) => {
    const entry = values.get(key);
    if (entry === undefined) {
      return null;
    }
    if (entry.expiresAt <= clock) {
      values.delete(key);
      return null;
    }
    return entry.value;
  };
  const put = (key: string, value: string, ttlMs: number) => {
    values.set(key, { value, expiresAt: clock + ttlMs });
  };
  const guarded = async <T>(run: () => T) =>
    await Promise.resolve(
      available
        ? Result.ok(run())
        : Result.err({ type: "unavailable" as const, cause: "down" }),
    );
  const store: ContinuationStore = {
    readSpec: async (id) => await guarded(() => live(`spec:${id}`)),
    writeSpec: async (id, spec, ttl) =>
      await guarded(() => {
        put(`spec:${id}`, spec, ttl);
      }),
    readFinished: async (id) => await guarded(() => live(`done:${id}`)),
    readFinishedTtl: async (id) =>
      await guarded(() => {
        const entry = values.get(`done:${id}`);
        return entry === undefined || entry.expiresAt <= clock
          ? null
          : entry.expiresAt - clock;
      }),
    writeFinished: async (id, done, ttl) =>
      await guarded(() => {
        put(`done:${id}`, done, ttl);
      }),
    replaceFinished: async (id, expected, done, ttl) =>
      await guarded(() => {
        if (live(`done:${id}`) !== expected) {
          return false;
        }
        put(`done:${id}`, done, ttl);
        return true;
      }),
    readProgress: async (id) => await guarded(() => live(`prog:${id}`)),
    writeProgress: async (id, progress, ttl) =>
      await guarded(() => {
        put(`prog:${id}`, progress, ttl);
      }),
    acquireLease: async (id, owner, ttl) =>
      await guarded(() => {
        if (live(`lease:${id}`) !== null) {
          return false;
        }
        put(`lease:${id}`, owner, ttl);
        return true;
      }),
    renewLease: async (id, owner, ttl) =>
      await guarded(() => {
        if (live(`lease:${id}`) !== owner) {
          return false;
        }
        put(`lease:${id}`, owner, ttl);
        return true;
      }),
    releaseLease: async (id, owner) =>
      await guarded(() => {
        if (live(`lease:${id}`) === owner) {
          values.delete(`lease:${id}`);
        }
      }),
    countAttempt: async (id, ttl) =>
      await guarded(() => {
        const current = live(`attempts:${id}`);
        if (current === null) {
          put(`attempts:${id}`, "1", ttl);
          return 1;
        }
        const next = Number(current) + 1;
        const entry = values.get(`attempts:${id}`);
        values.set(`attempts:${id}`, {
          value: String(next),
          expiresAt: entry?.expiresAt ?? clock + ttl,
        });
        return next;
      }),
    clearAttempts: async (id) =>
      await guarded(() => {
        values.delete(`attempts:${id}`);
      }),
  };
  return {
    store,
    now: () => clock,
    /** Time passing: leases and answers expire only through this. */
    advance: (ms: number) => {
      clock += ms;
    },
    /** Whether an answer has been stored for this work. */
    hasFinished: (workId: string) => live(`done:${workId}`) !== null,
    /** Whether any work has stored an answer. */
    hasAnyFinished: () =>
      [...values.keys()].some(
        (key) => key.startsWith("done:") && live(key) !== null,
      ),
    /** Whether progress has been stored for this work. */
    hasProgress: (workId: string) => live(`prog:${workId}`) !== null,
    setAvailable: (value: boolean) => {
      available = value;
    },
  };
};
