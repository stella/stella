import * as v from "valibot";

import { EDGE_REQUEST_LIMITS } from "@stll/api-contract/edge-request-limits";

/**
 * The query an authorization server sends back to a redirect URI (RFC 6749
 * section 4.1.2), and the state this API mints for it. The whole response is
 * one query string, so it fits the edge's query limit or never reaches the
 * API; each field's bound is its share of that limit.
 */

const OAUTH_STATE_BYTES = 32;

/** Unpadded base64url of the state's random bytes. */
const OAUTH_STATE_CHARS = Math.ceil((OAUTH_STATE_BYTES * 4) / 3);

/** A fresh `state` for an authorization request: random, unguessable. */
export const createOAuthState = (): string => {
  const bytes = new Uint8Array(OAUTH_STATE_BYTES);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
};

/** The `state` a callback returns: exactly what `createOAuthState` mints. */
export const oauthStateSchema = v.pipe(
  v.string(),
  v.regex(new RegExp(`^[A-Za-z0-9_-]{${OAUTH_STATE_CHARS}}$`, "u")),
);

/** A percent-encoded ASCII character takes three bytes on the wire. */
export const PERCENT_ENCODED_BYTES = 3;

/**
 * The encoded bytes a callback query leaves for its code, once `state` and
 * the other fields are in: `code=<code>&state=<state>` plus `others`, each
 * `&key=value` written out in full.
 */
export const authorizationCodeBudget = (others: number): number =>
  EDGE_REQUEST_LIMITS.queryStringBytes -
  "code=".length -
  "&state=".length -
  OAUTH_STATE_CHARS -
  others;

/**
 * An authorization code within `encodedBytes` on the wire. RFC 6749 sets no
 * length and allows any visible ASCII character (appendix A.11); a code
 * written in unreserved characters (base64url, hex, a JWT) takes one byte
 * each, any other ASCII character three.
 */
export const authorizationCodeSchema = (encodedBytes: number) =>
  v.union([
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(encodedBytes),
      v.regex(/^[A-Za-z0-9._~-]+$/u),
    ),
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(Math.floor(encodedBytes / PERCENT_ENCODED_BYTES)),
      v.regex(/^[\x20-\x7E]+$/u),
    ),
  ]);

/**
 * An `error` code (RFC 6749 section 4.1.2.1): a short ASCII token such as
 * `access_denied`; the registered names stay far under 64 characters.
 */
export const authorizationErrorSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
  v.regex(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/u),
);
