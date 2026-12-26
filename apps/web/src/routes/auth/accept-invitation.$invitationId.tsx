import { createFileRoute, redirect } from "@tanstack/react-router";

import { returnPathOf } from "@/lib/redirect";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

import { InvitationPage } from "./-accept-invitation.page";
import { InvitationPending } from "./-accept-invitation.pending";
import {
  isInNoOrganization,
  loadInvitationView,
} from "./-invitation-view.logic";

export const Route = createFileRoute("/auth/accept-invitation/$invitationId")({
  staticData: {
    appFrame: APP_FRAME_SCOPE.none,
    pendingText: "request-locale",
  },
  beforeLoad: ({ context, location }) => {
    if (!context.session || !context.user) {
      throw redirect({
        to: "/auth",
        search: { redirectTo: returnPathOf(location) },
        replace: true,
      });
    }
    return {
      signedInEmail: context.user.email,
      signedInName: context.user.name,
    };
  },
  loader: async ({ params }) => {
    const [view, isFirstOrganization] = await Promise.all([
      loadInvitationView(params.invitationId),
      isInNoOrganization(),
    ]);
    return { ...view, isFirstOrganization };
  },
  component: InvitationPage,
  pendingComponent: InvitationPending,
});
