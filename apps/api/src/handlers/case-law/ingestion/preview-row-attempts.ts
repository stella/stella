import {
  BACKGROUND_REPLAY_LIMITS,
  reparseReadsBeyondRow,
  type ReplaySourceKey,
} from "@/api/lib/case-law/replay-policy";

import type { ReplayFailure } from "./replay-failure";

type PreviewRowAttemptLimitOptions = {
  adapterKey: ReplaySourceKey;
  code: ReplayFailure["code"];
};

/**
 * How often a dry run inspects a failing row before it closes it. A re-parse
 * reads the stored row alone, so a row its adapter failed fails the same way
 * each time: more attempts would only hold the cursor before it. Every other
 * failure, and a source whose re-parse reads more, keeps the retries.
 */
export const previewRowAttemptLimit = ({
  adapterKey,
  code,
}: PreviewRowAttemptLimitOptions): number =>
  code === "adapter-exception" && !reparseReadsBeyondRow(adapterKey)
    ? 1
    : BACKGROUND_REPLAY_LIMITS.maxRowAttempts;
