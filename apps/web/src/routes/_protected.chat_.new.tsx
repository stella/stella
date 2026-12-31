import { useRef } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import { startChatThread } from "@/features/chat/chat-started-here";
import { newChatSearch } from "@/features/chat/lib/chat-skill-link";
import { loadLinkedChat } from "@/features/chat/lib/load-linked-chat";
import {
  holdNewChatDraft,
  openNewChatDraft,
} from "@/features/chat/new-chat-draft";
import { setThreadActiveSkill } from "@/features/chat/thread-active-skill-store";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { chatThreadRoute, getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { pageTitle } from "@/lib/page-title";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";

// Keep the redirect outside the /chat layout (`chat_` segment): it needs no
// composer or availability feedback before opening the new thread route.
// While it runs it shows the new thread's pending view.
export const Route = createFileRoute("/_protected/chat_/new")({
  staticData: {
    redirectTarget: redirectTarget("/chat/$threadId"),
    presentation: routePresentation({ type: "inherit" }),
  },
  validateSearch: newChatSearch,
  beforeLoad: loadLinkedChat,
  head: () => ({
    meta: [{ title: pageTitle("navigation.chat") }],
  }),
  component: redirectRouteComponent({ navigator: NewChatNavigator }),
});

// Redirect from a mounted component instead of throwing from
// beforeLoad: a redirect thrown while the client-side router is
// still booting can escape as an uncaught error while `_protected`
// (ssr: false, null pendingComponent) shows nothing, leaving cold
// direct loads of /chat/new on a blank page.
function NewChatNavigator() {
  const link = Route.useRouteContext({ select: (ctx) => ctx.chatLink });
  const user = Route.useRouteContext({ select: (ctx) => ctx.user });
  const selection =
    link === null ||
    (link.organizationId === user.activeOrganizationId &&
      link.userId === user.id)
      ? link?.selection
      : { type: "unavailable" as const };
  const t = useTranslations("knowledge.agentSkills.create");
  const navigate = useNavigate();
  const didRedirectRef = useRef(false);

  useMountEffect(() => {
    if (didRedirectRef.current) {
      return;
    }

    didRedirectRef.current = true;
    // A link asks for a chat of its own; New chat opens the unsent one.
    const threadId =
      selection === undefined
        ? openNewChatDraft(user.activeOrganizationId).threadId
        : startChatThread();
    if (selection === undefined) {
      holdNewChatDraft(user.activeOrganizationId, threadId);
      // From here on the matters picked on its page are kept with its draft.
      useChatDraftStore
        .getState()
        .holdDraftMatters(getChatThreadKey({ scope: "global", threadId }), []);
    }
    const workspaceId =
      selection?.type === "selected" ? selection.workspaceId : null;
    if (selection?.type === "selected") {
      setThreadActiveSkill(
        workspaceId === null
          ? { scope: "global", threadId }
          : { scope: "workspace", threadId, workspaceId },
        selection.activeSkill,
        user.activeOrganizationId,
      );
    } else if (selection?.type === "unavailable") {
      notifyUserProblem("expected", t("linkedChatUnavailable"));
    }
    detached(
      navigate({
        ...chatThreadRoute({ threadId, workspaceId }),
        replace: true,
      }),
      "chat-new.navigate",
    );
  });

  return null;
}
