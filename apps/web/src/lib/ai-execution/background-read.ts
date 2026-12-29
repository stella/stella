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

type KeepAnswerOnRefusalArgs<TAnswer extends object> = {
  error: unknown;
  /** The query as it stands while the refused read is still under way. */
  held:
    Pick<QueryState<TAnswer & AskAgain>, "data" | "isInvalidated"> | undefined;
  empty: NoInfer<TAnswer>;
};

/**
 * A refused background read keeps the answer it had. A refresh, which leaves
 * the query invalidated until it is answered, may be asked again even when it
 * came during the wait of an earlier refusal; the ask after a wait may not.
 */
export const keepAnswerOnRefusal = <TAnswer extends object>({
  error,
  held,
  empty,
}: KeepAnswerOnRefusalArgs<TAnswer>): TAnswer & AskAgain => {
  const refusal = actionAdmissionOutcome(error);
  const isSecondAsk =
    held?.data?.askAgainInMs !== undefined && !held.isInvalidated;
  return {
    ...(held?.data ?? empty),
    askAgainInMs:
      refusal?.retryable && !isSecondAsk ? refusal.retryAfterMs : undefined,
  };
};

/**
 * The `refetchInterval` of a background read: once more after a refusal, when
 * the server said it may. The read has settled by then, so nothing shows as
 * loading during the wait, and the timer runs only while the answer is on
 * screen.
 */
export const askAgainOnce = ({
  state,
}: {
  state: Pick<QueryState<AskAgain>, "data">;
}) => state.data?.askAgainInMs ?? false;
