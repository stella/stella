import { Result } from "better-result";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import {
  AGENT_AUTH_CLAIM_PATH,
  AGENT_AUTH_ID_JAG_ASSERTION_TYPE,
  AGENT_AUTH_SERVICE_SCOPES,
  getAgentAuthUrl,
} from "@/api/agent-auth/constants";
import { env } from "@/api/env";
import {
  startAnonymousRegistration,
  startServiceAuthRegistration,
} from "@/api/lib/agent-auth";
import { resolveIdJagIdentity } from "@/api/lib/agent-auth-idjag";
import type { IdJagIdentityOutcome } from "@/api/lib/agent-auth-idjag";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { safePublicHandlerErrorResponseSchema } from "@/api/lib/search/public-error-response";

const agentClaimCeremonySchema = v.object({
  user_code: v.pipe(v.string(), v.maxLength(64)),
  verification_uri: v.pipe(v.string(), v.maxLength(2048)),
  verification_uri_complete: v.pipe(v.string(), v.maxLength(2048)),
  expires_in: v.number(),
  interval: v.number(),
});

const agentIdentityResponseSchema = v.union([
  v.object({
    registration_id: v.pipe(v.string(), v.maxLength(128)),
    registration_type: v.literal("anonymous"),
    claim_token: v.pipe(v.string(), v.maxLength(512)),
    access_token: v.pipe(v.string(), v.maxLength(16_384)),
    token_type: v.literal("Bearer"),
    expires_in: v.number(),
    scope: v.pipe(v.string(), v.maxLength(1024)),
    claim_uri: v.pipe(v.string(), v.maxLength(2048)),
  }),
  v.object({
    registration_id: v.pipe(v.string(), v.maxLength(128)),
    registration_type: v.literal("service_auth"),
    claim_url: v.pipe(v.string(), v.maxLength(2048)),
    claim_token: v.pipe(v.string(), v.maxLength(512)),
    claim_token_expires: v.pipe(v.string(), v.maxLength(64)),
    post_claim_scopes: v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(128))),
      v.maxLength(32),
    ),
    claim: agentClaimCeremonySchema,
  }),
  v.object({
    registration_id: v.pipe(v.string(), v.maxLength(128)),
    registration_type: v.literal("identity_assertion"),
    identity_assertion: v.pipe(v.string(), v.maxLength(16_384)),
    assertion_expires: v.pipe(v.string(), v.maxLength(64)),
    scopes: v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(128))),
      v.maxLength(32),
    ),
  }),
]);

const agentIdentityErrorResponseSchema = v.object({
  ...safePublicHandlerErrorResponseSchema.entries,
  retryAfterMs: v.optional(v.number()),
  error: v.optional(v.pipe(v.string(), v.maxLength(128))),
  claim: v.optional(agentClaimCeremonySchema),
  registration_id: v.optional(v.pipe(v.string(), v.maxLength(128))),
  registration_type: v.optional(v.pipe(v.string(), v.maxLength(64))),
  claim_url: v.optional(v.pipe(v.string(), v.maxLength(2048))),
  claim_token: v.optional(v.pipe(v.string(), v.maxLength(512))),
  claim_token_expires: v.optional(v.pipe(v.string(), v.maxLength(64))),
  post_claim_scopes: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(128))), v.maxLength(32)),
  ),
});

/**
 * Body is a discriminated union on `type`. `identity_assertion` (ID-JAG)
 * is dark-launched behind `FEATURE_AGENT_ID_JAG` and gated on the
 * (empty-by-default) trusted-issuer allow-list.
 */
const config = {
  effect: "write",
  contract: "patch",
  body: v.union([
    v.object({
      type: v.literal("service_auth"),
      login_hint: v.pipe(v.string(), v.email(), v.maxLength(320)),
    }),
    v.object({ type: v.literal("anonymous") }),
    v.object({
      type: v.literal("identity_assertion"),
      assertion_type: v.literal(AGENT_AUTH_ID_JAG_ASSERTION_TYPE),
      assertion: v.pipe(v.string(), v.minLength(1), v.maxLength(8192)),
    }),
  ]),
  response: {
    ...safePublicHandlerResponseSchemasWithStatusText(
      agentIdentityResponseSchema,
    ),
    401: agentIdentityErrorResponseSchema,
    403: agentIdentityErrorResponseSchema,
  },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
  cache: { kind: "none" },
} satisfies PublicHandlerConfig;

type AgentIdentityResponse =
  | {
      registration_id: string;
      registration_type: "anonymous";
      claim_token: string;
      access_token: string;
      token_type: "Bearer";
      expires_in: number;
      scope: string;
      claim_uri: string;
    }
  | {
      registration_id: string;
      registration_type: "service_auth";
      claim_url: string;
      claim_token: string;
      claim_token_expires: string;
      post_claim_scopes: string[];
      claim: {
        user_code: string;
        verification_uri: string;
        verification_uri_complete: string;
        expires_in: number;
        interval: number;
      };
    }
  | {
      registration_id: string;
      registration_type: "identity_assertion";
      identity_assertion: string;
      assertion_expires: string;
      scopes: string[];
    };

// Widen both ceremony shapes to the union before constructing the Ok, so
// the safe-handler generator has a single return type. Returning
// `Result.ok(literal)` per branch infers two distinct `Ok` shapes that do
// not unify under exactOptionalPropertyTypes.
const okResponse = (response: AgentIdentityResponse) => Result.ok(response);

const getClaimVerificationUri = () => `${env.FRONTEND_URL}/agent-claim`;

const ID_JAG_REJECTION_STATUS = {
  issuer_not_enabled: 403,
  login_required: 401,
  invalid_assertion: 401,
} as const;

/**
 * Map an ID-JAG outcome to a safe-handler Result. `interaction_required`
 * carries the step-up claim block on a 401 so the agent can poll the
 * existing `/agent/token` claim grant once the human completes it; a clean
 * match returns the spec-shaped registration on a 200.
 */
const mapIdJagOutcome = (
  outcome: IdJagIdentityOutcome,
): Result<AgentIdentityResponse, HandlerError> => {
  if (outcome.kind === "ready") {
    const { result } = outcome;
    return okResponse({
      registration_id: result.registrationId,
      registration_type: result.registrationType,
      identity_assertion: result.identityAssertion,
      // Spec shape: an absolute expiry timestamp, not the relative TTL.
      assertion_expires: new Date(
        Temporal.Now.instant().epochMilliseconds +
          result.assertionExpiresIn * 1000,
      ).toISOString(),
      scopes: [...result.scopes],
    });
  }

  if (outcome.kind === "interaction_required") {
    const { ceremony } = outcome;
    const verificationUri = getClaimVerificationUri();
    return Result.err(
      new HandlerError({
        status: 401,
        error: "interaction_required",
        message: "A human must link this agent to the existing account.",
        // Same envelope as a `service_auth` registration: registration
        // handles at the top level, ceremony fields under `claim`, so an
        // agent parses the step-up with one shape and can poll the claim
        // grant once the human confirms. `registration_type` reflects the
        // originating identity type (the agent presented an ID-JAG).
        stepUp: {
          registration_id: ceremony.registrationId,
          registration_type: "identity_assertion",
          claim_url: getAgentAuthUrl(AGENT_AUTH_CLAIM_PATH),
          // oxlint-disable-next-line no-secret-in-log-sink/no-secret-in-log-sink -- the step-up response hands the claim token to the requesting agent by design
          claim_token: ceremony.claimToken,
          claim_token_expires: new Date(
            Temporal.Now.instant().epochMilliseconds +
              ceremony.expiresIn * 1000,
          ).toISOString(),
          post_claim_scopes: [...AGENT_AUTH_SERVICE_SCOPES],
        },
        claim: {
          user_code: ceremony.userCode,
          verification_uri: verificationUri,
          verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(ceremony.userCode)}`,
          expires_in: ceremony.expiresIn,
          interval: ceremony.interval,
        },
      }),
    );
  }

  if (HandlerError.is(outcome.error)) {
    return Result.err(outcome.error);
  }

  return Result.err(
    new HandlerError({
      status: ID_JAG_REJECTION_STATUS[outcome.error.code],
      error: outcome.error.code,
      message: outcome.error.message,
    }),
  );
};

const agentIdentityHandler = createSafePublicHandler(
  config,
  async function* ({ body }) {
    if (body.type === "identity_assertion") {
      // Dark-launch gate: even when on, the trusted-issuer allow-list
      // ships empty, so this still rejects every assertion until an
      // operator explicitly trusts an issuer.
      if (!isDeploymentFeatureEnabled("FEATURE_AGENT_ID_JAG")) {
        return Result.err(
          new HandlerError({
            status: 403,
            error: "issuer_not_enabled",
            message: "Identity-assertion registration is not enabled.",
          }),
        );
      }
      const outcome = await resolveIdJagIdentity(body.assertion);
      return mapIdJagOutcome(outcome);
    }

    if (body.type === "anonymous") {
      const result = await startAnonymousRegistration();
      if (Result.isError(result)) {
        if (HandlerError.is(result.error)) {
          return Result.err(result.error);
        }
        return Result.err(
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: "Could not issue an agent token.",
          }),
        );
      }

      const { registrationId, registrationType, claimToken, token } =
        result.value;
      return okResponse({
        registration_id: registrationId,
        registration_type: registrationType,
        claim_token: claimToken,
        access_token: token.access_token,
        token_type: token.token_type,
        expires_in: token.expires_in,
        scope: token.scope,
        // The public claim endpoint that upgrades this anonymous registration
        // (accepts claim_token + email), not the session-authed confirm route.
        claim_uri: getAgentAuthUrl(AGENT_AUTH_CLAIM_PATH),
      });
    }

    const ceremony = yield* await startServiceAuthRegistration(
      body.login_hint.trim(),
    );

    const verificationUri = getClaimVerificationUri();
    const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(ceremony.userCode)}`;

    // Spec shape: ceremony fields nest under `claim`; the claim ceremony
    // endpoint, claim token + its absolute expiry, and the post-claim scopes
    // sit at the top. `claim_url` is the claim endpoint (not the token grant
    // the agent later polls, which it discovers from AS metadata).
    return okResponse({
      registration_id: ceremony.registrationId,
      registration_type: ceremony.registrationType,
      claim_url: getAgentAuthUrl(AGENT_AUTH_CLAIM_PATH),
      claim_token: ceremony.claimToken,
      claim_token_expires: new Date(
        Temporal.Now.instant().epochMilliseconds + ceremony.expiresIn * 1000,
      ).toISOString(),
      post_claim_scopes: [...AGENT_AUTH_SERVICE_SCOPES],
      claim: {
        user_code: ceremony.userCode,
        verification_uri: verificationUri,
        verification_uri_complete: verificationUriComplete,
        expires_in: ceremony.expiresIn,
        interval: ceremony.interval,
      },
    });
  },
);

export default agentIdentityHandler;
