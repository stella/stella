import { createDetached } from "@stll/errors";

import { getAnalytics } from "@/lib/analytics/provider";
import { isReportedError } from "@/lib/analytics/reported-error";

/**
 * Run a promise as fire-and-forget work, routing any rejection to the
 * analytics error-capture channel instead of letting it surface as an
 * unhandled rejection. An error its owner has already reported is not sent
 * again. Use this only for genuinely detached work (navigation
 * we do not await, cache warming, prefetch, best-effort mutations). When a
 * caller needs the result or must react to failure, `await` the promise or
 * propagate it instead.
 *
 * `context` is a short, stable label identifying the call site (for example
 * `"chat-thread.prefetch"`). Keep it a fixed string; never interpolate
 * identifiers, so it stays a safe correlation tag in telemetry.
 */
export const detached = createDetached((error, context) => {
  if (isReportedError(error)) {
    return;
  }
  getAnalytics().captureError(error, {
    fingerprintKey: `detached:${context}`,
    scope: { type: "handler", handlerId: `detached:${context}` },
    context: {
      type: "detached",
      operation: context,
    },
  });
});

export type DetachedOperationId = Parameters<typeof detached>[1];
