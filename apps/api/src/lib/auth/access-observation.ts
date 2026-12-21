import { panic, Result } from "better-result";
import * as v from "valibot";

import type { ValkeySend } from "@stll/redis-config/commands";
import { coordinationKey } from "@stll/redis-config/keys";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { SafeId } from "@/api/lib/branded-types";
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
// not extend it. A full window retains no more identifiers and emits once.
const RECORD = `
local size = redis.call("HLEN", KEYS[1])
if size >= tonumber(ARGV[1]) then return 0 end
local added = redis.call("HSET", KEYS[1], ARGV[2], "1")
if size == 0 then redis.call("PEXPIRE", KEYS[1], ARGV[3]) end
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
            v.union([v.literal(0), v.literal(1)]),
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
      return { status: "review", reference: [slot, id].join(".") } as const;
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
export const observeMatterMiss = async (miss: Miss) => {
  const outcome = await getObservations().record(
    miss,
    Temporal.Now.instant().epochMilliseconds,
  );
  switch (outcome.status) {
    case "backoff":
    case "quiet":
      return;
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
