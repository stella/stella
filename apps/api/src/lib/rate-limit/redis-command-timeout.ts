import {
  type ScheduleTimeout,
  scheduleTimeout as startTimeout,
} from "@stll/concurrency/schedule-timeout";

import { TimeoutError } from "@/api/lib/errors/tagged-errors";

type WithCommandTimeoutOptions<T> = {
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- one call's argument: raced once against its timer, never kept
  command: Promise<T>;
  commandTimeoutMs: number;
  /** `label` on the emitted `TimeoutError`, identifying the calling context. */
  label: string;
  scheduleTimeout?: ScheduleTimeout;
  /** Handed the command given up on: the store may still carry it out. */
  onAbandoned?: ((command: Promise<T>) => void) | undefined;
};

/**
 * Bound every Redis command so a slow or unreachable Redis cannot stall the
 * caller. Bun's RedisClient has no built-in command timeout, so we race the
 * command against a timer and reject with a `TimeoutError` if it does not
 * resolve in time. Callers race this against their fallback path.
 *
 * The timer is injectable (`scheduleTimeout` returns a cancel function) so
 * tests can drive the timeout deterministically; the default uses
 * `setTimeout`.
 */
export const withCommandTimeout = async <T>({
  command,
  commandTimeoutMs,
  label,
  scheduleTimeout = startTimeout,
  onAbandoned,
}: WithCommandTimeoutOptions<T>): Promise<T> => {
  let cancelTimeout: () => void = () => undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    cancelTimeout = scheduleTimeout(() => {
      onAbandoned?.(command);
      reject(
        new TimeoutError({
          label,
          message: "Redis command timed out",
          timeoutMs: commandTimeoutMs,
        }),
      );
    }, commandTimeoutMs);
  });
  return await Promise.race([command, timeout]).finally(cancelTimeout);
};
