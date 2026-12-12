import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { BOOT_QUERY_RETRY } from "@/lib/auth-queries";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { resourceQueryOptions } from "@/lib/workspace-realtime";

/** Stands in for the user id in a per-user query key while nobody is signed in. */
export const SIGNED_OUT_QUERY_OWNER = "visitor";

// Avoid a duplicate fetch when Suspense remounts the observer while keeping
// cross-device session changes visible on the next near-immediate focus/mount.
const SESSION_LIST_DEDUPLICATION_WINDOW_MS = 5000;

const sessionsKeys = {
  all: ["sessions"] as const,
  list: (userId: string) => [...sessionsKeys.all, userId] as const,
};

/** The account's live sessions; a write to the account refreshes them. */
export const sessionsOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      staleTime: SESSION_LIST_DEDUPLICATION_WINDOW_MS,
      queryKey: sessionsKeys.list(userId),
      queryFn: async () => {
        const { listAuthSessions } = await import("@/lib/auth-client");
        const result = await listAuthSessions();

        if (result.error) {
          throw toAuthClientError(result.error);
        }

        return result.data;
      },
    }),
    { resources: [RESOURCE_TYPE.USER], scope: { type: "user", userId } },
  );

const LINKED_ACCOUNTS_STALE_TIME_MS = 5 * 60 * 1000;

/** The account's linked sign-in methods; a write to the account refreshes them. */
export const linkedAccountsOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["auth", "accounts", userId] as const,
      queryFn: async () => {
        const { authClient } = await import("@/lib/auth-client");
        const { data, error } = await authClient.listAccounts();
        if (error) {
          throw toAuthClientError(error);
        }
        return data;
      },
      staleTime: LINKED_ACCOUNTS_STALE_TIME_MS,
    }),
    { resources: [RESOURCE_TYPE.USER], scope: { type: "user", userId } },
  );

/**
 * How SSO shapes the account's sign-in: its SSO identities with the
 * organization that manages each, and the organizations that admit only their
 * own SSO sign-in.
 */
export const accountSsoSignInOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["me", "sso-sign-in", userId] as const,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.me["sso-sign-in"].get({ fetch: { signal } }),
        ),
      staleTime: LINKED_ACCOUNTS_STALE_TIME_MS,
    }),
    { resources: [RESOURCE_TYPE.USER], scope: { type: "user", userId } },
  );

/**
 * Whether the active organization asks this account to set up two-factor
 * before anything else. Keyed by organization: switching organizations
 * reads the new one's requirement.
 */
/** Every organization's requirement for the account, or one's. */
export const twoFactorRequirementKeys = {
  all: () => ["two-factor-requirement"] as const,
  of: (userId: string, organizationId: string) =>
    [...twoFactorRequirementKeys.all(), userId, organizationId] as const,
};

export const twoFactorRequirementOptions = ({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: twoFactorRequirementKeys.of(userId, organizationId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.me["two-factor-requirement"].get({ fetch: { signal } }),
        ),
      // The signed-in frame waits on it before rendering: fail fast.
      retry: BOOT_QUERY_RETRY,
    }),
    { resources: [RESOURCE_TYPE.USER], scope: { type: "user", userId } },
  );

export const pendingDeletionTasksOptions = (userId: string) =>
  queryOptions({
    queryKey: ["me", "delete", "pending-tasks", userId] as const,
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.me.delete["pending-tasks"].get({ fetch: { signal } }),
      ),
  });
