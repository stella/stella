import { Result } from "better-result";

import { coordinationKey } from "@stll/redis-config/keys";

import type { SafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { LIMITS } from "@/api/lib/limits";
import {
  ACQUIRE_SCRIPT,
  concurrencyBusyRefusal,
  defaultAdmissionTiming,
  executeAdmissionCommand,
  withAcquiredConcurrencyLease,
} from "@/api/lib/rate-limit/concurrency-lease";
import type { AdmissionTiming } from "@/api/lib/rate-limit/concurrency-lease";

/** Renewed while a file is written; a process that died blocks for this long. */
const TURN_LEASE_MS = 30_000;

export type LogExportTurnOptions<T> = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The signal says that the turn was lost and another export may begin. */
  run: (signal: AbortSignal) => Promise<T>;
  timing?: AdmissionTiming;
  redis?: Parameters<typeof executeAdmissionCommand>[0]["redis"];
};

/**
 * Writes one export file while its person writes no other, on any API process,
 * and its organization at most `logExportsPerOrganization`. Exports share the
 * memory budget of whole-file work, so no organization can hold all of it.
 */
export const withLogExportTurn = async <T>({
  organizationId,
  userId,
  run,
  timing = defaultAdmissionTiming,
  redis,
}: LogExportTurnOptions<T>): Promise<Result<T, unknown>> => {
  const keyOf = (suffix: string) =>
    coordinationKey({
      scope: "action-admission",
      slot: organizationId,
      suffix: `log-export:${suffix}`,
    });
  const keys = [keyOf("organization"), keyOf(`user:${userId}`)];
  const execute = async (script: string, args: string[]) =>
    await executeAdmissionCommand({ script, keys, args, redis });
  const leaseId = Bun.randomUUIDv7();
  const initialAttemptAt = timing.now();
  const acquired = await execute(ACQUIRE_SCRIPT, [
    String(TURN_LEASE_MS),
    String(LIMITS.logExportsPerOrganization),
    String(LIMITS.logExportsPerUser),
    leaseId,
  ]);
  if (Result.isError(acquired)) {
    return acquired;
  }
  if (acquired.value !== 1) {
    return Result.err(
      concurrencyBusyRefusal(acquired.value) ??
        new ActionAdmissionError({
          message: "Export admission returned an invalid response",
          reason: "store_unavailable",
        }),
    );
  }
  return await withAcquiredConcurrencyLease({
    // The next file is asked for as soon as this one is answered, so the turn
    // is given back before the answer.
    availability: { type: "required" },
    leaseMs: TURN_LEASE_MS,
    leaseId,
    initialAttemptAt,
    timing,
    execute,
    run,
  });
};
