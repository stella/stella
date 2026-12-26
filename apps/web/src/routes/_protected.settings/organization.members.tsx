import { createFileRoute } from "@tanstack/react-router";

import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { loadOrganizationMembers } from "./-organization.members.loader";
import { MembersPage } from "./-organization.members.page";
import { MembersPending } from "./-organization.members.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/members",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/members"),
  },
  loader: async ({ context }) =>
    await loadOrganizationMembers(context.queryClient, context.user),
  component: MembersPage,
  pendingComponent: MembersPending,
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/members") }],
  }),
});
