import { createFileRoute } from "@tanstack/react-router";

import { mcpConnectorsOptions } from "@/lib/knowledge/queries";
import { ensureRouteQueryData } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationToolsPage } from "./-organization.tools.page";
import { ToolsPending } from "./-organization.tools.pending";

export const Route = createFileRoute("/_protected/settings/organization/tools")(
  {
    staticData: {
      presentation: settingsPresentation("/settings/organization/tools"),
    },
    loader: async ({ context }) => {
      await ensureRouteQueryData(
        context.queryClient,
        mcpConnectorsOptions(context.user.activeOrganizationId),
      );
    },
    head: () => ({
      meta: [{ title: settingsPageTitle("/settings/organization/tools") }],
    }),
    component: OrganizationToolsPage,
    pendingComponent: ToolsPending,
  },
);
