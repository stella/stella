import { createFileRoute } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import { routePresentation } from "@/routes/-route-presentation";

import { loadOrganizationMembers } from "./-organization.members.loader";
import { MembersPage } from "./-organization.members.page";
import { MembersPending } from "./-organization.members.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/members",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "common.members",
      to: "/settings/organization/members",
    }),
  },
  loader: async ({ context }) =>
    await loadOrganizationMembers(context.queryClient, context.user),
  component: MembersPage,
  pendingComponent: MembersPending,
  head: () => ({ meta: [{ title: pageTitle("common.members") }] }),
});
