import type { QueryState } from "@tanstack/react-query";

import { actionAdmissionOutcome } from "@/lib/errors/action-admission";

/**
 * Reads the app sends by itself to add something nobody asked for. A refusal
 * of one is not announced: the person did nothing it could answer. Every
 * other refusal is, whoever sends the request.
 */
const BACKGROUND_READ_ROUTES: ReadonlySet<string> = new Set([
  "POST /v1/case/decisions/search/expand",
  "POST /v1/chat/threads/:threadId/recap",
  "POST /v1/chat/threads/:threadId/suggested-prompts",
  "POST /v1/workspaces/:workspaceId/bounding-boxes",
]);

type RequestScope = {
  readonly method: string;
  readonly routeTemplate: string;
};

export const isBackgroundRead = ({ method, routeTemplate }: RequestScope) =>
  BACKGROUND_READ_ROUTES.has(`${method} ${routeTemplate}`);

type RefusedReadData = {
  /** How long the server said to wait, when a later try may be let in. */
  askAgainInMs?: number;
};

/** What a refused background read keeps with its empty answer. */
export const refusedReadData = (error: unknown): RefusedReadData => {
  const refusal = actionAdmissionOutcome(error);
  return refusal?.retryable && refusal.retryAfterMs !== undefined
    ? { askAgainInMs: refusal.retryAfterMs }
    : {};
};

/**
 * The `refetchInterval` of a background read: once more, when the server said
 * it may. The read has settled by then, so nothing shows as loading during
 * the wait, and the timer runs only while the answer is on screen.
 */
export const askAgainOnce = ({
  state,
}: {
  state: Pick<QueryState<RefusedReadData>, "data" | "dataUpdateCount">;
}) =>
  state.dataUpdateCount === 1 ? (state.data?.askAgainInMs ?? false) : false;
