import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";

/**
 * Runs a write whose process ends right after its COMMIT: the rows stay, and
 * nothing the write requested through `afterCommit` starts.
 */
export const withLostCommitEffects = async <T>(
  write: () => Promise<T>,
): Promise<T> => await withDeferredCommitEffects(write, () => false);
