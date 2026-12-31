import { useRef } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { useMountEffect } from "@stll/ui/effects";

import { startChatThread } from "@/features/chat/chat-started-here";
import { detached } from "@/lib/detached";
import { pageTitle } from "@/lib/page-title";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";

// While it runs it shows the new thread's pending view.
export const Route = createFileRoute(
  "/_protected/chat/workspaces/$workspaceId/new",
)({
  head: () => ({
    meta: [{ title: pageTitle("navigation.chat") }],
  }),
  staticData: {
    redirectTarget: redirectTarget("/chat/workspaces/$workspaceId/$threadId"),
  },
  component: redirectRouteComponent({ navigator: NewWorkspaceChatNavigator }),
});

// Redirect from a mounted component instead of throwing from
// beforeLoad: a redirect thrown while the client-side router is still
// booting can escape as an uncaught error while `_protected`
// (ssr: false, null pendingComponent) shows nothing, leaving cold
// loads on a blank page. Mirrors the global `_protected/chat_/new`.
function NewWorkspaceChatNavigator() {
  const workspaceId = Route.useParams({
    select: (params) => params.workspaceId,
  });
  const navigate = useNavigate();
  const didRedirectRef = useRef(false);

  useMountEffect(() => {
    if (didRedirectRef.current) {
      return;
    }

    didRedirectRef.current = true;
    detached(
      navigate({
        params: { threadId: startChatThread(), workspaceId },
        replace: true,
        to: "/chat/workspaces/$workspaceId/$threadId",
      }),
      "chat-workspace-new.navigate",
    );
  });

  return null;
}
