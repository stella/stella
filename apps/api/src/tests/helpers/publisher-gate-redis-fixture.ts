import { panic } from "better-result";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import {
  admitPublisherPace,
  type PublisherPaceState,
  stepPublisherPace,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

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
  const paces = new Map<string, PublisherPaceState>();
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
      if (key.endsWith(":pace")) {
        const outcome = args[3];
        if (outcome !== "failure" && outcome !== "answer") {
          return panic("Expected a publisher pace outcome");
        }
        const { state, step } = stepPublisherPace(paces.get(key), outcome, {
          floorMs: integer(args[4]),
          maxIntervalMs: integer(args[5]),
        });
        if (state === undefined) {
          paces.delete(key);
        } else {
          paces.set(key, state);
        }
        return [step.previousIntervalMs, step.intervalMs, step.failures];
      }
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
      const keys = integer(keyCount);
      const shared = keys >= 3;
      const paceKey = keys === 4 ? args[5] : undefined;
      const pace = paceKey === undefined ? undefined : paces.get(paceKey);
      const cooldown =
        (shared ? cooldowns.get(args[3] ?? "") : undefined) ?? now;
      const dispatchKey = shared ? args[4] : undefined;
      const dispatch =
        dispatchKey === undefined ? undefined : dispatches.get(dispatchKey);
      const liveDispatch =
        dispatch !== undefined && dispatch.nextAt > now ? dispatch : undefined;
      const interval = Math.max(integer(args[2 + keys]), pace?.intervalMs ?? 0);
      const dispatchAt = Math.max(
        liveDispatch?.nextAt ?? now,
        pace?.admittedAt === undefined ? now : pace.admittedAt + interval,
      );
      const lastAdmittedAt = Math.max(
        liveDispatch?.admittedAt ?? -1,
        pace?.admittedAt ?? -1,
      );
      const slot = Math.max(now, tails.get(key) ?? now, cooldown, dispatchAt);
      const admit = () => {
        admissions.push(now);
        if (dispatchKey !== undefined) {
          dispatches.set(dispatchKey, {
            admittedAt: now,
            nextAt: now + interval,
          });
        }
        const admitted = admitPublisherPace(pace, now);
        if (paceKey !== undefined && admitted !== undefined) {
          paces.set(paceKey, admitted);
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
        shared && args[3 + keys] !== undefined ? integer(args[3 + keys]) : null;
      if (bookedAt !== null && cooldown <= Math.max(now, bookedAt)) {
        const eligibleAt = Math.max(bookedAt, dispatchAt);
        if (eligibleAt <= now) {
          admit();
          return 0;
        }
        if (lastAdmittedAt < bookedAt) {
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
    paceOf: (key: string) => paces.get(key),
  };
};
