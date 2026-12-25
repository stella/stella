/**
 * The network edge in front of the API waits this long for an answer to begin
 * and then ends the request itself. A longer limit in a handler can therefore
 * never deliver its last seconds.
 */
export const EDGE_RESPONSE_LIMIT_MS = 60_000;

/** Kept for what a request does around its longest wait: checks, writes, the reply. */
const REPLY_MARGIN_MS = 5000;

/** The longest wait a request may hold; longer work belongs in a background run. */
export const REQUEST_WORK_LIMIT_MS = EDGE_RESPONSE_LIMIT_MS - REPLY_MARGIN_MS;

/**
 * How long a caller waits for a route that declares `declaredMs`: a longer
 * answer can never pass the edge, so waiting longer is no use.
 */
export const callerTimeoutFor = (declaredMs: number): number =>
  Math.min(declaredMs, EDGE_RESPONSE_LIMIT_MS);

/** How long a caller waits for a request whose longest wait is `workMs`. */
export const requestTimeoutFor = (workMs: number): number =>
  workMs + REPLY_MARGIN_MS;
