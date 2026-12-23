import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import type { getEndpoints } from "better-auth/api";
import { getSessionFromCtx } from "better-auth/api";
import { panic } from "better-result";

import { SSO_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso";
import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import {
  readConsentSsoAccess,
  readOrganizationRequestSsoRefusal,
  readOrganizationRequestTwoFactorRefusal,
  readSignedAccessTokenSsoAccess,
} from "@/api/db/root";
import type { Transaction } from "@/api/db/types";
import type { getAuth } from "@/api/lib/auth";
import { TWO_FACTOR_SETUP_REQUIRED_MESSAGE } from "@/api/lib/auth/organization-grant-guard";
import { recordTwoFactorRefusal } from "@/api/lib/auth/organization-refusal-audit";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readSessionSsoAccess,
  SSO_ACCESS_STATUS,
} from "@/api/lib/db/sso-access";
import type { SsoAccess, SsoRequestLookup } from "@/api/lib/db/sso-access";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The SSO refusals better-auth's own endpoints raise: the organization
 * endpoints, OAuth consent and OAuth token issuance. Each asks the shared
 * decision in `sso-access.ts`. The organization endpoints, consent and
 * signed access tokens run outside any request transaction and ask the owner
 * connection's decision operations; a stored token decides inside the
 * transaction that writes it.
 */

const ORGANIZATION_PATH_PREFIX = "/organization/";

const SSO_SIGN_IN_REQUIRED_MESSAGE =
  "This organization requires signing in with its SSO provider.";

type SsoGuardDatabase = Pick<Transaction, "execute">;

type RegisteredAuthApi = ReturnType<
  typeof getEndpoints<ReturnType<typeof getAuth>["options"]>
>["api"];
/** Every organization endpoint the auth layer registers. */
type OrganizationEndpointPath = Extract<
  Exclude<RegisteredAuthApi[keyof RegisteredAuthApi]["path"], undefined>,
  `/organization/${string}`
>;
type OrganizationEndpointSso = "body" | "query" | "active" | "recovery";

/**
 * Which organization each organization endpoint acts on, as Better Auth
 * resolves it, so the SSO decision asks that organization only:
 *
 * - `body` / `query`: the one the request names there (by id, by slug or
 *   through an invitation), or the session's active one when it names none;
 * - `active`: the session's active one, whatever the request names;
 * - `recovery`: the endpoint is how a refused session finds its way back
 *   (listing its organizations, switching the active one, answering an
 *   invitation), so it stays open.
 *
 * A path missing here is held to every organization the request names and
 * the active one.
 */
export const ORGANIZATION_ENDPOINT_SSO = {
  "/organization/set-active": "recovery",
  "/organization/list": "recovery",
  "/organization/check-slug": "recovery",
  "/organization/accept-invitation": "recovery",
  "/organization/reject-invitation": "recovery",
  "/organization/get-invitation": "recovery",
  "/organization/list-user-invitations": "recovery",
  "/organization/create": "recovery",
  "/organization/update": "body",
  "/organization/delete": "body",
  "/organization/get-organization": "query",
  "/organization/get-full-organization": "query",
  "/organization/invite-member": "body",
  "/organization/cancel-invitation": "body",
  "/organization/list-invitations": "query",
  "/organization/get-active-member": "active",
  "/organization/get-active-member-role": "query",
  "/organization/remove-member": "body",
  "/organization/update-member-role": "body",
  "/organization/list-members": "query",
  "/organization/has-permission": "body",
  "/organization/leave": "body",
} as const satisfies Record<OrganizationEndpointPath, OrganizationEndpointSso>;

const ENDPOINT_SSO_BY_PATH: ReadonlyMap<string, OrganizationEndpointSso> =
  new Map(Object.entries(ORGANIZATION_ENDPOINT_SSO));

const stringField = (source: unknown, field: string): string | undefined => {
  const value = isRecord(source) ? source[field] : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
};

type DecidedOrganizations = Pick<
  SsoRequestLookup,
  "organizationIds" | "organizationSlugs" | "invitationIds"
>;

const present = (values: (string | undefined)[]): string[] => [
  ...new Set(values.filter((value) => value !== undefined)),
];

/** The organizations a request names in its body or query. */
const namedOrganizations = (sources: unknown[]): DecidedOrganizations => ({
  organizationIds: present(
    sources.map((source) => stringField(source, "organizationId")),
  ).map((id) => brandPersistedOrganizationId(id)),
  organizationSlugs: present(
    sources.map((source) => stringField(source, "organizationSlug")),
  ),
  invitationIds: present(
    sources.map((source) => stringField(source, "invitationId")),
  ),
});

const namesNone = ({
  organizationIds,
  organizationSlugs,
  invitationIds,
}: DecidedOrganizations): boolean =>
  organizationIds.length + organizationSlugs.length + invitationIds.length ===
  0;

/** The organizations the SSO decision asks about for one request. */
const decidedOrganizations = (
  endpoint: Exclude<OrganizationEndpointSso, "recovery"> | undefined,
  input: { body: unknown; query: unknown },
  activeOrganizationId: string | undefined,
): DecidedOrganizations => {
  const active: DecidedOrganizations = {
    organizationIds:
      activeOrganizationId === undefined
        ? []
        : [brandPersistedOrganizationId(activeOrganizationId)],
    organizationSlugs: [],
    invitationIds: [],
  };
  const namedOrActive = (named: DecidedOrganizations) =>
    namesNone(named) ? active : named;
  switch (endpoint) {
    case "body":
      return namedOrActive(namedOrganizations([input.body]));
    case "query":
      return namedOrActive(namedOrganizations([input.query]));
    case "active":
      return active;
    case undefined: {
      const named = namedOrganizations([input.body, input.query]);
      return {
        ...named,
        organizationIds: [
          ...new Set([...named.organizationIds, ...active.organizationIds]),
        ],
      };
    }
    default:
      endpoint satisfies never;
      return panic(`Unhandled organization endpoint SSO: ${String(endpoint)}`);
  }
};

/** The session one request presents, by the ids its stored row is read by. */
export type SessionLookup = {
  sessionId: string;
  userId: SafeId<"user">;
};

type SsoOrganizationGuardOptions = {
  /** Whether the stored session still holds; a failed read rejects. */
  hasLiveSession: (lookup: SessionLookup) => Promise<boolean>;
};

/**
 * Holds the organization plugin's endpoints to what the product's routes
 * ask. Every endpoint, recovery ones included, reads the stored session
 * behind the request, not only its cached snapshot. Then the SSO decision: a
 * session an organization's requirement refuses can neither read nor change
 * that organization through them. That session is not ended, and the
 * recovery endpoints stay open to it.
 */
export const createSsoOrganizationGuardPlugin = ({
  hasLiveSession,
}: SsoOrganizationGuardOptions) =>
  ({
    id: "stella-sso-organization-guard",
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path?.startsWith(ORGANIZATION_PATH_PREFIX) ?? false,
          handler: createAuthMiddleware(async (ctx) => {
            const current = await getSessionFromCtx(ctx);
            // The endpoint itself answers a request without a session.
            if (current === null) {
              return;
            }
            const session = {
              sessionId: current.session.id,
              userId: brandPersistedUserId(current.user.id),
            };
            if (!(await hasLiveSession(session))) {
              throw APIError.from("UNAUTHORIZED", {
                code: "UNAUTHORIZED",
                message: "Unauthorized",
              });
            }
            const endpoint = ENDPOINT_SSO_BY_PATH.get(ctx.path);
            if (endpoint === "recovery") {
              return;
            }
            const active: unknown = current.session["activeOrganizationId"];
            const lookup = {
              ...decidedOrganizations(
                endpoint,
                { body: ctx.body, query: ctx.query },
                typeof active === "string" && active !== ""
                  ? active
                  : undefined,
              ),
              ...session,
            };
            if (await readOrganizationRequestSsoRefusal(lookup)) {
              throw new APIError("FORBIDDEN", {
                code: SSO_SIGN_IN_REQUIRED_CODE,
                message: SSO_SIGN_IN_REQUIRED_MESSAGE,
              });
            }
            // The two-factor requirement holds the same endpoints to the
            // same organizations, with the same recovery endpoints open.
            const refusing =
              await readOrganizationRequestTwoFactorRefusal(lookup);
            if (refusing !== null) {
              await recordTwoFactorRefusal({
                organizationId: refusing,
                userId: lookup.userId,
                surface: "organization_endpoint",
                credential: "session",
                request: ctx.request ?? null,
                server: null,
              });
              throw new APIError("FORBIDDEN", {
                code: TWO_FACTOR_SETUP_REQUIRED_CODE,
                message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
              });
            }
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

type SessionGrantLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  sessionId: string | null;
};

/**
 * Consent grants an organization only to a live session it admits; token
 * issuance checks the same decision again.
 */
export const refuseConsentUnlessSsoAdmits = async (
  lookup: SessionGrantLookup,
): Promise<void> => {
  const access = await readConsentSsoAccess(lookup);
  if (access.status === SSO_ACCESS_STATUS.signInRequired) {
    throw new APIError("FORBIDDEN", {
      error: SSO_SIGN_IN_REQUIRED_CODE,
      message: SSO_SIGN_IN_REQUIRED_MESSAGE,
    });
  }
};

const refuseGrantUnlessSsoAdmits = (access: SsoAccess): void => {
  if (access.status === SSO_ACCESS_STATUS.signInRequired) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: SSO_SIGN_IN_REQUIRED_MESSAGE,
    });
  }
};

/**
 * Every organization token, first issue and refresh alike, carries the SSO
 * provenance of the browser session that granted it: an organization that
 * requires SSO refuses a token whose session no provider of its created, or
 * whose session row is gone. A stored token decides inside the transaction
 * that writes it.
 */
export const refuseTokenUnlessSsoAdmits = async (
  tx: SsoGuardDatabase,
  lookup: SessionGrantLookup,
): Promise<void> => {
  refuseGrantUnlessSsoAdmits(
    await readSessionSsoAccess(tx, { ...lookup, session: "recorded" }),
  );
};

/**
 * The same refusal for a signed access token, which no row records, before
 * the provider signs it.
 */
export const refuseSignedAccessTokenUnlessSsoAdmits = async (
  lookup: SessionGrantLookup,
): Promise<void> => {
  refuseGrantUnlessSsoAdmits(await readSignedAccessTokenSsoAccess(lookup));
};
