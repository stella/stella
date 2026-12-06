import { panic } from "better-result";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";

import type { PublisherGateClient } from "@/api/lib/rate-limit/publisher-request-gate";

const integer = (value: string | undefined): number =>
  parseDecimalToken(value ?? "", { min: 0 }).unwrap();

/** Redis EVAL replies on a manually controlled clock. The Valkey suite runs the actual scripts. */
export const publisherGateRedisFixture = (
  clock: () => number,
  beforeCooldown?: () => void,
) => {
  const tails = new Map<string, number>();
  const cooldowns = new Map<string, number>();
  const dispatches = new Map<string, { admittedAt: number; nextAt: number }>();
  const commands: string[][] = [];
  const bookings: string[][] = [];
  const admissions: number[] = [];
  const redis: PublisherGateClient = {
    send: (command, args) => {
      commands.push(args);
      const [script, keyCount, key] = args;
      if (command !== "EVAL" || script === undefined || key === undefined) {
        return panic("Expected a publisher gate EVAL command");
      }
      const now = clock();
      if (key.endsWith(":cooldown")) {
        const previous = cooldowns.get(key) ?? 0;
        if (args[3] === undefined) {
          return previous > now ? previous : 0;
        }
        beforeCooldown?.();
        const deadline = Math.max(previous, now + integer(args[3]));
        cooldowns.set(key, deadline);
        return deadline;
      }
      const shared = keyCount === "3";
      const cooldown =
        (shared ? cooldowns.get(args[3] ?? "") : undefined) ?? now;
      const dispatchKey = shared ? args[4] : undefined;
      const dispatch =
        dispatchKey === undefined ? undefined : dispatches.get(dispatchKey);
      const liveDispatch =
        dispatch !== undefined && dispatch.nextAt > now ? dispatch : undefined;
      const dispatchAt = liveDispatch?.nextAt ?? now;
      const interval = integer(args[shared ? 5 : 3]);
      const slot = Math.max(now, tails.get(key) ?? now, cooldown, dispatchAt);
      const admit = () => {
        admissions.push(now);
        if (dispatchKey !== undefined) {
          dispatches.set(dispatchKey, {
            admittedAt: now,
            nextAt: now + interval,
          });
        }
      };
      if (script.includes("return 1")) {
        if (slot > now) {
          return 0;
        }
        tails.set(key, now + interval);
        admit();
        return 1;
      }
      const bookedAt =
        shared && args[6] !== undefined ? integer(args[6]) : null;
      if (bookedAt !== null && cooldown <= Math.max(now, bookedAt)) {
        const eligibleAt = Math.max(bookedAt, dispatchAt);
        if (eligibleAt <= now) {
          admit();
          return 0;
        }
        if (liveDispatch === undefined || liveDispatch.admittedAt < bookedAt) {
          return [eligibleAt - now, bookedAt];
        }
      }
      bookings.push(args);
      tails.set(key, slot + interval);
      if (slot === now) {
        admit();
        return 0;
      }
      return shared ? [slot - now, slot] : slot - now;
    },
  };
  return {
    redis,
    commands,
    bookings,
    admissions,
    cooldownUntil: () => Math.max(0, ...cooldowns.values()),
  };
};
