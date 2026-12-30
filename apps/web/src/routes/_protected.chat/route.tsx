import { useState } from "react";

import { createFileRoute, Outlet } from "@tanstack/react-router";

import {
  ChatDictationHandoff,
  DictationHandoff,
} from "@/components/chat/dictation-handoff";
import { pageTitle } from "@/lib/page-title";
import { LeafPendingView } from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";

export const Route = createFileRoute("/_protected/chat")({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "navigation.chat",
      to: "/chat",
    }),
  },
  head: () => ({
    meta: [{ title: pageTitle("navigation.chat") }],
  }),
  component: ChatLayout,
  // A layout: its pending view is the page it leads to.
  pendingComponent: LeafPendingView,
});

function ChatLayout() {
  const [handoff] = useState(() => new DictationHandoff());
  return (
    <div className="flex h-full w-full flex-col items-center overflow-hidden">
      <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col">
        <ChatDictationHandoff value={handoff}>
          <Outlet />
        </ChatDictationHandoff>
      </div>
    </div>
  );
}
