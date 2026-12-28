import { TaggedError } from "better-result";

export class McpAuthenticationError extends TaggedError(
  "McpAuthenticationError",
)<{
  message: string;
  recovery?: "reconnect";
  cause?: unknown;
}> {}

/** The organization refusals whose own message reaches the caller. */
export type McpOrganizationRefusal =
  "two_factor_setup_required" | "ai_client_access_not_allowed";

export class McpOrganizationAccessError extends TaggedError(
  "McpOrganizationAccessError",
)<{
  message: string;
  /**
   * Set when the member knows how to restore access: the organization
   * requires two-factor and they have not set it up, or it lets only
   * selected members connect AI assistants and they are not one, so an
   * owner or admin can allow them. The client is told the message, which
   * says what to do; every other refusal stays generic.
   */
  refusal?: McpOrganizationRefusal;
}> {}

/**
 * A run's token after the run: it ended, or its member told it to stop. The
 * token itself verifies, so signing in again or refreshing it helps nothing.
 */
export class McpRunEndedError extends TaggedError("McpRunEndedError")<{
  message: string;
}> {}

/**
 * A credential that verifies but is over its request limit. Not a rejected
 * credential: the caller waits and sends the same one again.
 */
export class McpCredentialLimitedError extends TaggedError(
  "McpCredentialLimitedError",
)<{
  message: string;
  retryAfterMs?: number;
}> {}

/**
 * Every error that refuses a caller rather than reporting a server fault. The
 * transport answers each with the denial its total map names, so a refusal
 * added here cannot reach a client as a retryable server error.
 */
export type McpAccessRefusalError =
  | McpAuthenticationError
  | McpCredentialLimitedError
  | McpOrganizationAccessError
  | McpRunEndedError;

/**
 * An infrastructure failure while verifying the bearer token (JWKS fetch/network
 * outage, JWKS timeout, or any non-rejection fault) rather than a genuine bad or
 * expired token. Distinct from `McpAuthenticationError` so the transport can
 * surface it as a captured, retryable 5xx instead of a 401: a JWKS outage must
 * not present to clients as "invalid token" (which triggers pointless re-consent
 * and hides the outage from telemetry).
 */
export class McpTokenVerificationError extends TaggedError(
  "McpTokenVerificationError",
)<{
  message: string;
  cause?: unknown;
}> {}

/**
 * A backing store read failed while loading the dynamic gateway surface
 * (external connector tools or agent skills). Distinct from an empty result so
 * dispatch answers a transient DB outage with a retryable `internal_error`
 * instead of a non-retryable `unknown_tool`, and `tools/list` fails loudly
 * instead of silently shrinking. The underlying failure is captured at the load
 * site; this error only carries the fact that the load failed.
 */
export class McpGatewayLoadError extends TaggedError("McpGatewayLoadError")<{
  message: string;
  cause?: unknown;
}> {}
