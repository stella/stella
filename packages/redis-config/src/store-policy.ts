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
  | {
      status: "unknown";
      reason: "not-connected" | "timeout" | "inspect-failed";
    }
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

const STORE_NOT_CONNECTED_MESSAGE =
  "The coordination store is not connected; the process is reconnecting.";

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
/**
 * How long an inspection waits for its connection to open. A TLS handshake at
 * boot, under a busy event loop, outlasts the INFO budget; a store that is
 * down keeps the client's reconnect ladder pending indefinitely, so the wait
 * is bounded on its own and the connection's open event inspects again.
 */
const CONNECT_BUDGET_MS = 1000;

/**
 * The connection an inspection opens first, within its own budget: a
 * connection still being established (at boot, over TLS) is not a store that
 * failed to answer INFO.
 */
type StorePolicyConnection = {
  open: () => Promise<void>;
  isOpen: () => boolean;
  /**
   * Runs a reopen that no caller awaits: the owner's process work, outside
   * any caller's scope, with its failures reported there.
   */
  reopenInBackground: (reopen: () => Promise<void>) => void;
};

type StorePolicyOptions = {
  storeClass: StoreClass;
  connection?: StorePolicyConnection;
  /** Sends `INFO memory` on an open connection and returns the raw reply. */
  inspect: () => Promise<unknown>;
  observe: (observation: StorePolicyObservation) => void;
  now?: () => number;
};

const TIMED_OUT = Symbol("store policy step timed out");

/** One step of an inspection, settled or timed out within its budget. */
const within = async <T>(step: () => Promise<T>, budgetMs: number) => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const settled = await Result.tryPromise(async () => {
    const expired = new Promise<typeof TIMED_OUT>((resolve) => {
      timeout = setTimeout(() => resolve(TIMED_OUT), budgetMs);
    });
    return await Promise.race([step(), expired]);
  });
  clearTimeout(timeout);
  return settled;
};

/** One inspection per connection and refresh interval, shared by concurrent commands. */
export const createStorePolicy = ({
  storeClass,
  connection,
  inspect,
  observe,
  now = () => Temporal.Now.instant().epochMilliseconds,
}: StorePolicyOptions) => {
  let status: StorePolicyStatus = "unknown";
  let inspectedAt = Number.NEGATIVE_INFINITY;
  let checking: Promise<void> | undefined;
  let generation = 0;
  // Once a connection has been opened or tried, a closed one is a store that
  // dropped or never came up: a command then answers unavailable at once
  // and only the process waits for the reopen.
  let opened = false;

  const refresh = async () => {
    const inspectedGeneration = generation;
    const attempt = (async () => {
      if (connection !== undefined) {
        opened = true;
      }
      const connected =
        connection === undefined
          ? Result.ok(undefined)
          : await within(connection.open, CONNECT_BUDGET_MS);
      // Opening the connection fires its open event, which supersedes this
      // attempt; the next one inspects the open connection.
      if (generation !== inspectedGeneration) {
        return;
      }
      const replied =
        Result.isError(connected) || connected.value === TIMED_OUT
          ? undefined
          : await within(inspect, POLICY_TIMEOUT_MS);
      if (generation !== inspectedGeneration) {
        return;
      }
      let observation: StorePolicyObservation;
      if (replied === undefined) {
        observation = { status: "unknown", reason: "not-connected" };
      } else if (Result.isError(replied)) {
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
      if (opened && connection !== undefined && !connection.isOpen()) {
        if (checking === undefined) {
          connection.reopenInBackground(refresh);
        }
        await Promise.reject(
          new StoreUnavailableError({
            message: STORE_NOT_CONNECTED_MESSAGE,
            reason: "unavailable",
          }),
        );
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
