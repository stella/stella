import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { Result } from "better-result";
import type { JWTPayload, JWTVerifyOptions } from "jose";

import { AUTH_JWT_KEY_PAIR } from "@/api/lib/auth/jwt-signing-key";
import {
  admitMcpSession,
  classifyMcpTokenVerificationError,
  extractMcpSession,
} from "@/api/lib/auth/oauth-grant-admission";
import type { AdmittedMcpSession } from "@/api/lib/auth/oauth-grant-admission";
import {
  SERVICE_CLIENT_PRINCIPAL,
  SERVICE_CLIENT_PRINCIPAL_CLAIM,
} from "@/api/lib/db/service-client-contract";
import type {
  McpAuthenticationError,
  McpRunEndedError,
  McpTokenVerificationError,
} from "@/api/mcp/errors";

/**
 * The auth server whose own keys sign the tokens verified here.
 *
 * Its keys are read in process, never fetched from its public `/jwks`: a
 * request must not wait on a request this server sends to itself, and the key
 * set fetch would hold a request for up to the provider's 5 s fetch timeout
 * each time its cached keys expire.
 */
export type TokenIssuer = NonNullable<
  Parameters<typeof oauthProviderResourceClient>[0]
>;

type BearerVerifyOptions = {
  verifyOptions: JWTVerifyOptions &
    Required<Pick<JWTVerifyOptions, "audience" | "issuer">>;
};

export type VerifyBearerToken = (
  token: string,
  options: BearerVerifyOptions,
) => Promise<JWTPayload>;

/** One provider verifier per auth server, so its key cache is shared. */
const issuerVerifiers = new WeakMap<TokenIssuer, VerifyBearerToken>();

const getVerifyBearerToken = (issuer: TokenIssuer): VerifyBearerToken => {
  const known = issuerVerifiers.get(issuer);
  if (known !== undefined) {
    return known;
  }
  const created: VerifyBearerToken =
    oauthProviderResourceClient(issuer).getActions().verifyBearerToken;
  issuerVerifiers.set(issuer, created);
  return created;
};

const admittedServiceToken = Symbol("admittedServiceToken");
type AdmittedServicePayload = JWTPayload & {
  readonly [admittedServiceToken]: true;
};
type VerifiedOAuthToken =
  | { type: "user"; payload: JWTPayload; session: AdmittedMcpSession }
  | { type: "service"; payload: AdmittedServicePayload };

export type VerifyOAuthTokenOptions = BearerVerifyOptions & {
  /**
   * Read only when no verifier is injected. The auth module reaches this one
   * through API access tokens, so the caller supplies it.
   */
  authServer: () => TokenIssuer;
  /** Injected verifier for tests; production uses the private provider verifier. */
  verifyToken?: VerifyBearerToken | undefined;
  admissionOptions?: Parameters<typeof admitMcpSession>[1];
};

/**
 * Signature verification and user-grant admission form one resource boundary.
 * The raw provider verifier is private to this module, so no token can be
 * verified without passing grant admission.
 */
export const verifyOAuthToken = async (
  token: string,
  {
    verifyOptions,
    authServer,
    verifyToken,
    admissionOptions,
  }: VerifyOAuthTokenOptions,
): Promise<
  Result<
    VerifiedOAuthToken,
    McpAuthenticationError | McpRunEndedError | McpTokenVerificationError
  >
> => {
  const verified = await Result.tryPromise({
    // Inside the try: an auth server that cannot be built is a verification
    // outage, typed like any other, not an untyped throw.
    try: async () =>
      await (verifyToken ?? getVerifyBearerToken(authServer()))(token, {
        verifyOptions: {
          ...verifyOptions,
          algorithms: [AUTH_JWT_KEY_PAIR.alg],
        },
      }),
    catch: classifyMcpTokenVerificationError,
  });
  if (verified.isErr()) {
    return verified;
  }
  const payload = verified.value;
  if (payload[SERVICE_CLIENT_PRINCIPAL_CLAIM] === SERVICE_CLIENT_PRINCIPAL) {
    return Result.ok({
      type: "service",
      payload: { ...payload, [admittedServiceToken]: true },
    } as const satisfies VerifiedOAuthToken);
  }
  const extracted = extractMcpSession(payload);
  if (extracted.isErr()) {
    return extracted;
  }
  const admitted = await admitMcpSession(extracted.value, admissionOptions);
  return admitted.map(
    (session) =>
      ({
        type: "user",
        payload,
        session,
      }) as const satisfies VerifiedOAuthToken,
  );
};
