import { panic, Result } from "better-result";
import * as v from "valibot";

import type { ValkeySend } from "@stll/redis-config/commands";
import {
  coordinationKey,
  coordinationSetArguments,
} from "@stll/redis-config/keys";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readAccessReview } from "@/api/lib/db/account-access-review";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { withCommandTimeout } from "@/api/lib/rate-limit/redis-command-timeout";
import {
  createLazyRedisClient,
  createRedisClient,
} from "@/api/lib/redis-client";
import { parseAuthProviderId } from "@/api/lib/safe-id-boundaries";

const OBSERVATION_FAILURE = failureSink({
  event: "auth.matter_observation_unavailable",
  expected: [],
});
const WINDOW_MS = 5 * 60_000;
const REVIEW_MS = 24 * 60 * 60_000;
const DISTINCT_MATTERS = 5;
const EARLY_REVIEW_MATTERS = 3;
const COMMAND_MS = 200;
const RETRY_DELAY_MS = 30_000;
const SCOPE = "access-observation";
const slotSchema = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));
const storedReview = v.pipe(
  v.string(),
  v.parseJson(),
  v.strictObject({
    userId: v.string(),
    organizationId: v.string(),
    observedAt: v.pipe(v.number(), v.safeInteger()),
    surface: v.picklist(["http", "mcp"]),
  }),
);

// One fixed window per account and organization across replicas. Retries do
// not extend it. Only the third distinct miss earns a history lookup.
// Keep the fifth-miss measurement independent for comparison during rollout.
const RECORD = `
local size = redis.call("HLEN", KEYS[1])
if size >= tonumber(ARGV[1]) then return 0 end
local added = redis.call("HSET", KEYS[1], ARGV[2], "1")
if size == 0 then redis.call("PEXPIRE", KEYS[1], ARGV[3]) end
if added == 0 then return 0 end
if size + added == tonumber(ARGV[6]) then return 2 end
if size + added < tonumber(ARGV[1]) then return 0 end
redis.call("SET", KEYS[2], ARGV[4], "PX", ARGV[5])
return 1
`;

type Miss = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  surface: "http" | "mcp";
};

const membershipSlot = (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization">,
) => sha256Hex(JSON.stringify([userId, organizationId]));
const reviewKey = (slot: string, id: string) =>
  coordinationKey({ scope: SCOPE, slot, suffix: id });

export const createAccessObservations = () => {
  // Share an outage delay across requests on this replica. A failed
  // observation must not make every refusal wait for the command timeout.
  let retryAt = 0;
  const client = createLazyRedisClient(() =>
    createRedisClient({
      storeClass: "cache",
      overrides: { connectionTimeout: COMMAND_MS, enableOfflineQueue: false },
    }),
  );
  const send = async (...call: Parameters<ValkeySend>) =>
    await withCommandTimeout({
      command: client
        .ready()
        .then(async (connection) => await connection.send(...call)),
      commandTimeoutMs: COMMAND_MS,
      label: SCOPE,
    });
  return {
    close: client.close,
    record: async (
      { userId, organizationId, workspaceId, surface }: Miss,
      observedAt: number,
    ) => {
      if (observedAt < retryAt) {
        return { status: "backoff" } as const;
      }
      const slot = membershipSlot(userId, organizationId);
      const id = Bun.randomUUIDv7();
      const result = await Result.tryPromise({
        try: async () =>
          v.parse(
            v.picklist([0, 1, 2]),
            await send("EVAL", [
              RECORD,
              "2",
              coordinationKey({ scope: SCOPE, slot, suffix: "window" }),
              reviewKey(slot, id),
              String(DISTINCT_MATTERS),
              sha256Hex(workspaceId.toLowerCase()),
              String(WINDOW_MS),
              JSON.stringify({ userId, organizationId, observedAt, surface }),
              String(REVIEW_MS),
              String(EARLY_REVIEW_MATTERS),
            ]),
          ),
        catch: (error: unknown) => error,
      });
      if (result.isErr()) {
        // Another in-flight command may already have reported this outage.
        if (observedAt < retryAt) {
          return { status: "backoff" } as const;
        }
        retryAt = observedAt + RETRY_DELAY_MS;
        client.close();
        return { status: "unavailable", error: result.error } as const;
      }
      if (result.value === 0) {
        return { status: "quiet" } as const;
      }
      const reference = [slot, id].join(".");
      if (result.value === 2) {
        return {
          status: "assess",
          save: async () => {
            const reply = await send(
              "SET",
              coordinationSetArguments({
                key: reviewKey(slot, id),
                value: JSON.stringify({
                  userId,
                  organizationId,
                  observedAt,
                  surface,
                }),
                ttl: { unit: "milliseconds", value: REVIEW_MS },
              }),
            );
            v.parse(v.literal("OK"), reply);
            return reference;
          },
        } as const;
      }
      return { status: "review", reference } as const;
    },
    read: async (reference: string) => {
      const [slot, id] = v.parse(
        v.strictTuple([slotSchema, v.pipe(v.string(), v.uuid())]),
        reference.split("."),
      );
      const value = await send("GET", [reviewKey(slot, id)]);
      if (value === null) {
        return null;
      }
      const row = v.parse(storedReview, value);
      const userId = parseAuthProviderId<"user">(row.userId);
      const organizationId = parseAuthProviderId<"organization">(
        row.organizationId,
      );
      if (
        !userId ||
        !organizationId ||
        membershipSlot(userId, organizationId) !== slot
      ) {
        return panic("Invalid observation owner");
      }
      return {
        userId,
        organizationId,
        observedAt: row.observedAt,
        surface: row.surface,
        priorTo: new Date(row.observedAt - WINDOW_MS),
      };
    },
  };
};

let observations: ReturnType<typeof createAccessObservations> | undefined;
const getObservations = () => {
  observations ??= createAccessObservations();
  return observations;
};

/** A missing matter and a hidden matter intentionally produce the same observation. */
export const observeMatterMiss = async (
  miss: Miss,
  scopedDb: ScopedDb<Parameters<typeof readAccessReview>[0]>,
) => {
  const observedAt = Temporal.Now.instant().epochMilliseconds;
  const outcome = await getObservations().record(miss, observedAt);
  switch (outcome.status) {
    case "backoff":
    case "quiet":
      return;
    case "assess": {
      const assessment = await Result.tryPromise({
        try: async () => {
          const review = await scopedDb(
            async (tx) =>
              await readAccessReview(tx, {
                userId: miss.userId,
                organizationId: miss.organizationId,
                observedAt,
                priorTo: new Date(observedAt - WINDOW_MS),
              }),
          );
          if (review.status !== "active" || review.reviewTier !== "probation") {
            return { type: "standard" } as const;
          }
          return { type: "priority", reference: await outcome.save() } as const;
        },
        catch: (error: unknown) => error,
      });
      if (assessment.isErr()) {
        observeFailure(assessment.error, { sink: OBSERVATION_FAILURE });
        return;
      }
      if (assessment.value.type === "priority") {
        logger.info("auth.matter_access_priority_review", {
          reference: assessment.value.reference,
          surface: miss.surface,
          distinctMatters: EARLY_REVIEW_MATTERS,
          windowMs: WINDOW_MS,
        });
      }
      return;
    }
    case "review":
      logger.info("auth.matter_access_review", {
        reference: outcome.reference,
        surface: miss.surface,
        distinctMatters: DISTINCT_MATTERS,
        windowMs: WINDOW_MS,
      });
      return;
    case "unavailable":
      observeFailure(outcome.error, { sink: OBSERVATION_FAILURE });
      return;
    default:
      outcome satisfies never;
      panic("Unknown observation outcome");
  }
};
