import { panic, Result } from "better-result";

import type {
  ValkeySend,
  ValkeySendCall,
  ValkeySendOf,
} from "@stll/redis-config/commands";
import {
  readStorePolicyReply,
  type StorePolicyObservation,
} from "@stll/redis-config/store-policy";

import { detached } from "@/api/lib/analytics/capture";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import {
  RedisClientClosedError,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import { withCommandTimeout } from "@/api/lib/rate-limit/redis-command-timeout";

const POLICY_COMMAND_TIMEOUT_MS = 250;
const POLICY_REFRESH_INTERVAL_MS = 60_000;

export const NON_EVICTING_STORE_MESSAGE =
  "Admission storage requires maxmemory-policy noeviction. Set maxmemory-policy noeviction in the Redis/Valkey server configuration.";

type RedisCommands = {
  send: ValkeySend;
  onReconnect?: (handler: () => void) => () => void;
};

type CheckedConnection = {
  client: RedisCommands;
  /** `pending` until the connection's first inspection settles. */
  policy: StorePolicyObservation | { status: "pending" };
  checking: Promise<void> | undefined;
  generation: number;
};

export type NonEvictingRedisClient = {
  type: "checked";
  send: ValkeySendOf<
    Result<unknown, ActionAdmissionError | RedisClientClosedError>
  >;
};

type NonEvictingRedisOptions = {
  connection: { ready: () => Promise<RedisCommands>; close: () => void };
  observe: (observation: StorePolicyObservation) => void;
  scheduleRefresh?: (refresh: () => void) => () => void;
};

const schedulePolicyRefresh = (refresh: () => void) => {
  const timer = setInterval(refresh, POLICY_REFRESH_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
};

/** A command facade: callers cannot obtain the unchecked admission client. */
export const nonEvictingRedis = ({
  connection,
  observe,
  scheduleRefresh = schedulePolicyRefresh,
}: NonEvictingRedisOptions) => {
  let current: CheckedConnection | undefined;
  let cancelRefresh: (() => void) | undefined;
  let cancelReconnect: (() => void) | undefined;

  const checkCurrent = (
    state: CheckedConnection,
  ): Result<void, RedisClientClosedError> => {
    if (current !== state) {
      return Result.err(
        new RedisClientClosedError({
          message:
            "Admission client closed or replaced during policy inspection",
        }),
      );
    }
    return Result.ok(undefined);
  };

  const check = async (state: CheckedConnection) => {
    state.checking ??= (async () => {
      for (;;) {
        if (current !== state) {
          return;
        }
        const generation = state.generation;
        const reply = await Result.tryPromise({
          try: async () =>
            await withCommandTimeout({
              command: state.client.send("INFO", ["memory"]),
              commandTimeoutMs: POLICY_COMMAND_TIMEOUT_MS,
              label: "admission-store-policy",
            }),
          catch: (cause: unknown) => cause,
        });
        if (current !== state) {
          return;
        }
        if (generation !== state.generation) {
          continue;
        }
        // A store that does not answer, or denies INFO, cannot establish an
        // unsafe policy; the observation says which, without blocking admission.
        if (Result.isError(reply)) {
          state.policy = {
            status: "unknown",
            reason: TimeoutError.is(reply.error) ? "timeout" : "inspect-failed",
          };
        } else {
          state.policy = readStorePolicyReply(reply.value);
        }
        observe(state.policy);
        return;
      }
    })().finally(() => {
      state.checking = undefined;
    });
    await state.checking;
  };

  const ready = async (): Promise<
    Result<NonEvictingRedisClient, RedisClientClosedError>
  > => {
    const client = await connection.ready();
    if (current?.client !== client) {
      cancelReconnect?.();
      current = {
        client,
        policy: { status: "pending" },
        checking: undefined,
        generation: 0,
      };
      const state = current;
      cancelReconnect = client.onReconnect?.(() => {
        // A reconnect supersedes the pending reply; the shared inspection
        // finishes with one check of the current connection before releasing callers.
        state.generation += 1;
        detached(async () => check(state), "admission-store.inspect-policy");
      });
      // A replacement connection must not inherit the previous server's check.
      detached(async () => check(state), "admission-store.inspect-policy");
      cancelRefresh ??= scheduleRefresh(() => {
        const refreshed = current;
        if (refreshed !== undefined) {
          detached(
            async () => check(refreshed),
            "admission-store.inspect-policy",
          );
        }
      });
    }
    const state = current;
    await state.checking;
    const active = checkCurrent(state);
    if (Result.isError(active)) {
      return active;
    }
    return Result.ok({
      type: "checked" as const,
      send: async (...call: ValkeySendCall) => {
        await state.checking;
        const currentConnection = checkCurrent(state);
        if (Result.isError(currentConnection)) {
          return currentConnection;
        }
        switch (state.policy.status) {
          case "refused":
            return Result.err(
              new ActionAdmissionError({
                message: NON_EVICTING_STORE_MESSAGE,
                reason: "configuration_incomplete",
              }),
            );
          case "allowed":
          case "pending":
          case "unknown":
          case "unreadable":
            return await Result.tryPromise({
              try: async () => await client.send(...call),
              catch: (cause) =>
                new ActionAdmissionError({
                  message: "Admission storage is unavailable",
                  reason: "store_unavailable",
                  cause,
                }),
            });
          default:
            state.policy satisfies never;
            return panic("Unhandled admission store policy");
        }
      },
    });
  };

  return {
    ready,
    close: () => {
      cancelRefresh?.();
      cancelReconnect?.();
      cancelRefresh = undefined;
      cancelReconnect = undefined;
      current = undefined;
      connection.close();
    },
  };
};
