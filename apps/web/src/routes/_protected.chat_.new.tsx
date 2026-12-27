import { useRef } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import {
  newChatSearch,
  resolveChatLink,
} from "@/features/chat/lib/chat-skill-link";
import { setThreadActiveSkill } from "@/features/chat/thread-active-skill-store";
import { api } from "@/lib/api";
import { chatThreadRoute, createChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { chatUnavailableSkillsOptions } from "@/lib/knowledge/queries";
import { pageTitle } from "@/lib/page-title";
import { toSafeId } from "@/lib/safe-id";
import { redirectRouteComponent } from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";

// Keep the redirect outside the /chat layout (`chat_` segment): it needs no
// composer or availability feedback before opening the new thread route.
// While it runs it shows the new thread's pending view.
export const Route = createFileRoute("/_protected/chat_/new")({
  staticData: { presentation: routePresentation({ type: "inherit" }) },
  validateSearch: newChatSearch,
  loaderDeps: ({ search }) => ({ skill: search.skill, matter: search.matter }),
  // A repeated link must check today's permissions before the redirect.
  preloadStaleTime: 0,
  gcTime: 0,
  loader: {
    staleReloadMode: "blocking",
    handler: async ({ context, deps, abortController }) => {
      if (deps.skill === undefined && deps.matter === undefined) {
        return null;
      }
      const { user, queryClient } = context;
      const selection = await resolveChatLink(deps, async (workspaceId) => {
        const matter =
          workspaceId === null
            ? {}
            : { workspaceId: toSafeId<"workspace">(workspaceId) };
        const { skills } = unwrapApiResponse(
          await api.ai["email-skills"].get({
            query: { ...matter, purpose: "chat" },
            fetch: { signal: abortController.signal },
          }),
        );
        const { unavailable, unavailableHere } = await queryClient.query({
          ...chatUnavailableSkillsOptions(user.activeOrganizationId, user.id, {
            ...matter,
            anonymized: false,
            browserExtension: false,
            webSearch: false,
          }),
          staleTime: 0,
        });
        return { skills, unavailable, unavailableHere };
      });
      return {
        selection,
        organizationId: user.activeOrganizationId,
        userId: user.id,
      };
    },
  },
  head: () => ({
    meta: [{ title: pageTitle("navigation.chat") }],
  }),
  component: redirectRouteComponent({
    navigator: NewChatNavigator,
    to: "/chat/$threadId",
  }),
});

// Redirect from a mounted component instead of throwing from
// beforeLoad: a redirect thrown while the client-side router is
// still booting can escape as an uncaught error while `_protected`
// (ssr: false, null pendingComponent) shows nothing, leaving cold
// direct loads of /chat/new on a blank page.
function NewChatNavigator() {
  const link = Route.useLoaderData();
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
    const threadId = createChatThreadId();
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
