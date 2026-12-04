export const REGISTRY_ATTEMPT_MS = 30_000;
export const REGISTRY_BACKOFF_MS = [2000, 5000];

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
