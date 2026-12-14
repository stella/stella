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
export const createManualTiming = () => {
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

  const live = (key: string) => {
    const members = sets.get(key) ?? new Map<string, number>();
    sets.set(key, members);
    for (const [id, expiresAt] of members) {
      if (expiresAt <= now()) {
        members.delete(id);
      }
    }
    return members;
  };
  const argument = (args: string[], index: number) =>
    args.at(index) ?? panic("Missing script argument");

  const acquire = (args: string[]) => {
    const leases = live(argument(args, 2));
    const line = live(argument(args, 3));
    const leaseMs = Number(argument(args, 4));
    const slots = Number(argument(args, 5));
    const id = argument(args, 6);
    const placeMs = Number(argument(args, 7));
    const lineLength = Number(argument(args, 8));
    const ahead = [...line.keys()].filter((other) => other < id).length;
    if (leases.size + ahead < slots) {
      line.delete(id);
      leases.set(id, now() + leaseMs);
      return 1;
    }
    const held = leases.size === 0 ? line : leases;
    const retry = Math.max(1, Math.min(...held.values()) - now());
    if (placeMs > 0 && (line.has(id) || line.size < lineLength)) {
      line.set(id, now() + placeMs);
      return [2, retry];
    }
    line.delete(id);
    return [0, retry];
  };

  /** One script call, at once. */
  const evaluate = (args: string[]): unknown => {
    const script = argument(args, 0);
    const keys = [argument(args, 2), argument(args, 3)];
    const id = argument(args, 4);
    switch (script) {
      case QUEUED_ACQUIRE_SCRIPT:
        return acquire(args);
      case RELEASE_SCRIPT:
        for (const key of keys) {
          sets.get(key)?.delete(id);
        }
        return 1;
      case RENEW_SCRIPT: {
        const expiresAt = now() + Number(argument(args, 5));
        if (keys.some((key) => !live(key).has(id))) {
          return 0;
        }
        for (const key of keys) {
          live(key).set(id, expiresAt);
        }
        return 1;
      }
      default:
        return panic("Unexpected admission script");
    }
  };

  const send = async (_command: string, args: string[]): Promise<unknown> => {
    await Promise.resolve();
    return available
      ? evaluate(args)
      : await Promise.reject(new TypeError("Coordination unavailable"));
  };

  const size = (kind: "leased" | "waiting") =>
    [...sets]
      .filter(([key]) => key.endsWith(":waiting") === (kind === "waiting"))
      .reduce((total, [key]) => total + live(key).size, 0);

  return {
    redis: { send },
    evaluate,
    setAvailable: (next: boolean) => {
      available = next;
    },
    leased: () => size("leased"),
    waiting: () => size("waiting"),
  };
};
