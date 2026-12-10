import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import type {
  FetchImplementation,
  JWTPayload,
  JWTVerifyGetKey,
  JWTVerifyResult,
} from "jose";
import * as v from "valibot";

import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { Temporal } from "@stll/time";

import {
  AGENT_AUTH_ID_JAG_ALLOWED_ALGS,
  AGENT_AUTH_ID_JAG_JWT_TYP,
  AGENT_AUTH_ID_JAG_MAX_AUTH_AGE_SECONDS,
  AGENT_AUTH_JWKS_CACHE_MAX_MS,
  AGENT_AUTH_JWKS_CACHE_MIN_MS,
  AGENT_AUTH_JWKS_FETCH_TIMEOUT_MS,
} from "@/api/agent-auth/constants";
import { AGENT_AUTH_ID_JAG_CLOCK_SKEW_SECONDS } from "@/api/agent-auth/id-jag-policy";
import type { IdJagRefusalReason } from "@/api/agent-auth/id-jag-policy";
import {
  agentAssertionReplay,
  agentTrustedIssuer,
} from "@/api/db/agent-auth-schema";
import { rootDb } from "@/api/db/root";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import { emailAddressSchema } from "@/api/lib/email/normalized-email";

/**
 * Identity Assertion JWT Authorization Grants (ID-JAG): the checks every
 * inbound assertion passes, in one owner, and the profiles that add their
 * own. The agent-registration profile trusts the operator's issuer list and
 * asks for a verified email and a fresh `auth_time`; the auto-connect profile
 * (`lib/auth/auto-connect-grant.ts`) trusts an organization's issuer and
 * matches its claims to the token request.
 */

/**
 * The error vocabulary the agent ID-JAG path maps onto HTTP.
 * `issuer_not_enabled` is the dark-launch / untrusted-issuer rejection;
 * `login_required` is a stale `auth_time`; `invalid_assertion` covers every
 * other validation failure so a caller cannot distinguish a bad signature
 * from a bad claim (no oracle for forging assertions).
 */
export type IdJagErrorCode =
  "issuer_not_enabled" | "login_required" | "invalid_assertion";

export class IdJagValidationError {
  readonly code: IdJagErrorCode;
  readonly message: string;
  /** Set for a refused assertion; absent for a failure after validation. */
  readonly reason: IdJagRefusalReason | undefined;
  constructor(
    code: IdJagErrorCode,
    message: string,
    reason?: IdJagRefusalReason,
  ) {
    this.code = code;
    this.message = message;
    this.reason = reason;
  }
}

const refuse = (
  reason: IdJagRefusalReason,
  message: string,
  code: IdJagErrorCode = "invalid_assertion",
) => Result.err(new IdJagValidationError(code, message, reason));

/**
 * The trusted, verified facts an ID-JAG yields once every check passes.
 * `email` is always the account key AND carries `email_verified === true`
 * before this is produced (a verified phone alone does not vouch for the
 * email we match/provision on).
 */
export type ValidatedIdJag = {
  iss: string;
  sub: string;
  email: string;
  jti: string;
  /** Assertion `exp` as a Date; used to bound the replay-store row. */
  expiresAt: Date;
};

/** Where an issuer's signing keys are read from. */
type IdJagKeySource =
  /** `<iss>/.well-known/jwks.json`. */
  | { kind: "issuer_jwks" }
  /**
   * `<iss>/.well-known/openid-configuration`, whose `issuer` must equal
   * `iss`, then its `jwks_uri`, which must be on one of `jwksOrigins`.
   */
  | { kind: "openid_configuration"; jwksOrigins: readonly string[] };

/** What one kind of assertion trusts and requires beyond the shared checks. */
export type IdJagProfile<TTrusted extends { issuer: string }> = {
  /**
   * The trust decision for an exact `iss`, made before any key is fetched,
   * with the assertion's claims as yet unverified (to pick the trust row
   * only: whatever it is picked by is checked again once they verify).
   * `undefined` refuses the assertion.
   */
  findTrustedIssuer: (
    issuer: string,
    unverifiedClaims: Readonly<Record<string, unknown>>,
  ) => Promise<TTrusted | undefined>;
  keySource: IdJagKeySource;
  /** The longest `exp - iat` accepted, in seconds; `null` bounds only `exp`. */
  maxLifetimeSeconds: number | null;
  algorithms: readonly string[];
  /** Claims beyond `sub`, `jti`, `exp` and `iat` that must be present. */
  requiredClaims: readonly string[];
  /** The issuer of our authorization server, the only accepted `aud`. */
  audience: string;
  /** `aud` as a string or a one-element array only, never a longer list. */
  singleAudience: boolean;
};

/** An assertion that passed the shared checks, before its `jti` is spent. */
export type VerifiedIdJag<TTrusted> = {
  trusted: TTrusted;
  payload: JWTPayload;
  sub: string;
  jti: string;
  expiresAt: Date;
};

/**
 * JWKS resolvers, keyed by issuer and key source. `createRemoteJWKSet`
 * caches the key set and refetches it on an unknown `kid` (at most once per
 * cooldown); one resolver per issuer keeps that cache warm across requests
 * within the process.
 */
const jwksByIssuer = new Map<string, JWTVerifyGetKey>();

/**
 * Issuers' discovered key sets. The discovery document is read again once
 * the cache window passes, so a moved `jwks_uri` is followed.
 */
const discoveredJwksByIssuer = new Map<
  string,
  { resolver: JWTVerifyGetKey; jwksUri: string; refreshAt: number }
>();

/**
 * How long a failed fetch of an issuer's discovery document or key set is
 * not retried. Anyone can present an assertion naming a trusted issuer, so
 * without it every such request while the issuer is down would be an
 * outbound fetch of its own.
 */
const ISSUER_FETCH_FAILURE_BACKOFF_MS = 15_000;

/** Discovery documents being read now, so concurrent requests share one. */
const discoveryInFlight = new Map<
  string,
  Promise<Result<JWTVerifyGetKey, IdJagValidationError>>
>();

/** Until when an issuer's discovery document is not fetched again. */
const discoveryFailedUntil = new Map<string, number>();

/** Until when a key set URL is not fetched again. */
const jwksFetchFailedUntil = new Map<string, number>();

const nowMs = () => Temporal.Now.instant().epochMilliseconds;

/** The largest discovery document or key set read, in bytes. */
const ISSUER_DOCUMENT_MAX_BYTES = 64 * 1024;

/**
 * What jose reads as a failed key set fetch: its own generic error, which
 * the refusal mapping reads as unavailable keys. It is never an HTTP answer.
 */
const unavailableKeySet = async (): Promise<Response> =>
  await Promise.reject(
    new errors.JOSEError("The issuer's key set is unavailable."),
  );

const keysUnavailable = () =>
  refuse("keys_unavailable", "Issuer keys are unavailable.");

/**
 * One bounded read of a trusted issuer's document, its key set or its
 * discovery document: no redirects, a deadline for the headers, an idle
 * deadline for the body and a size cap. Refused as unavailable when it cannot
 * be fetched, is not a 200, stalls or exceeds the cap. Callers pass only
 * HTTPS URLs of an issuer an organization trusts.
 */
const fetchIssuerDocument = async (
  url: string | URL,
  init: {
    readonly headers: NonNullable<RequestInit["headers"]>;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Result<Uint8Array, IdJagValidationError>> => {
  const response = await Result.tryPromise(
    async () =>
      // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- key set or discovery document of an issuer an organization trusts (exact-match trust decision above), required to be HTTPS
      await fetchWithTimeout(url, {
        method: "GET",
        headers: init.headers,
        signal: init.signal,
        redirect: "error",
        timeout: { type: "headers", ms: AGENT_AUTH_JWKS_FETCH_TIMEOUT_MS },
      }),
  );
  if (Result.isError(response)) {
    return keysUnavailable();
  }
  if (response.value.status !== 200) {
    // Release the connection now rather than when the body is collected; a
    // cancel that fails changes nothing about the refusal.
    (
      await Result.tryPromise(async () => await response.value.body?.cancel())
    ).unwrapOr(undefined);
    return keysUnavailable();
  }
  const bytes = await Result.tryPromise(
    async () =>
      await readBodyWithIdleDeadline(response.value, {
        idleMs: AGENT_AUTH_JWKS_FETCH_TIMEOUT_MS,
        maxBytes: ISSUER_DOCUMENT_MAX_BYTES,
        signal: init.signal,
      }),
  );
  return Result.isError(bytes) ? keysUnavailable() : Result.ok(bytes.value);
};

/** UTF-8 JSON (RFC 8259), refused rather than repaired; undefined if not. */
const parseJsonDocument = (bytes: Uint8Array): Result<unknown, unknown> =>
  Result.try((): unknown =>
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );

const keySetDocumentSchema = v.object({ keys: v.array(v.unknown()) });

/** Whether `bytes` is JSON shaped as a key set: an object with `keys`. */
const isKeySetDocument = (bytes: Uint8Array): boolean => {
  const parsed = parseJsonDocument(bytes);
  return Result.isOk(parsed) && v.is(keySetDocumentSchema, parsed.value);
};

/**
 * Fetch the JWKS over HTTPS only, its body bounded like the discovery
 * document's, and not again for a while after it fails. jose passes its own
 * `timeoutDuration` abort signal in `options` and shares one fetch among
 * concurrent requests. The issuer and a discovered `jwks_uri` are both
 * required to be HTTPS before we reach here.
 */
const httpsOnlyFetch: FetchImplementation = async (url, options) => {
  if (!isHttpsUrl(url)) {
    panic("JWKS must be served over HTTPS.");
  }
  if ((jwksFetchFailedUntil.get(url) ?? 0) > nowMs()) {
    return unavailableKeySet();
  }
  const bytes = await fetchIssuerDocument(url, options);
  // A body that is not a key set fails like an unreachable one: jose would
  // refuse it without caching anything, and the next request would fetch it
  // again.
  if (Result.isError(bytes) || !isKeySetDocument(bytes.value)) {
    jwksFetchFailedUntil.set(url, nowMs() + ISSUER_FETCH_FAILURE_BACKOFF_MS);
    return unavailableKeySet();
  }
  jwksFetchFailedUntil.delete(url);
  return new Response(bytes.value, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const remoteJwks = (jwksUrl: URL): JWTVerifyGetKey =>
  createRemoteJWKSet(jwksUrl, {
    cacheMaxAge: AGENT_AUTH_JWKS_CACHE_MAX_MS,
    cooldownDuration: AGENT_AUTH_JWKS_CACHE_MIN_MS,
    timeoutDuration: AGENT_AUTH_JWKS_FETCH_TIMEOUT_MS,
    [customFetch]: httpsOnlyFetch,
  });

const wellKnownUrl = (issuer: string, document: string): URL =>
  new URL(`.well-known/${document}`, `${issuer.replace(/\/$/u, "")}/`);

const getIssuerJwks = (issuer: string): JWTVerifyGetKey => {
  const existing = jwksByIssuer.get(issuer);
  if (existing) {
    return existing;
  }
  const resolver = remoteJwks(wellKnownUrl(issuer, "jwks.json"));
  jwksByIssuer.set(issuer, resolver);
  return resolver;
};

/**
 * A Claude issuer's discovery document is not a full OpenID Connect
 * configuration: only `issuer` and `jwks_uri` are read from it.
 */
const discoveryDocumentSchema = v.looseObject({
  issuer: v.pipe(v.string(), v.maxLength(2048)),
  jwks_uri: v.pipe(v.string(), v.maxLength(2048)),
});

/**
 * The issuer's discovery document as parsed JSON; refused as unavailable
 * when it cannot be fetched, is not a success, exceeds the size bound or is
 * not JSON, or is not read in full within the fetch deadline: every request
 * for the issuer waits on this one read, so a slow body cannot hold them.
 */
const fetchDiscoveryDocument = async (
  url: URL,
): Promise<Result<unknown, IdJagValidationError>> => {
  const bytes = await fetchIssuerDocument(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(AGENT_AUTH_JWKS_FETCH_TIMEOUT_MS),
  });
  if (Result.isError(bytes)) {
    return bytes;
  }
  const parsed = parseJsonDocument(bytes.value);
  return Result.isOk(parsed) ? Result.ok(parsed.value) : keysUnavailable();
};

/** Whether `value` is an https URL on one of `origins`. */
const isUrlOnOrigin = (value: string, origins: readonly string[]): boolean => {
  const parsed = Result.try(() => new URL(value));
  return (
    Result.isOk(parsed) &&
    parsed.value.protocol === "https:" &&
    origins.includes(parsed.value.origin)
  );
};

/**
 * Read the issuer's discovery document again. A failure is remembered for
 * `ISSUER_FETCH_FAILURE_BACKOFF_MS`. While the document cannot be read, a
 * cached key set keeps serving; once a read document names another issuer or
 * a key set off the allowed origins, the cached key set is dropped and the
 * issuer is refused until a valid document is read.
 */
const refreshIssuerJwks = async (
  issuer: string,
  jwksOrigins: readonly string[],
): Promise<Result<JWTVerifyGetKey, IdJagValidationError>> => {
  const cached = discoveredJwksByIssuer.get(issuer);
  const failed = (error: Result<never, IdJagValidationError>) => {
    discoveryFailedUntil.set(issuer, nowMs() + ISSUER_FETCH_FAILURE_BACKOFF_MS);
    // A cached key set outlives a failed refresh: the issuer stays usable
    // through a short outage of its discovery document.
    return cached ? Result.ok(cached.resolver) : error;
  };
  const document = await fetchDiscoveryDocument(
    wellKnownUrl(issuer, "openid-configuration"),
  );
  if (Result.isError(document)) {
    return failed(keysUnavailable());
  }
  const parsed = v.safeParse(discoveryDocumentSchema, document.value);
  if (
    !parsed.success ||
    parsed.output.issuer !== issuer ||
    !isUrlOnOrigin(parsed.output.jwks_uri, jwksOrigins)
  ) {
    discoveredJwksByIssuer.delete(issuer);
    discoveryFailedUntil.set(issuer, nowMs() + ISSUER_FETCH_FAILURE_BACKOFF_MS);
    return refuse(
      "issuer_discovery_failed",
      "Issuer discovery document does not name this issuer or its key set is elsewhere.",
    );
  }
  discoveryFailedUntil.delete(issuer);
  const jwksUri = parsed.output.jwks_uri;
  // An unchanged `jwks_uri` keeps its resolver and so its cached keys.
  const resolver =
    cached?.jwksUri === jwksUri
      ? cached.resolver
      : remoteJwks(new URL(jwksUri));
  discoveredJwksByIssuer.set(issuer, {
    resolver,
    jwksUri,
    refreshAt: nowMs() + AGENT_AUTH_JWKS_CACHE_MIN_MS,
  });
  return Result.ok(resolver);
};

/**
 * The issuer's key set through its discovery document: cached for the
 * cache window, read by one request at a time however many arrive, and not
 * read again for a while after it fails.
 */
const discoverIssuerJwks = async (
  issuer: string,
  jwksOrigins: readonly string[],
): Promise<Result<JWTVerifyGetKey, IdJagValidationError>> => {
  const cached = discoveredJwksByIssuer.get(issuer);
  if (cached && cached.refreshAt > nowMs()) {
    return Result.ok(cached.resolver);
  }
  if ((discoveryFailedUntil.get(issuer) ?? 0) > nowMs()) {
    return cached ? Result.ok(cached.resolver) : keysUnavailable();
  }
  const pending = discoveryInFlight.get(issuer);
  if (pending !== undefined) {
    return await pending;
  }
  const refresh = refreshIssuerJwks(issuer, jwksOrigins).finally(() => {
    discoveryInFlight.delete(issuer);
  });
  discoveryInFlight.set(issuer, refresh);
  return await refresh;
};

const keysFor = async (
  issuer: string,
  source: IdJagKeySource,
): Promise<Result<JWTVerifyGetKey, IdJagValidationError>> => {
  switch (source.kind) {
    case "issuer_jwks":
      return Result.ok(getIssuerJwks(issuer));
    case "openid_configuration":
      return await discoverIssuerJwks(issuer, source.jwksOrigins);
    default:
      source satisfies never;
      return panic("Unhandled ID-JAG key source");
  }
};

const isHttpsUrl = (value: string | URL): boolean => {
  const parsed = Result.try(() => new URL(value));
  return Result.isOk(parsed) && parsed.value.protocol === "https:";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Read the unverified claims. We must know the issuer before we can pick a
 * JWKS, but no value is trusted until the signature verifies against that
 * issuer's keys AND the verified claims say the same.
 */
const readUnverifiedClaims = (
  assertion: string,
): Readonly<Record<string, unknown>> | undefined => {
  const segment = assertion.split(".").at(1);
  if (!segment) {
    return undefined;
  }
  const decoded = Result.try((): unknown =>
    JSON.parse(Buffer.from(segment, "base64url").toString()),
  );
  return Result.isOk(decoded) && isRecord(decoded.value)
    ? decoded.value
    : undefined;
};

/** The precise reason a jose verification failure stands for. */
const joseRefusalReason = (error: unknown): IdJagRefusalReason => {
  if (error instanceof errors.JWTExpired) {
    return "expired";
  }
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.reason === "missing") {
      return "claim_missing";
    }
    switch (error.claim) {
      case "aud":
        return "audience_mismatch";
      case "iss":
        return "issuer_mismatch";
      case "typ":
        return "type_mismatch";
      case "nbf":
      case "iat":
        return "not_yet_valid";
      default:
        return "claim_invalid";
    }
  }
  if (error instanceof errors.JOSEAlgNotAllowed) {
    return "algorithm_refused";
  }
  if (error instanceof errors.JWSSignatureVerificationFailed) {
    return "signature_invalid";
  }
  if (
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys
  ) {
    return "key_unknown";
  }
  if (
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid ||
    error instanceof errors.JOSENotSupported
  ) {
    return "keys_unavailable";
  }
  // jose's own generic error is a failed key set fetch (no 200, no JSON);
  // anything jose did not raise itself failed while fetching the keys.
  return error instanceof errors.JOSEError &&
    error.code !== errors.JOSEError.code
    ? "malformed"
    : "keys_unavailable";
};

const nowSeconds = () => Math.floor(nowMs() / 1000);

/**
 * The checks every ID-JAG passes, in the order the specification gives:
 * the exact issuer trust decision (before any key is fetched), the issuer's
 * keys, an asymmetric signature (`none` and HMAC refused), `typ`, `aud`,
 * `sub`, `exp` and a non-future `iat` within the clock skew, and a `jti`.
 * The `jti` is not spent here: the caller spends it with `spendIdJagJti`
 * once its own claim checks pass.
 */
export const verifyIdJagAssertion = async <TTrusted extends { issuer: string }>(
  assertion: string,
  profile: IdJagProfile<TTrusted>,
): Promise<Result<VerifiedIdJag<TTrusted>, IdJagValidationError>> => {
  const unverifiedClaims = readUnverifiedClaims(assertion);
  const unverifiedIssuer = unverifiedClaims?.["iss"];
  if (
    unverifiedClaims === undefined ||
    typeof unverifiedIssuer !== "string" ||
    !isHttpsUrl(unverifiedIssuer)
  ) {
    return refuse("issuer_untrusted", "Unknown issuer.", "issuer_not_enabled");
  }

  const trusted = await profile.findTrustedIssuer(
    unverifiedIssuer,
    unverifiedClaims,
  );
  if (!trusted) {
    return refuse(
      "issuer_untrusted",
      "Issuer is not on the trusted allow-list.",
      "issuer_not_enabled",
    );
  }

  const keys = await keysFor(trusted.issuer, profile.keySource);
  if (Result.isError(keys)) {
    return Result.err(keys.error);
  }

  const verifyResult = await Result.tryPromise({
    try: async (): Promise<JWTVerifyResult> =>
      await jwtVerify(assertion, keys.value, {
        issuer: trusted.issuer,
        audience: profile.audience,
        algorithms: [...profile.algorithms],
        typ: AGENT_AUTH_ID_JAG_JWT_TYP,
        clockTolerance: AGENT_AUTH_ID_JAG_CLOCK_SKEW_SECONDS,
        // jose enforces presence + value for iss/aud/typ and presence for
        // these required claims; the checks below add what jose cannot.
        requiredClaims: ["sub", "jti", "exp", "iat", ...profile.requiredClaims],
      }),
    catch: (error) => error,
  });
  if (Result.isError(verifyResult)) {
    return refuse(
      joseRefusalReason(verifyResult.error),
      "Assertion signature or claims did not verify.",
    );
  }

  const { payload } = verifyResult.value;
  const { sub, jti, iat, exp } = payload;

  if (
    profile.singleAudience &&
    Array.isArray(payload.aud) &&
    payload.aud.length !== 1
  ) {
    return refuse("audience_mismatch", "Assertion names several audiences.");
  }
  if (typeof sub !== "string" || sub.length === 0) {
    return refuse("subject_missing", "Missing sub.");
  }
  if (typeof jti !== "string" || jti.length === 0) {
    return refuse("jti_missing", "Missing jti.");
  }
  if (typeof exp !== "number" || typeof iat !== "number") {
    return refuse("claim_missing", "Missing exp or iat.");
  }
  if (
    profile.maxLifetimeSeconds !== null &&
    exp - iat > profile.maxLifetimeSeconds
  ) {
    return refuse("lifetime_exceeded", "Assertion lives too long.");
  }
  // `iat` must not be unreasonably in the future (jwtVerify does not gate
  // a future iat on its own).
  if (iat > nowSeconds() + AGENT_AUTH_ID_JAG_CLOCK_SKEW_SECONDS) {
    return refuse("issued_in_future", "iat is in the future.");
  }

  return Result.ok({
    trusted,
    payload,
    sub,
    jti,
    expiresAt: new Date(exp * 1000),
  });
};

/**
 * The replay key of an assertion: its issuer and `jti` together, since a
 * `jti` is unique only within the issuer that minted it. A JSON pair cannot
 * be spelled by two different (issuer, jti) pairs.
 */
const replayKey = (issuer: string, jti: string): string =>
  JSON.stringify([issuer, jti]);

/**
 * Spend an assertion's (`iss`, `jti`) once, failing closed on a duplicate
 * (the unique PK makes a second insert of the same key a conflict) and when
 * the store cannot be written. Expired records are pruned by the
 * registration retention task, `AGENT_AUTH_ID_JAG_CLOCK_SKEW_SECONDS` after
 * `exp`, the last moment the assertion could still verify.
 */
export const spendIdJagJti = async ({
  issuer,
  jti,
  expiresAt,
}: {
  issuer: string;
  jti: string;
  expiresAt: Date;
}): Promise<Result<void, IdJagValidationError>> => {
  const inserted = await Result.tryPromise(
    async () =>
      await rootDb
        .insert(agentAssertionReplay)
        .values({ jti: replayKey(issuer, jti), expiresAt })
        .onConflictDoNothing()
        .returning({ jti: agentAssertionReplay.jti }),
  );
  if (Result.isError(inserted)) {
    return refuse(
      "replay_store_unavailable",
      "The assertion could not be recorded as spent.",
    );
  }
  if (inserted.value.length === 0) {
    return refuse("replayed", "Assertion was replayed.");
  }
  return Result.ok(undefined);
};

type TrustedIssuerRow = {
  issuer: string;
  enabled: boolean;
  attestationPolicy: unknown;
};

/**
 * Resolve a trusted, enabled issuer row by exact `iss` match. Returns
 * undefined when the issuer is absent or disabled, which the caller maps
 * to `issuer_not_enabled` (default deny). The allow-list ships empty, so
 * this returns undefined for every issuer until an operator trusts one.
 */
const findAgentTrustedIssuer = async (
  issuer: string,
): Promise<TrustedIssuerRow | undefined> => {
  const rows = await rootDb
    .select({
      issuer: agentTrustedIssuer.issuer,
      enabled: agentTrustedIssuer.enabled,
      attestationPolicy: agentTrustedIssuer.attestationPolicy,
    })
    .from(agentTrustedIssuer)
    .where(
      and(
        eq(agentTrustedIssuer.issuer, issuer),
        eq(agentTrustedIssuer.enabled, true),
      ),
    )
    .limit(1);
  return rows.at(0);
};

const attestationPolicySchema = v.strictObject({
  requiredAmr: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1))),
    v.minLength(1),
  ),
});

const requiredAmrSatisfied = (
  attestationPolicy: unknown,
  payload: JWTPayload,
): boolean => {
  if (attestationPolicy === null) {
    return true;
  }
  const parsed = v.safeParse(attestationPolicySchema, attestationPolicy);
  if (!parsed.success) {
    return false;
  }
  const amr = payload["amr"];
  const presented = Array.isArray(amr)
    ? amr.filter((entry): entry is string => typeof entry === "string")
    : [];
  return parsed.output.requiredAmr.every((entry) => presented.includes(entry));
};

// We always resolve/auto-provision by the `email` claim, so that specific
// claim must be verified. A `phone_number_verified` that leaves `email_verified`
// false or absent would otherwise let an issuer bind an unverified email — an
// account-takeover primitive. The account key drives the verification check.
const isVerifiedIdentity = (payload: JWTPayload): boolean =>
  payload["email_verified"] === true;

/**
 * `email` is the account lookup/provisioning key, and no claim proves it is
 * a syntactically valid, canonical address. Validate the format and
 * normalize it (case only: dots and plus tags are kept) so a malformed claim
 * cannot create an unreachable user and a case-variant claim still matches
 * an existing one.
 */
export const canonicalIdJagEmail = (value: unknown): string | null => {
  const result = v.safeParse(emailAddressSchema, value);
  return result.success ? result.output : null;
};

/** The agent-registration profile: the operator's global issuer list. */
const agentProfile = (): IdJagProfile<TrustedIssuerRow> => ({
  findTrustedIssuer: findAgentTrustedIssuer,
  keySource: { kind: "issuer_jwks" },
  maxLifetimeSeconds: null,
  algorithms: AGENT_AUTH_ID_JAG_ALLOWED_ALGS,
  requiredClaims: ["auth_time", "email"],
  audience: getAuthIssuerUrl(),
  singleAudience: false,
});

/**
 * Validate an inbound agent ID-JAG end to end: the shared checks, then a
 * verified identity, a fresh `auth_time`, the optional per-issuer
 * attestation, and a one-time jti replay check. Returns the trusted facts on
 * success.
 */
export const validateIdJag = async (
  assertion: string,
): Promise<Result<ValidatedIdJag, IdJagValidationError>> => {
  const verified = await verifyIdJagAssertion(assertion, agentProfile());
  if (Result.isError(verified)) {
    return Result.err(verified.error);
  }
  const { trusted, payload, sub, jti, expiresAt } = verified.value;
  const now = nowSeconds();

  const email = canonicalIdJagEmail(payload["email"]);
  if (email === null) {
    return refuse("email_invalid", "Missing or malformed email.");
  }
  if (typeof payload["client_id"] !== "string") {
    return refuse("claim_missing", "Missing client_id.");
  }
  if (!isVerifiedIdentity(payload)) {
    return refuse("email_unverified", "Identity is not verified.");
  }

  // auth_time freshness: present and within the max auth age, else the
  // human must re-authenticate at the issuer (login_required).
  const authTime = payload["auth_time"];
  if (typeof authTime !== "number") {
    return refuse("auth_time_missing", "Missing auth_time.", "login_required");
  }
  if (authTime > now + AGENT_AUTH_ID_JAG_CLOCK_SKEW_SECONDS) {
    return refuse("issued_in_future", "auth_time is in the future.");
  }
  if (now - authTime > AGENT_AUTH_ID_JAG_MAX_AUTH_AGE_SECONDS) {
    return refuse(
      "auth_time_stale",
      "Upstream authentication is too old.",
      "login_required",
    );
  }

  if (!requiredAmrSatisfied(trusted.attestationPolicy, payload)) {
    return refuse(
      "attestation_unmet",
      "Issuer attestation policy not satisfied.",
    );
  }

  const spent = await spendIdJagJti({ issuer: trusted.issuer, jti, expiresAt });
  if (Result.isError(spent)) {
    return Result.err(spent.error);
  }

  return Result.ok({ iss: trusted.issuer, sub, email, jti, expiresAt });
};
