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

export type AskAgain = {
  /**
   * How long the server said to wait, when a later try may be let in. The
   * read sent after that wait does not set it again.
   */
  askAgainInMs?: number | undefined;
};

type RefusedReadArgs<TAnswer extends object> = {
  error: unknown;
  /** What the read held before, if it was answered or refused already. */
  last: (TAnswer & AskAgain) | undefined;
  empty: TAnswer;
};

/** A refused background read keeps the answer it had. */
export const refusedRead = <TAnswer extends object>({
  error,
  last,
  empty,
}: RefusedReadArgs<TAnswer>): TAnswer & AskAgain => {
  const refusal = actionAdmissionOutcome(error);
  const wasWaiting = last?.askAgainInMs !== undefined;
  return {
    ...(last ?? empty),
    askAgainInMs:
      refusal?.retryable && !wasWaiting ? refusal.retryAfterMs : undefined,
  };
};

/**
 * The `refetchInterval` of a background read: once more after a refusal, when
 * the server said it may. The read has settled by then, so nothing shows as
 * loading during the wait, and the timer runs only while the answer is on
 * screen. A read that threw left the data of the refusal before it.
 */
export const askAgainOnce = ({
  state,
}: {
  state: Pick<QueryState<AskAgain>, "data" | "status">;
}) =>
  state.status === "success" ? (state.data?.askAgainInMs ?? false) : false;
