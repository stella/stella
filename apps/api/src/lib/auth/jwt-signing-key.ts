import type { JWKOptions } from "better-auth/plugins";

/**
 * The one key type for every JWT this server signs (OAuth access tokens,
 * agent run tokens). The issuer config and the bearer verifier both read it,
 * so a token signed with any other algorithm is rejected rather than accepted
 * because its JWKS entry happens to declare it. Changing the algorithm is a
 * key rotation: publish the new key before tokens signed with it are issued.
 */
export const AUTH_JWT_KEY_PAIR = {
  alg: "EdDSA",
  crv: "Ed25519",
} as const satisfies JWKOptions;
