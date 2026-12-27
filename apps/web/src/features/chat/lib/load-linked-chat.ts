import { resolveChatLink } from "@/features/chat/lib/chat-skill-link";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

// Check access on each navigation, even after a link was preloaded.
export const loadLinkedChat = async ({
  context,
  search,
  abortController,
  preload,
}: {
  context: { user: { id: string; activeOrganizationId: string } };
  search: Parameters<typeof resolveChatLink>[0];
  abortController: AbortController;
  preload: boolean;
}) => {
  if (preload || (search.skill === undefined && search.matter === undefined)) {
    return { chatLink: null };
  }
  const { user } = context;
  const selection = await resolveChatLink(search, async (workspaceId) => {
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
    return { skills };
  });
  return {
    chatLink: {
      selection,
      organizationId: user.activeOrganizationId,
      userId: user.id,
    },
  };
};
