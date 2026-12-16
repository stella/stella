import { hkdfSync } from "node:crypto";

import { Temporal } from "@stll/time";

import { env } from "@/api/env";
import { createSignedSessionCookieValue } from "@/api/lib/auth/signed-session-cookie";

/**
 * The only reader of `BETTER_AUTH_SECRET` in stella code; Better Auth reads
 * it from the environment itself. Every other signature stella makes uses a
 * key derived here for one purpose, so no two mechanisms share a key. A label
 * names the purpose and its key id (the version suffix); a new id is a new key.
 */
export const SIGNING_KEY_PURPOSE = {
  continuationCorrelation: "stella/mcp/public-read-continuation-correlation/v1",
  emailUnsubscribe: "stella/email-unsubscribe/v1",
  feedbackApproval: "stella/mcp-feedback-approval/v1",
  fileDeliveryGrant: "stella/file-delivery-grant/v1",
  fileContentGrant: "stella/file-content-grant/v1",
  idJagServiceAssertion: "stella/agent-auth/id-jag-service-assertion/v1",
  signupAbuseIdentity: "stella/signup-abuse-identity/v1",
} as const;
export type SigningKeyPurpose = keyof typeof SIGNING_KEY_PURPOSE;

const SIGNING_KEY_BYTES = 32;

/** HKDF-SHA256 of the deployment auth secret under the purpose's label. */
export const deriveSigningKey = (purpose: SigningKeyPurpose): Uint8Array =>
  new Uint8Array(
    hkdfSync(
      "sha256",
      env.BETTER_AUTH_SECRET,
      new Uint8Array(0),
      SIGNING_KEY_PURPOSE[purpose],
      SIGNING_KEY_BYTES,
    ),
  );

/**
 * A session cookie for a session row stella inserted itself. Better Auth
 * verifies the cookie with its own secret, so this signature stays on it.
 */
export const signBetterAuthSessionCookie = (token: string): string =>
  createSignedSessionCookieValue(token, env.BETTER_AUTH_SECRET);

const SCIM_CREDENTIAL_HASH_SCOPE = "stella:scim-credential-hash:v1";

/**
 * The HMAC secret for `@better-auth/scim` managed credentials. Stored
 * credential hashes are keyed by it, so it keeps the derivation they were
 * written under.
 */
export const deriveScimCredentialHashSecret = (secret: string): string =>
  new Bun.CryptoHasher("sha256", secret)
    .update(SCIM_CREDENTIAL_HASH_SCOPE)
    .digest("hex");

export const scimCredentialHashSecret = (): string =>
  deriveScimCredentialHashSecret(env.BETTER_AUTH_SECRET);

/**
 * File grants issued before per-purpose keys were signed with the auth secret
 * itself. One issued by the previous release is redeemable until its own
 * expiry or the window's end, whichever comes first: the window lasts one grant
 * lifetime from this process starting and never passes the retirement date,
 * when this and its caller's legacy branch are removed.
 */
const ROOT_SIGNED_GRANT_RETIREMENT_MS = Temporal.Instant.from(
  "2026-12-14T00:00:00Z",
).epochMilliseconds;

export type RootSignedGrantKey = { secret: string };

export const readRootSignedGrantKey = ({
  now,
  startedAt,
  grantLifetimeMs,
}: {
  now: number;
  startedAt: number;
  grantLifetimeMs: number;
}): RootSignedGrantKey | null => {
  const acceptedUntil = Math.min(
    startedAt + grantLifetimeMs,
    ROOT_SIGNED_GRANT_RETIREMENT_MS,
  );
  return now > acceptedUntil ? null : { secret: env.BETTER_AUTH_SECRET };
};
