import { panic, Result } from "better-result";

import type {
  ValkeyCommand,
  ValkeyCommandArgs,
  ValkeySend,
  ValkeySendOf,
} from "@stll/redis-config/commands";

import { detached } from "@/api/lib/analytics/capture";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { RedisClientClosedError } from "@/api/lib/errors/tagged-errors";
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
  policy: StorePolicyObservation;
  checking: Promise<void> | undefined;
  generation: number;
};

export type StorePolicyObservation =
  { status: "allowed" } | { status: "unknown" } | { status: "refused" };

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
        const reply = await Result.tryPromise(
          async () =>
            await withCommandTimeout({
              command: state.client.send("INFO", ["memory"]),
              commandTimeoutMs: POLICY_COMMAND_TIMEOUT_MS,
              label: "admission-store-policy",
            }),
        );
        if (current !== state) {
          return;
        }
        if (generation !== state.generation) {
          continue;
        }
        const reported =
          Result.isOk(reply) && typeof reply.value === "string"
            ? /^maxmemory_policy:([^\r\n]+)\r?$/mu
                .exec(reply.value)
                ?.at(1)
                ?.trim()
            : undefined;
        // Proxies and managed services may deny INFO or omit the field. That
        // cannot establish an unsafe policy; warn without blocking deployments.
        if (reported === undefined || reported.length === 0) {
          state.policy = { status: "unknown" };
        } else if (reported === "noeviction") {
          state.policy = { status: "allowed" };
        } else {
          state.policy = { status: "refused" };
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
        policy: { status: "unknown" },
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
      send: async <Command extends ValkeyCommand>(
        command: Command,
        args: ValkeyCommandArgs[Command],
      ) => {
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
          case "unknown":
            return await Result.tryPromise({
              try: async () => await client.send(command, args),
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
