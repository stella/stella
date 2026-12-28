import { expect, test } from "bun:test";
import * as v from "valibot";

import { EDGE_REQUEST_LIMITS } from "@stll/api-contract/edge-request-limits";

import {
  authorizationCodeBudget,
  authorizationCodeSchema,
  authorizationErrorSchema,
  createOAuthState,
  oauthStateSchema,
} from "./oauth-authorization-response";

/** `code=…&state=…` percent-encoded (RFC 3986), plus the other fields' bytes. */
const callbackQueryBytes = (code: string, others: number): number =>
  `code=${encodeURIComponent(code)}&state=${createOAuthState()}`.length +
  others;

test("every minted state is the state a callback accepts", () => {
  for (let index = 0; index < 256; index += 1) {
    expect(v.is(oauthStateSchema, createOAuthState())).toBe(true);
  }
  const state = createOAuthState();
  expect(v.is(oauthStateSchema, `${state}A`)).toBe(false);
  expect(v.is(oauthStateSchema, state.slice(1))).toBe(false);
  expect(v.is(oauthStateSchema, `${state.slice(1)}=`)).toBe(false);
});

test("two minted states differ", () => {
  expect(createOAuthState()).not.toBe(createOAuthState());
});

test("the longest code a callback accepts fits the edge beside the other fields", () => {
  const others = "&iss=".length + 120;
  const budget = authorizationCodeBudget(others);
  const schema = authorizationCodeSchema(budget);

  const unreserved = "A.b-c_d~9".repeat(budget).slice(0, budget);
  expect(v.is(schema, unreserved)).toBe(true);
  expect(v.is(schema, `${unreserved}A`)).toBe(false);
  expect(callbackQueryBytes(unreserved, others)).toBe(
    EDGE_REQUEST_LIMITS.queryStringBytes,
  );

  // Any other visible ASCII character percent-encodes to three bytes.
  const encoded = "/".repeat(Math.floor(budget / 3));
  expect(v.is(schema, encoded)).toBe(true);
  expect(v.is(schema, `${encoded}/`)).toBe(false);
  expect(callbackQueryBytes(encoded, others)).toBeLessThanOrEqual(
    EDGE_REQUEST_LIMITS.queryStringBytes,
  );

  expect(v.is(schema, "")).toBe(false);
  expect(v.is(schema, "codeé")).toBe(false);
});

test("an error code is a short visible ASCII token", () => {
  expect(v.is(authorizationErrorSchema, "access_denied")).toBe(true);
  expect(v.is(authorizationErrorSchema, "consent_required")).toBe(true);
  expect(v.is(authorizationErrorSchema, 'a"b')).toBe(false);
  expect(v.is(authorizationErrorSchema, "a".repeat(65))).toBe(false);
});
