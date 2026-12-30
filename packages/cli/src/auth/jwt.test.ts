import { describe, expect, test } from "bun:test";

import { commandUnavailableMessage } from "../unavailable-command.js";
import {
  resolveEffectiveGrants,
  scopePreflightFailure,
} from "./command-scopes.js";
import { decodeAccessTokenClaims } from "./jwt.js";

const encodeSegment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const createUnsignedJwt = (payload: unknown): string =>
  `${encodeSegment({ alg: "EdDSA", typ: "JWT" })}.${encodeSegment(payload)}.signature`;

describe("decodeAccessTokenClaims", () => {
  test("organization creation explains the sign-in only when it limited the grant", () => {
    for (const method of [
      undefined,
      "your email",
      "your password",
      "Google",
      "Microsoft",
      "Apple",
      "organization-only",
    ]) {
      const token = createUnsignedJwt({
        sub: "user_123",
        org_id: "org_123",
        scope: "openid stella:read",
        exp: 1_783_551_200,
        stella_sign_in_method: method,
      });
      for (const registry of [undefined, { grantedScopes: ["stella:read"] }]) {
        const cause = scopePreflightFailure({
          effectiveGrants: resolveEffectiveGrants({ token, registry }),
          scope: "organization_create",
        });
        expect(cause?.scope).toBe("stella:organization_create");
        const message = cause && commandUnavailableMessage(cause);
        if (method === undefined) {
          expect(message).toStartWith(
            "Missing scope stella:organization_create.",
          );
        } else if (method === "organization-only") {
          expect(message).toStartWith(
            "This app can work with this organization only.",
          );
        } else {
          expect(message).toStartWith(
            `This app can work with this organization; to create a new organization, sign in with ${method} and connect it again.`,
          );
        }
      }
    }
  });

  test("accepts provider JWTs with extra claims", () => {
    const claims = decodeAccessTokenClaims(
      createUnsignedJwt({
        sub: "user_123",
        org_id: "org_123",
        scope: "openid stella:read",
        exp: 1_783_551_200,
        iat: 1_783_550_000,
        aud: "http://localhost:3001/mcp",
        azp: "client_123",
        iss: "http://localhost:3001/api/auth",
        sid: "session_123",
      }),
    );

    expect(claims?.org_id).toBe("org_123");
  });
});
