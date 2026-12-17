import { panic } from "better-result";
import { createLocalJWKSet, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyOptions } from "jose";
import * as v from "valibot";

import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const jwksSchema = v.object({
  keys: v.array(
    v.looseObject({
      kty: v.string(),
      kid: v.exactOptional(v.string()),
      alg: v.exactOptional(v.string()),
      crv: v.exactOptional(v.string()),
      x: v.exactOptional(v.string()),
      y: v.exactOptional(v.string()),
      n: v.exactOptional(v.string()),
      e: v.exactOptional(v.string()),
    }),
  ),
});

/**
 * Verifies a token the in-process auth server signed against its own key set,
 * read from its JWKS endpoint without a listening server, for a test that
 * reads the claims of a token it was issued. A test of a token's admission
 * goes through the production verifier instead.
 */
export const verifyWithLocalJwks = async (): Promise<
  (
    token: string | undefined,
    options: { verifyOptions: JWTVerifyOptions },
  ) => Promise<JWTPayload>
> => {
  const response = await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("jwks")),
  );
  const keys = createLocalJWKSet(v.parse(jwksSchema, await response.json()));
  return async (token, { verifyOptions }) =>
    (
      await jwtVerify(
        token ?? panic("verified a missing bearer token"),
        keys,
        verifyOptions,
      )
    ).payload;
};
