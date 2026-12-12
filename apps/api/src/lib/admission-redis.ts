import { panic, Result } from "better-result";

import type { ValkeySend } from "@stll/redis-config/commands";

import type { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import type { RedisClientClosedError } from "@/api/lib/errors/tagged-errors";
import {
  NON_EVICTING_STORE_MESSAGE,
  nonEvictingRedis,
  type NonEvictingRedisClient,
} from "@/api/lib/non-evicting-redis";
import { logger } from "@/api/lib/observability/logger";
import { emitAdmissionStorePolicyMetric } from "@/api/lib/observability/request-metrics";
import {
  createLazyRedisClient,
  createRedisClient,
} from "@/api/lib/redis-client";

const ADMISSION_STORE_CONNECTION_TIMEOUT_MS = 500;

type AdmissionRedisConnection = Parameters<
  typeof nonEvictingRedis
>[0]["connection"];

export const createAdmissionRedis = (
  connection: AdmissionRedisConnection = createLazyRedisClient(() =>
    createRedisClient({
      storeClass: "durable-coordination",
      overrides: {
        connectionTimeout: ADMISSION_STORE_CONNECTION_TIMEOUT_MS,
        enableOfflineQueue: false,
      },
    }),
  ),
) =>
  nonEvictingRedis({
    connection,
    observe: (observation) => {
      emitAdmissionStorePolicyMetric(observation.status === "refused");
      switch (observation.status) {
        case "refused":
          logger.error("admission_store.eviction_policy_refused", {
            "operator.action": NON_EVICTING_STORE_MESSAGE,
            "store.eviction_policy": observation.policy,
          });
          return;
        case "unknown":
          logger.warn("admission_store.eviction_policy_unknown", {
            "operator.action":
              "The store did not answer INFO memory; admission stays enabled and the next inspection reads the policy again.",
            "store.policy_unknown_reason": observation.reason,
          });
          return;
        case "unreadable":
          logger.error("admission_store.eviction_policy_unreadable", {
            "operator.action":
              "INFO memory answered in a form this release cannot read; fix the reply reader.",
            "store.policy_unreadable_reason": observation.reason,
          });
          return;
        case "allowed":
          return;
        default:
          observation satisfies never;
          panic("Unhandled admission store policy observation");
      }
    },
  });

export type AdmissionRedisClient =
  | {
      send: ValkeySend;
      type?: never;
    }
  | NonEvictingRedisClient;
export type AdmissionRedisReady = () => Promise<
  AdmissionRedisClient | Result<NonEvictingRedisClient, RedisClientClosedError>
>;

export const resolveAdmissionRedisClient = async (
  ready: AdmissionRedisReady,
): Promise<Result<AdmissionRedisClient, RedisClientClosedError>> => {
  const connection = await ready();
  return "send" in connection ? Result.ok(connection) : connection;
};

export const sendAdmissionRedisCommand = async (
  client: AdmissionRedisClient,
  args: string[],
): Promise<Result<unknown, ActionAdmissionError | RedisClientClosedError>> =>
  client.type === "checked"
    ? await client.send("EVAL", args)
    : Result.ok(await client.send("EVAL", args));
