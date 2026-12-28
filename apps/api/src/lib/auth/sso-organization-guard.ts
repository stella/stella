import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import type { getEndpoints } from "better-auth/api";
import { getSessionFromCtx } from "better-auth/api";
import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { isAccountScope } from "@stll/api-contract/oauth-consent-scopes";
import { SSO_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso";
import { ORGANIZATION_SIGN_IN_HEADER } from "@stll/api-contract/sso-entry";
import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import {
  readConsentSsoAccess,
  readOrganizationRequestSsoRefusal,
  readOrganizationRequestTwoFactorRefusal,
  readSignedAccessTokenSsoAccess,
} from "@/api/db/root";
import type { Transaction } from "@/api/db/types";
import type { getAuth } from "@/api/lib/auth";
import { connectAgainMessage } from "@/api/lib/auth/installation-sign-in";
import { TWO_FACTOR_SETUP_REQUIRED_MESSAGE } from "@/api/lib/auth/organization-grant-guard";
import { recordTwoFactorRefusal } from "@/api/lib/auth/organization-refusal-audit";
import {
  admitsOrganization,
  ORGANIZATION_SCOPE_REFUSAL,
  type SessionScope,
} from "@/api/lib/auth/session-scope";
import type { SafeId } from "@/api/lib/branded-types";
import {
  needsIndependentApproval,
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

// The request (or the headers of an internal call) is shared by the
// liveness hook, the target check and the list response.
type OrganizationCall = {
  path: string;
  request?: Request | undefined;
  headers?: Headers | undefined;
  context: object;
};
const origins = new WeakMap<object, SessionScope>();
const callKey = (ctx: OrganizationCall) =>
  ctx.request ?? ctx.headers ?? ctx.context;
export const rememberOrganizationSession = (
  ctx: OrganizationCall,
  scope: SessionScope,
) => {
  if (ctx.path.startsWith(ORGANIZATION_PATH_PREFIX)) {
    origins.set(callKey(ctx), scope);
  }
};
const organizationSession = (ctx: OrganizationCall) =>
  origins.get(callKey(ctx)) ?? panic("Organization session was not resolved");

const SSO_SIGN_IN_REQUIRED_MESSAGE =
  "This organization requires signing in with its SSO provider.";

type SsoGuardDatabase = Pick<Transaction, "execute" | "select">;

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

type EndpointSsoByPath = typeof ORGANIZATION_ENDPOINT_SSO;

/** The endpoints that read or change one organization; the recovery ones
 *  choose among the caller's. */
export type ActingOrganizationEndpointPath = {
  [
    TPath in keyof EndpointSsoByPath
  ]: EndpointSsoByPath[TPath] extends "recovery" ? never : TPath;
}[keyof EndpointSsoByPath];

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

/**
 * Holds the organization plugin's endpoints to the same SSO decision as the
 * product's routes: a session an organization's SSO requirement refuses can
 * neither read nor change that organization through them. The session is
 * not ended, and the recovery endpoints stay open.
 */
export const createSsoOrganizationGuardPlugin = () =>
  ({
    id: "stella-sso-organization-guard",
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path?.startsWith(ORGANIZATION_PATH_PREFIX) ?? false,
          handler: createAuthMiddleware(async (ctx) => {
            const endpoint = ENDPOINT_SSO_BY_PATH.get(ctx.path);
            const current = await getSessionFromCtx(ctx);
            if (current === null) {
              return;
            }
            const scope = organizationSession(ctx);
            if (
              endpoint === "recovery" &&
              (scope.kind === "independent" ||
                ctx.path === "/organization/list" ||
                ctx.path === "/organization/list-user-invitations" ||
                ctx.path === "/organization/check-slug" ||
                ctx.path === "/organization/create" ||
                (ctx.path === "/organization/set-active" &&
                  isRecord(ctx.body) &&
                  ctx.body["organizationId"] === null))
            ) {
              return;
            }
            if (scope.kind === "unavailable") {
              throw new APIError("FORBIDDEN", ORGANIZATION_SCOPE_REFUSAL);
            }
            const active: unknown = current.session["activeOrganizationId"];
            const invitationId =
              ctx.path === "/organization/get-invitation"
                ? stringField(ctx.query, "id")
                : undefined;
            const lookup = {
              ...decidedOrganizations(
                endpoint === "recovery" ? "body" : endpoint,
                {
                  body: invitationId ? { invitationId } : ctx.body,
                  query: ctx.query,
                },
                typeof active === "string" && active !== ""
                  ? active
                  : undefined,
              ),
              userId: brandPersistedUserId(current.user.id),
              sessionId: current.session.id,
            };
            if (
              lookup.organizationIds.some(
                (id) => !admitsOrganization(scope, id),
              ) ||
              (scope.kind !== "independent" &&
                (lookup.organizationSlugs.length ||
                  lookup.invitationIds.length) &&
                (await readOrganizationRequestSsoRefusal({
                  ...lookup,
                  onlyOrganizationId: brandPersistedOrganizationId(
                    scope.organizationId,
                  ),
                })))
            ) {
              throw new APIError("FORBIDDEN", ORGANIZATION_SCOPE_REFUSAL);
            }
            if (endpoint === "recovery") {
              return;
            }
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
      after: [
        {
          matcher: (ctx) =>
            ctx.path === "/organization/list" ||
            ctx.path === "/organization/list-user-invitations",
          handler: createAuthMiddleware(async (ctx) => {
            const result: unknown = ctx.context.returned;
            if (
              !Array.isArray(result) ||
              (!ctx.request && !ctx.context.session)
            ) {
              return undefined;
            }
            const scope = organizationSession(ctx);
            if (scope.kind === "independent") {
              return undefined;
            }
            if (scope.kind === "unavailable") {
              throw new APIError("FORBIDDEN", ORGANIZATION_SCOPE_REFUSAL);
            }
            const key =
              ctx.path === "/organization/list" ? "id" : "organizationId";
            if (ctx.path === "/organization/list") {
              ctx.setHeader(ORGANIZATION_SIGN_IN_HEADER, scope.kind);
            }
            return ctx.json(
              result.filter(
                (row: unknown) =>
                  stringField(row, key) === scope.organizationId,
              ),
            );
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

type SessionGrantLookup = {
  authority: Parameters<typeof readSessionSsoAccess>[1]["authority"];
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
  if (access.status === SSO_ACCESS_STATUS.outsideScope) {
    throw new APIError("FORBIDDEN", ORGANIZATION_SCOPE_REFUSAL);
  }
  if (access.status === SSO_ACCESS_STATUS.signInRequired) {
    throw new APIError("FORBIDDEN", {
      error: SSO_SIGN_IN_REQUIRED_CODE,
      message: SSO_SIGN_IN_REQUIRED_MESSAGE,
    });
  }
};

const refuseGrantUnlessSsoAdmits = (access: SsoAccess): void => {
  if (access.status === SSO_ACCESS_STATUS.outsideScope) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: ORGANIZATION_SCOPE_REFUSAL.message,
    });
  }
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
  {
    body,
    scopes,
    clientId,
    ...lookup
  }: Omit<SessionGrantLookup, "authority"> & {
    body: unknown;
    scopes: unknown;
    clientId: string | null;
  },
) => {
  const refresh = isRecord(body) && body["grant_type"] === "refresh_token";
  const account = Array.isArray(scopes) && scopes.some(isAccountScope);
  const target = account ? "account" : "organization";
  refuseGrantUnlessSsoAdmits(
    await readSessionSsoAccess(tx, {
      ...lookup,
      authority: refresh ? "refresh" : target,
      session: "recorded",
    }),
  );
  if (!refresh || !account) {
    return Result.ok(undefined);
  }
  const approval =
    clientId === null
      ? undefined
      : (
          await tx
            .select({
              reconnect: needsIndependentApproval({
                clientId,
                userId: lookup.userId,
                organizationId: lookup.organizationId,
                source: { kind: "refresh" },
              }),
            })
            .from(sql`(SELECT 1) AS refresh_decision`)
        ).at(0);
  return !approval || approval.reconnect
    ? Result.err(
        new APIError("BAD_REQUEST", {
          error: "invalid_grant",
          error_description: connectAgainMessage(),
        }),
      )
    : Result.ok(undefined);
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
