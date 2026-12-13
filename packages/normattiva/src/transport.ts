import type { Result } from "better-result";

import type { NormattivaUnavailableError } from "./errors.js";

/** The only origin this package builds requests for. */
export const NORMATTIVA_API_ORIGIN = "https://api.normattiva.it";

export type NormattivaRequest =
  { method: "GET"; url: URL } | { method: "POST"; url: URL; jsonBody: string };

/** A body that is not JSON stays distinct from a JSON `null`. */
export type NormattivaResponseBody =
  { type: "json"; value: unknown } | { type: "not-json" };

export type NormattivaHttpResponse = {
  status: number;
  body: NormattivaResponseBody;
};

/**
 * Sends one request and reads its body, for any status. The caller owns
 * outbound authority, the deadline and the transfer limit.
 */
export type NormattivaTransport = (
  request: NormattivaRequest,
) => Promise<Result<NormattivaHttpResponse, NormattivaUnavailableError>>;
