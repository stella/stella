import {
  type QueryClient,
  queryOptions,
  skipToken,
} from "@tanstack/react-query";
import { Result } from "better-result";

import { PROFESSIONAL_USE_STATUS } from "@stll/api-contract/professional-use";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import type { PermissionInput } from "@stll/permissions";

import { professionalUseKey } from "@/lib/account/auth-query-keys.logic";
import {
  bindAuthQueryOwner,
  isAuthBootstrapQuery,
} from "@/lib/account/auth-query-owner";
import type { BoundAuthQueryOwner } from "@/lib/account/auth-query-owner";
import { readSessionForPage } from "@/lib/account/page-document";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { STALE_TIME } from "@/lib/consts";
import { detached } from "@/lib/detached";
import type { toAuthClientError } from "@/lib/errors/auth";
import { captureQueryError, readQueryResult } from "@/lib/errors/query-result";
import { permissionGrantFor } from "@/lib/organization/permissions/permission-grant";
import type { PermissionGrant } from "@/lib/organization/permissions/permission-grant";
import { ensureRouteQueryData } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * The shell blocks on these, so their worst case is what a user stares
 * at before anything renders. The QueryClient sets no `retry`, i.e. the
 * TanStack default of 3 attempts with exponential backoff — which would turn
 * one stalled connection into roughly four auth-request budgets plus backoff
 * before `beforeLoad` settles. On the boot path, failing fast into the route
 * error boundary's bounded recovery beats a minute-long pending component.
 * Retries stay on for everything downstream of boot.
 */
export const BOOT_QUERY_RETRY = false;

type AuthClientResult<T> =
  | { data: T; error: null }
  | { data: null; error: Parameters<typeof toAuthClientError>[0] };

/** The data of an auth client call, or its error as an `AuthClientError`. */
export const authClientData = async <T>(
  result: AuthClientResult<T>,
): Promise<T> => {
  if (result.error) {
    const errors = await import("@/lib/errors/auth");
    return readQueryResult(Result.err(errors.toAuthClientError(result.error)));
  }
  return result.data;
};

type FetchSessionOptions = { bypassCookieCache?: boolean };

/**
 * Reads the session. `bypassCookieCache` asks the server past its session
 * cookie cache, so a change made in another tab (e.g. the active
 * organization) is visible immediately.
 */
export const fetchSession = async ({
  bypassCookieCache = false,
}: FetchSessionOptions = {}) => {
  const { authClient } = await import("@/lib/auth-client");
  return await authClientData(
    await authClient.getSession(
      bypassCookieCache ? { query: { disableCookieCache: true } } : undefined,
    ),
  );
};

type FetchedSession = Awaited<ReturnType<typeof fetchSession>>;

/**
 * Reads the session this page goes by: the browser's, or the page's own while
 * the browser has another organization open (`page-document.ts`). The one read
 * behind `sessionOptions`.
 */
export const readPageSession = async (
  queryClient: QueryClient,
  options?: FetchSessionOptions,
): Promise<FetchedSession> =>
  await readSessionForPage({
    read: async () => await fetchSession(options),
    shown: () => queryClient.getQueryData(sessionOptions.queryKey),
  });

/**
 * The session read by a settings row that shows an account preference. The
 * session is refreshed by its own owners (account updates invalidate it,
 * session signals refetch it), not by resource fan-out.
 */
export const accountSessionOptions = resourceQueryOptions(
  { ...sessionOptions },
  { type: "independent" },
);

/** The refusal of a member read whose session has no active organization. */
const NO_ACTIVE_ORGANIZATION_CODE = "NO_ACTIVE_ORGANIZATION";

type ActiveOrganizationDataOptions<T> = {
  client: QueryClient;
  owner: BoundAuthQueryOwner;
  result: AuthClientResult<T>;
};

/**
 * What the session's active organization answered about the signed-in member.
 * The server's session can lose its organization before this tab's copy does
 * (leaving it, or another tab): the session is read again then, and the read
 * ends as cancelled because what it asked about is no longer there. An answer
 * the fresh session still contradicts stays the failure it is.
 */
const activeOrganizationData = async <T>({
  client,
  owner,
  result,
}: ActiveOrganizationDataOptions<T>): Promise<T> => {
  if (result.error?.code === NO_ACTIVE_ORGANIZATION_CODE) {
    readQueryResult(owner.assertCurrent());
    await client.query(
      resourceQueryOptions(
        { ...sessionOptions, staleTime: 0 },
        { type: "independent" },
      ),
    );
    readQueryResult(owner.assertCurrent());
  }
  return await authClientData(result);
};

export const roleOptions = resourceQueryOptions(
  queryOptions({
    retry: BOOT_QUERY_RETRY,
    queryKey: rootKeys.role,
    queryFn: async ({ client, queryKey, signal }) => {
      const owner = readQueryResult(
        bindAuthQueryOwner({
          queryClient: client,
          queryKey,
          signal,
        }),
      );
      const { authClient } = await import("@/lib/auth-client");
      readQueryResult(owner.assertCurrent());
      const { role } = await activeOrganizationData({
        client,
        owner,
        result: await authClient.organization.getActiveMemberRole({
          fetchOptions: { signal },
        }),
      });
      readQueryResult(owner.accept());
      return role;
    },
    staleTime: STALE_TIME.FIVE.MINUTES,
  }),
  {
    resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
    scope: { type: "current-session" },
  },
);

/** The additional membership grant is read only when role grants do not decide the operation. */
export const activeMemberOptions = resourceQueryOptions(
  queryOptions({
    queryKey: rootKeys.activeMember,
    retry: BOOT_QUERY_RETRY,
    queryFn: async ({ client, queryKey, signal }) => {
      const owner = readQueryResult(
        bindAuthQueryOwner({
          queryClient: client,
          queryKey,
          signal,
        }),
      );
      const { authClient } = await import("@/lib/auth-client");
      readQueryResult(owner.assertCurrent());
      const member = await activeOrganizationData({
        client,
        owner,
        result: await authClient.organization.getActiveMember({
          fetchOptions: { signal },
        }),
      });
      readQueryResult(owner.accept());
      return member;
    },
    staleTime: STALE_TIME.FIVE.MINUTES,
  }),
  {
    resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
    scope: { type: "current-session" },
  },
);

type EnsureMemberPermissionOptions<P extends PermissionInput> = {
  queryClient: QueryClient;
  permissions: P;
};

/** The member's grant for a route to hand its reads, or null without it. */
export const ensurePermissionGrant = async <const P extends PermissionInput>({
  queryClient,
  permissions,
}: EnsureMemberPermissionOptions<P>): Promise<PermissionGrant<P> | null> => {
  const role = await ensureRouteQueryData(queryClient, roleOptions);
  const byRole = permissionGrantFor({
    role,
    billingAccess: false,
    permissions,
  });
  if (byRole !== null || !permissions.billing?.includes("read")) {
    return byRole;
  }
  const member = await ensureRouteQueryData(queryClient, activeMemberOptions);
  return permissionGrantFor({
    role: member.role,
    billingAccess: member.billingAccess,
    permissions,
  });
};

export const ensureMemberPermission = async (
  options: EnsureMemberPermissionOptions<PermissionInput>,
): Promise<boolean> => (await ensurePermissionGrant(options)) !== null;

/**
 * Loads the session again after a write that changed it, past the server's
 * session cookie cache, which can still hold the session from before the
 * write. The host finishes frame cleanup after unmount.
 */
export const refreshAuthQueries = async (
  queryClient: QueryClient,
  source?: "email-code",
) => {
  // Load the reset owner at the call boundary; it reads these query options.
  const { settleAuthTransition } = await import("@/lib/session-cache-guard");
  const { SESSION_CHANGE, signalSessionChange } =
    await import("@/lib/account/session-signal");
  try {
    const previousSession = queryClient.getQueryData(sessionOptions.queryKey);
    const hadRole =
      queryClient.getQueryState(roleOptions.queryKey) !== undefined;
    await queryClient.cancelQueries({ predicate: isAuthBootstrapQuery });
    await queryClient.cancelQueries({
      queryKey: sessionOptions.queryKey,
      exact: true,
    });
    // Authentication transitions are refreshed by this owner and session signals,
    // independently of domain-resource fan-out.
    const session = await queryClient.query(
      resourceQueryOptions(
        {
          ...sessionOptions,
          queryFn: async () =>
            await readPageSession(queryClient, { bypassCookieCache: true }),
          staleTime: 0,
        },
        { type: "independent" },
      ),
    );
    await settleAuthTransition(queryClient);
    // A profile write refreshes workspaces in other tabs. Wait until the
    // session can read them, including when the picker opened in a new tab.
    if (
      session?.session.activeOrganizationId &&
      session.user.timezoneId === "UTC" &&
      (source === "email-code" ||
        (previousSession?.user.id === session.user.id &&
          !previousSession.session.activeOrganizationId))
    ) {
      detached(
        import("@/lib/account/sign-in-time-zone").then(
          async ({ saveSignInTimeZone }) => {
            const saved = await saveSignInTimeZone(queryClient, session);
            if (saved.isErr() && !saved.error.reported) {
              captureQueryError(saved.error.cause, {
                fingerprintKey: "session.sign-in-time-zone:failure",
                scope: {
                  type: "handler",
                  handlerId: "session.sign-in-time-zone:failure",
                },
              });
            }
            return;
          },
        ),
        "session.sign-in-time-zone",
      );
    }
    if (
      hadRole &&
      session?.session.activeOrganizationId &&
      previousSession?.user.id === session.user.id
    ) {
      await queryClient.query({ ...roleOptions, staleTime: 0 });
    }
  } finally {
    // The preceding auth mutation may have committed even if this read failed.
    signalSessionChange(SESSION_CHANGE.updated);
  }
};

/**
 * Required accounts recheck on focus: another tab may accept.
 * Acceptance is permanent; session-change broadcasts invalidate it explicitly.
 */
export const professionalUseOptions = (userId: string | undefined) =>
  resourceQueryOptions(
    queryOptions({
      retry: BOOT_QUERY_RETRY,
      queryKey: professionalUseKey(userId),
      queryFn:
        userId === undefined
          ? skipToken
          : async ({ signal }) => {
              const [{ api }, { unwrapApiResponse }] = await Promise.all([
                import("@/lib/api"),
                import("@/lib/errors/api"),
              ]);
              return unwrapApiResponse(
                await api.me["professional-use"].get({ fetch: { signal } }),
              );
            },
      staleTime: ({ state }) =>
        state.data?.status === PROFESSIONAL_USE_STATUS.accepted
          ? STALE_TIME.INFINITE
          : 0,
    }),
    // Accepting it writes the answer here and signals the other tabs.
    { type: "independent" },
  );
