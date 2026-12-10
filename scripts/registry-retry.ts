export const REGISTRY_ATTEMPT_MS = 30_000;
export const REGISTRY_BACKOFF_MS = [2000, 5000];

/**
 * How one pinned image pull is retried. A pull that times out has usually
 * been making progress, and the layers it finished stay in the local store,
 * so each attempt may run longer than the one before; the waits between
 * attempts let a short registry outage pass. Callers' steps declare a
 * timeout of at least `pullScheduleBudgetMs`, which
 * scripts/check-ci-network-steps.ts checks.
 */
export type PullSchedule = {
  readonly attemptTimeoutsMs: readonly number[];
  readonly backoffMs: readonly number[];
};

/** Service and base images: postgres, valkey, gotenberg and similar. */
export const IMAGE_PULL_SCHEDULE: PullSchedule = {
  attemptTimeoutsMs: [30_000, 60_000, 90_000],
  backoffMs: [5000, 15_000],
};

/** Images of a gigabyte or more, such as the pinned browser runtime. */
export const LARGE_IMAGE_PULL_SCHEDULE: PullSchedule = {
  attemptTimeoutsMs: [90_000, 150_000, 210_000],
  backoffMs: [10_000, 20_000],
};

/** Each attempt first checks the local store, bounded separately. */
export const PULL_CACHE_CHECK_MS = 2000;

/** The longest one pull may take, waits and cache checks included. */
export const pullScheduleBudgetMs = (schedule: PullSchedule): number =>
  schedule.attemptTimeoutsMs.reduce(
    (total, timeout) => total + timeout + PULL_CACHE_CHECK_MS,
    0,
  ) + schedule.backoffMs.reduce((total, delay) => total + delay, 0);

export const retryRegistryOperation = async <Attempt>({
  attempt,
  wait,
  shouldRetry,
  backoffMs = REGISTRY_BACKOFF_MS,
}: {
  attempt: (index: number) => Promise<Attempt> | Attempt;
  wait: (delayMs: number) => Promise<void>;
  shouldRetry: (result: Attempt) => boolean;
  backoffMs?: readonly number[];
}): Promise<Attempt> => {
  let result = await attempt(0);
  for (const [index, delay] of backoffMs.entries()) {
    if (!shouldRetry(result)) {
      break;
    }
    await wait(delay);
    result = await attempt(index + 1);
  }
  return result;
};
