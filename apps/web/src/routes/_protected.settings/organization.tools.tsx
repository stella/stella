import { createFileRoute } from "@tanstack/react-router";

import { mcpConnectorsOptions } from "@/lib/knowledge/queries";
import { pageTitle } from "@/lib/page-title";
import { ensureRouteQueryData } from "@/lib/react-query";
import { routePresentation } from "@/routes/-route-presentation";

import { OrganizationToolsPage } from "./-organization.tools.page";
import { ToolsPending } from "./-organization.tools.pending";

export const Route = createFileRoute("/_protected/settings/organization/tools")(
  {
    staticData: {
      presentation: routePresentation({
        type: "label",
        labelKey: "knowledge.sections.tools.title",
        to: "/settings/organization/tools",
      }),
    },
    loader: async ({ context }) => {
      await ensureRouteQueryData(
        context.queryClient,
        mcpConnectorsOptions(context.user.activeOrganizationId),
      );
    },
    head: () => ({
      meta: [{ title: pageTitle("knowledge.sections.tools.title") }],
    }),
    component: OrganizationToolsPage,
    pendingComponent: ToolsPending,
  },
);
