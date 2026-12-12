import { Result, TaggedError } from "better-result";

import type { FingerprintFields } from "@stll/errors/fingerprint-fields";
import { Temporal } from "@stll/time";

export type StoreClass = "durable-coordination" | "cache";

/**
 * What one inspection of a store's eviction policy established. `unknown` is
 * only a store that did not answer in time or refused the inspection;
 * a reply this code cannot read is `unreadable`, so a parse or reply-shape
 * fault is never reported as a slow store.
 */
export type StorePolicyObservation =
  | { status: "allowed" }
  | { status: "refused"; policy: string }
  | { status: "unknown"; reason: "timeout" | "inspect-failed" }
  | { status: "unreadable"; reason: "reply-not-text" | "policy-missing" };

export type StorePolicyStatus = StorePolicyObservation["status"];

/** The one reader of an `INFO memory` reply's eviction policy. */
export const readStorePolicyReply = (
  reply: unknown,
): StorePolicyObservation => {
  if (typeof reply !== "string") {
    return { status: "unreadable", reason: "reply-not-text" };
  }
  const reported = /^maxmemory_policy:([^\r\n]*)\r?$/mu
    .exec(reply)
    ?.at(1)
    ?.trim();
  if (reported === undefined || reported === "") {
    return { status: "unreadable", reason: "policy-missing" };
  }
  return reported === "noeviction"
    ? { status: "allowed" }
    : { status: "refused", policy: reported };
};

export const STORE_POLICY_MESSAGE =
  "Coordination storage requires maxmemory-policy noeviction. Set maxmemory-policy noeviction in the Redis/Valkey server configuration.";

export class StoreUnavailableError extends TaggedError(
  "StoreUnavailableError",
)<{
  message: string;
  reason: "unavailable";
}> {
  static readonly stellaExceptionFingerprintFields = [
    "reason",
  ] as const satisfies FingerprintFields<StoreUnavailableError>;
}

const POLICY_REFRESH_MS = 60_000;
const POLICY_TIMEOUT_MS = 250;

type StorePolicyOptions = {
  storeClass: StoreClass;
  /**
   * Opens the connection before the inspection. It is not part of the
   * inspection's time budget: a connection still being established (at boot,
   * over TLS) is not a store that failed to answer.
   */
  connect?: () => Promise<void>;
  /** Sends `INFO memory` on an open connection and returns the raw reply. */
  inspect: () => Promise<unknown>;
  observe: (observation: StorePolicyObservation) => void;
  now?: () => number;
};

const TIMED_OUT = Symbol("store policy inspection timed out");

/** One inspection per connection and refresh interval, shared by concurrent commands. */
export const createStorePolicy = ({
  storeClass,
  connect,
  inspect,
  observe,
  now = () => Temporal.Now.instant().epochMilliseconds,
}: StorePolicyOptions) => {
  let status: StorePolicyStatus = "unknown";
  let inspectedAt = Number.NEGATIVE_INFINITY;
  let checking: Promise<void> | undefined;
  let generation = 0;

  const refresh = async () => {
    const inspectedGeneration = generation;
    const attempt = (async () => {
      const connected =
        connect === undefined
          ? Result.ok(undefined)
          : await Result.tryPromise(connect);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const replied = Result.isError(connected)
        ? connected
        : await Result.tryPromise(async () => {
            const expired = new Promise<typeof TIMED_OUT>((resolve) => {
              timeout = setTimeout(() => resolve(TIMED_OUT), POLICY_TIMEOUT_MS);
            });
            return await Promise.race([inspect(), expired]);
          });
      clearTimeout(timeout);
      if (generation !== inspectedGeneration) {
        return;
      }
      let observation: StorePolicyObservation;
      if (Result.isError(replied)) {
        observation = { status: "unknown", reason: "inspect-failed" };
      } else if (replied.value === TIMED_OUT) {
        observation = { status: "unknown", reason: "timeout" };
      } else {
        observation = readStorePolicyReply(replied.value);
      }
      status = observation.status;
      inspectedAt = now();
      observe(observation);
    })();
    const pending = attempt.finally(() => {
      if (checking === pending) {
        checking = undefined;
      }
    });
    checking = pending;
    await pending;
  };

  return {
    invalidate: () => {
      generation += 1;
      inspectedAt = Number.NEGATIVE_INFINITY;
      checking = undefined;
    },
    assertAllowed: async () => {
      if (storeClass === "cache") {
        return;
      }
      while (now() - inspectedAt >= POLICY_REFRESH_MS) {
        await (checking ?? refresh());
      }
      if (status === "refused") {
        await Promise.reject(
          new StoreUnavailableError({
            message: STORE_POLICY_MESSAGE,
            reason: "unavailable",
          }),
        );
      }
    },
  };
};
