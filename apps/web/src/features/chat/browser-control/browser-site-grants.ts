import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Result, TaggedError } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { api } from "@/lib/api";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type BrowserSiteGrantsKey = {
  activeOrganizationId: string;
  userId: string;
};

/**
 * The websites the user lets chat's browser actions run on without asking,
 * as the API stores them. A card reads them fresh before it answers itself,
 * so a site removed on another device never answers a new card.
 */
export const browserSiteGrantsOptions = ({
  activeOrganizationId,
  userId,
}: BrowserSiteGrantsKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.browserSiteGrants(activeOrganizationId, userId),
      queryFn: async ({ signal }) => {
        const response = await api.chat["browser-site-grants"].get({
          fetch: { signal },
        });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.USER],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );

type BrowserSiteGrantsResponse = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof browserSiteGrantsOptions>["queryFn"]>
  >
>;

export type BrowserSiteGrant = BrowserSiteGrantsResponse["grants"][number];

/** The granted origins, for the approval policy; empty until they load. */
const grantedBrowserOrigins = (
  grants: readonly BrowserSiteGrant[] | undefined,
): ReadonlySet<string> => new Set(grants?.map(({ origin }) => origin));

/**
 * The origins the API holds grants for now. Always its own request, never the
 * cache or a list request already in flight, which may predate a removal: a
 * card answers itself only on what the API says at the moment it answers.
 */
const readGrantedBrowserOrigins = async (): Promise<ReadonlySet<string>> => {
  const response = await api.chat["browser-site-grants"].get();
  return grantedBrowserOrigins(unwrapApiResponse(response).grants);
};

class ApprovalNoLongerActive extends TaggedError("ApprovalNoLongerActive")<{
  message: string;
}> {}

const CREATE_OPERATION = "chat.browser-site-grants.create";

/**
 * The signed-in user's website approvals for a browser card: the cached set
 * that decides whether the card may answer itself, and a fresh read it
 * answers on. Without a signed-in user there are none, and the fresh read is
 * null.
 */
export const useBrowserSiteGrants = (enabled: boolean) => {
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit();
  const user = useMaybeAuthenticatedUser();
  const key =
    user === null
      ? null
      : { activeOrganizationId: user.activeOrganizationId, userId: user.id };
  const grantsQuery = useQuery({
    ...browserSiteGrantsOptions(
      key ?? {
        activeOrganizationId: SIGNED_OUT_QUERY_OWNER,
        userId: SIGNED_OUT_QUERY_OWNER,
      },
    ),
    enabled: enabled && key !== null,
  });
  const grantsView = queryView(grantsQuery);
  useQueryViewError(grantsView, "useBrowserSiteGrants:query");
  return {
    canGrant: key !== null,
    grantedOrigins: grantedBrowserOrigins(
      grantsView.type === "items" ? grantsView.items.grants : undefined,
    ),
    /** The sites allowed now, read past the cache; null when it failed. */
    readFresh: async (): Promise<ReadonlySet<string> | null> => {
      if (key === null) {
        return null;
      }
      const fresh = await Result.tryPromise(readGrantedBrowserOrigins);
      return fresh.isOk() ? fresh.value : null;
    },
    /**
     * Stores a website approval and refreshes every reader of the list. Only
     * the user's own click stores one: an agent cannot allow a website for
     * itself, so the write has no automation capability.
     */
    allow: async (origin: string) => {
      const active = await Result.tryPromise({
        try: async () => {
          const replayed = await submit.run({
            body: { url: origin },
            operation: CREATE_OPERATION,
            send: async (body, request) =>
              await invokeAppOnlyWrite(CREATE_OPERATION, async () => {
                const response = await api.chat["browser-site-grants"].post(
                  body,
                  request,
                );
                unwrapApiResponse(response);
                return response.headers.get("Idempotency-Replayed") === "true";
              }),
          });
          if (key !== null) {
            await queryClient.invalidateQueries({
              queryKey: chatKeys.browserSiteGrants(
                key.activeOrganizationId,
                key.userId,
              ),
            });
          }
          // A receipt predates a possible revocation. Retire that intent, but
          // never silently issue a second grant after the user revoked it.
          return !replayed || (await readGrantedBrowserOrigins()).has(origin);
        },
        catch: (cause) => cause,
      });
      if (active.isErr()) {
        return Result.err(active.error);
      }
      if (!active.value) {
        return Result.err(
          new ApprovalNoLongerActive({
            message: "Website approval is no longer active",
          }),
        );
      }
      return Result.ok();
    },
  };
};

/** Takes back a website approval; like allowing one, only the user does. */
export const deleteBrowserSiteGrant = async (grantId: string) =>
  await invokeAppOnlyWrite("chat.browser-site-grants.delete", async () =>
    unwrapApiResponse(
      await api.chat["browser-site-grants"]({
        grantId: toSafeId<"chatBrowserSiteGrant">(grantId),
      }).delete(),
    ),
  );
