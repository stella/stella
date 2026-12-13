import { Result } from "better-result";

import {
  NORMATTIVA_API_ORIGIN,
  NormattivaUnavailableError,
} from "@stll/normattiva";
import type { NormattivaTransport } from "@stll/normattiva";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

const REQUEST_TIMEOUT_MS = 15_000;
// One article of a budget law runs to hundreds of paragraphs of HTML.
const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

const ACCEPT_JSON = { accept: "application/json" } as const;
const SEND_JSON = { ...ACCEPT_JSON, "content-type": "application/json" };

type TransportOptions = {
  fetchBytes?: typeof safeOutboundFetchBytes;
};

/**
 * The Normattiva OpenData transport, for a caller that holds a third-party
 * outbound permit. `@stll/normattiva` sends nothing by itself, so the permit
 * is the only way to reach the API.
 */
export const authorizedNormattivaTransport =
  (
    permit: ThirdPartyOutboundPermit,
    { fetchBytes = safeOutboundFetchBytes }: TransportOptions = {},
  ): NormattivaTransport =>
  async (request) => {
    const { origin, password, username } = request.url;
    if (
      origin !== NORMATTIVA_API_ORIGIN ||
      username !== "" ||
      password !== ""
    ) {
      return Result.err(
        new NormattivaUnavailableError({
          message: "Refused a request outside the Normattiva API",
        }),
      );
    }
    const fetched = await fetchBytes({
      url: request.url,
      permit,
      maxBytes: RESPONSE_MAX_BYTES,
      timeout: { type: "headers", ms: REQUEST_TIMEOUT_MS },
      // The headers policy stops at the first byte; the signal bounds the body.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(request.method === "POST"
        ? { method: "POST", headers: SEND_JSON, body: request.jsonBody }
        : { headers: ACCEPT_JSON }),
    });
    if (fetched.isErr()) {
      return Result.err(
        new NormattivaUnavailableError({
          message: "Normattiva could not be reached",
          cause: fetched.error,
        }),
      );
    }
    const { status, body } = fetched.value;
    // An error page is not JSON; the client reads its status all the same.
    const parsed = Result.try((): unknown =>
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
    );
    return Result.ok({
      status,
      body: parsed.isOk()
        ? { type: "json", value: parsed.value }
        : { type: "not-json" },
    });
  };
