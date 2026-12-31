import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";

import { useExternalSyncEffect } from "@stll/ui/effects";

import type { useObservedSessionQueryOwner } from "@/lib/account/use-observed-session-query-owner";
import { useAnalytics } from "@/lib/analytics/provider";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";

export const useInvalidateSession = (source?: "email-code") => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();

  return useMutation({
    mutationFn: async () => {
      await refreshAuthQueries(queryClient, source);
      await router.invalidate();
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useInvalidateSession:failure",
        scope: { type: "handler", handlerId: "useInvalidateSession:failure" },
      });
    },
  });
};

type RouteGuardsFollowSessionOptions = {
  /** Whether the matched routes name a member the session has moved on from. */
  routesAreBehind: boolean;
  sessionOwner: ReturnType<typeof useObservedSessionQueryOwner>;
};

/**
 * Runs the route guards again for each session the matched routes are behind,
 * so the page ends where that session belongs. A person's own switch does this
 * itself; a change that a read found (another tab switched the organization,
 * the membership ended) has nobody else to do it.
 */
export const useRouteGuardsFollowSession = ({
  routesAreBehind,
  sessionOwner,
}: RouteGuardsFollowSessionOptions) => {
  const router = useRouter();
  useExternalSyncEffect(() => {
    if (routesAreBehind) {
      detached(router.invalidate(), "session.run-route-guards");
    }
  }, [router, routesAreBehind, sessionOwner]);
};
