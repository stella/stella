import { panic } from "better-result";
import { setImmediate } from "node:timers/promises";

import {
  type AdmissionTiming,
  QUEUED_ACQUIRE_SCRIPT,
  RELEASE_SCRIPT,
  RENEW_SCRIPT,
} from "@/api/lib/rate-limit/concurrency-lease";

type Timer = { dueAt: number; order: number; run: () => void };

/** A clock only the test moves, for `AdmissionTiming`. */
export const createManualTiming = (drain?: () => void | Promise<void>) => {
  let now = 0;
  let order = 0;
  const timers = new Set<Timer>();
  const timing: AdmissionTiming = {
    now: () => now,
    schedule: (run, delayMs) => {
      const timer = { dueAt: now + delayMs, order: order++, run };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
  };
  /** Let every promise chain started so far run to its next timer. */
  const settle = async () => {
    await setImmediate();
    await drain?.();
    await setImmediate();
  };
  const advance = async (ms: number) => {
    const until = now + ms;
    await settle();
    for (;;) {
      const due = [...timers]
        .filter(({ dueAt }) => dueAt <= until)
        .toSorted((a, b) => a.dueAt - b.dueAt || a.order - b.order)
        .at(0);
      if (due === undefined) {
        break;
      }
      timers.delete(due);
      now = Math.max(now, due.dueAt);
      due.run();
      await settle();
    }
    now = Math.max(now, until);
  };
  return { timing, advance, settle, pending: () => timers.size };
};

/**
 * The slot scripts' store on the test's own clock. The Valkey suite replays
 * the same commands against the real scripts, so the two cannot drift.
 */
export const createFakePublicReadSlots = (now: () => number) => {
  const sets = new Map<string, Map<string, number>>();
  let available = true;
  let held: Promise<undefined> | undefined;
  let attemptsHeld: Promise<undefined> | undefined;
  let attempts = 0;

  const scores = (key: string) => {
    const members = sets.get(key) ?? new Map<string, number>();
    sets.set(key, members);
    return members;
  };
  const expired = (members: Map<string, number>) =>
    [...members].flatMap(([id, expiresAt]) => (expiresAt <= now() ? [id] : []));
  const live = (key: string) => {
    const members = scores(key);
    for (const id of expired(members)) {
      members.delete(id);
    }
    return members;
  };
  const argument = (args: string[], index: number) =>
    args.at(index) ?? panic("Missing script argument");

  const acquire = (keys: string[], args: string[]) => {
    const leases = live(argument(keys, 0));
    const line = scores(argument(keys, 1));
    const places = live(argument(keys, 2));
    const leave = (id: string) => {
      line.delete(id);
      places.delete(id);
    };
    for (const id of [...line.keys()].filter((member) => !places.has(member))) {
      line.delete(id);
    }
    const leaseMs = Number(argument(args, 0));
    const slots = Number(argument(args, 1));
    const id = argument(args, 2);
    const placeMs = Number(argument(args, 3));
    const lineLength = Number(argument(args, 4));
    const retryCapMs = Number(argument(args, 5));
    const order = line.get(id);
    const ahead =
      order === undefined
        ? line.size
        : [...line.values()].filter((other) => other < order).length;
    if (leases.size + ahead < slots) {
      leave(id);
      leases.set(id, now() + leaseMs);
      return 1;
    }
    const oldest = leases.size === 0 ? places : leases;
    const retry = Math.max(
      1,
      Math.min(
        retryCapMs,
        oldest.size === 0 ? 0 : Math.min(...oldest.values()) - now(),
      ),
    );
    if (placeMs > 0 && (order !== undefined || line.size < lineLength)) {
      if (order === undefined) {
        line.set(id, Math.max(0, ...line.values()) + 1);
      }
      places.set(id, now() + placeMs);
      return [2, retry];
    }
    leave(id);
    return [0, retry];
  };

  /** One script call, at once. */
  const evaluate = ([script, keyCount, ...rest]: string[]): unknown => {
    const keys = rest.slice(0, Number(keyCount));
    const args = rest.slice(Number(keyCount));
    if (script === undefined) {
      return panic("An admission script call names its script");
    }
    switch (script) {
      case QUEUED_ACQUIRE_SCRIPT:
        attempts += 1;
        return acquire(keys, args);
      case RELEASE_SCRIPT:
        for (const key of keys) {
          scores(key).delete(argument(args, 0));
        }
        return 1;
      case RENEW_SCRIPT: {
        const id = argument(args, 0);
        if (keys.some((key) => !live(key).has(id))) {
          return 0;
        }
        for (const key of keys) {
          live(key).set(id, now() + Number(argument(args, 1)));
        }
        return 1;
      }
      default:
        return panic("Unexpected admission script");
    }
  };

  const send = async (_command: string, args: string[]): Promise<unknown> => {
    await Promise.resolve();
    if (!available) {
      return await Promise.reject(new TypeError("Coordination unavailable"));
    }
    if (args.at(0) === QUEUED_ACQUIRE_SCRIPT) {
      await attemptsHeld;
    }
    const reply = evaluate(args);
    await held;
    return reply;
  };

  const size = (suffix: string) =>
    [...sets]
      .filter(([key]) => key.endsWith(suffix))
      .reduce((total, [key]) => total + live(key).size, 0);

  return {
    redis: { send },
    evaluate,
    /** What a failed script or a lost key leaves behind: one entry, or all. */
    lose: (key: string, id?: string) => {
      if (id === undefined) {
        sets.delete(key);
      } else {
        scores(key).delete(id);
      }
    },
    setAvailable: (next: boolean) => {
      available = next;
    },
    /** The store works on, but its replies do not arrive until released. */
    holdReplies: () => {
      const release = Promise.withResolvers<undefined>();
      held = release.promise;
      return () => {
        held = undefined;
        release.resolve(undefined);
      };
    },
    /** Attempts reach the store only once released; other commands do at once. */
    holdAttempts: () => {
      const release = Promise.withResolvers<undefined>();
      attemptsHeld = release.promise;
      return () => {
        attemptsHeld = undefined;
        release.resolve(undefined);
      };
    },
    /** Attempts to take a slot the store has seen. */
    attempts: () => attempts,
    leased: () => size(":mcp-public-read"),
    waiting: () => size(":places"),
  };
};

export const maxOvertakes = (started: number[]) =>
  Math.max(
    0,
    ...started.map(
      (id, index) =>
        started.slice(0, index).filter((earlier) => earlier > id).length,
    ),
  );
