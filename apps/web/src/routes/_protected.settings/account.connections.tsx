import type { QueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { browserSiteGrantsOptions } from "@/features/chat/browser-control/browser-site-grants";
import { browserSiteNotesOptions } from "@/features/chat/browser-control/browser-site-notes";
import { agentPermissionsOptions } from "@/features/chat/chat-agent-permissions";
import { standingToolGrantsOptions } from "@/features/chat/chat-tool-grants";
import { prefetchSharepointAccess } from "@/features/sharepoint/sharepoint-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import {
  mcpConnectionsOptions,
  mcpConnectorsOptions,
} from "@/lib/knowledge/queries";
import { catalogueOptions } from "@/lib/knowledge/queries/catalogue";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { ensureRouteQueryData, readPageWithParts } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";
import { connectedAppsOptions } from "@/routes/_protected.settings/-queries/connections";

import { ConnectionsPage } from "./-account.connections.page";
import { ConnectionsPending } from "./-account.connections.pending";

const reportPrefetchError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "account.connections.loader:prefetch-failure",
    scope: {
      type: "request",
      method: "GET",
      routeTemplate: "/_protected/settings/account/connections",
    },
  });
};

/** What is always allowed. The route keeps hold of the reads while the settings
 *  menu, which looks at the same list, comes and goes. One that fails says so
 *  in the list's own group, beside what the other brought. */
const readAlwaysAllowed = async (
  queryClient: QueryClient,
  owner: { activeOrganizationId: string; userId: string },
) => {
  await ensureRouteQueryData(queryClient, roleOptions);
  if (!cachedRoleGrants(queryClient, { chat: ["create"] })) {
    return;
  }
  const reads = await Promise.allSettled([
    ensureRouteQueryData(queryClient, agentPermissionsOptions(owner)),
    ensureRouteQueryData(queryClient, standingToolGrantsOptions(owner)),
  ]);
  for (const read of reads) {
    if (read.status === "rejected") {
      reportPrefetchError(read.reason);
    }
  }
};

export const Route = createFileRoute(
  "/_protected/settings/account/connections",
)({
  staticData: {
    presentation: settingsPresentation("/settings/account/connections"),
  },
  loader: async ({ context }) => {
    // Prime every query the page suspends on so the fetches run in parallel
    // during navigation instead of one after another on mount.
    const organizationId = context.user.activeOrganizationId;
    prefetchSharepointAccess({
      queryClient: context.queryClient,
      viewer: { organizationId, userId: context.user.id },
      routeTemplate: "/_protected/settings/account/connections",
    });
    const readPage = async () =>
      await Promise.all([
        ensureRouteQueryData(
          context.queryClient,
          connectedAppsOptions(organizationId, context.user.id),
        ),
        ensureRouteQueryData(
          context.queryClient,
          catalogueOptions(organizationId, context.user.id),
        ),
        ensureRouteQueryData(
          context.queryClient,
          mcpConnectionsOptions(organizationId, context.user.id),
        ),
        ensureRouteQueryData(
          context.queryClient,
          mcpConnectorsOptions(organizationId),
        ),
        ensureRouteQueryData(
          context.queryClient,
          browserSiteGrantsOptions({
            activeOrganizationId: organizationId,
            userId: context.user.id,
          }),
        ),
        ensureRouteQueryData(
          context.queryClient,
          browserSiteNotesOptions({
            activeOrganizationId: organizationId,
            userId: context.user.id,
          }),
        ),
      ]);
    // What is always allowed stands above other groups, so it arrives with the
    // page. This is where a permission is taken back: the page opens without
    // the list rather than not at all.
    await readPageWithParts({
      onPartsError: reportPrefetchError,
      page: readPage,
      parts: async () =>
        await readAlwaysAllowed(context.queryClient, {
          activeOrganizationId: organizationId,
          userId: context.user.id,
        }),
    });
  },
  component: ConnectionsPage,
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/account/connections") }],
  }),
  pendingComponent: ConnectionsPending,
});
