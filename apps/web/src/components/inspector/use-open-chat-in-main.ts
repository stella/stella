import { useRouter } from "@tanstack/react-router";

import { useIsMobile } from "@stll/ui/use-mobile";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { type ChatThreadRef, chatThreadRoute } from "@/lib/chat-thread-ref";

type FilePreview = { fieldId: string; entityId: string };

export const useOpenChatInMain = () => {
  const router = useRouter();
  const mobile = useIsMobile();
  const moveToMain = async (thread: ChatThreadRef, preview?: FilePreview) => {
    const route = chatThreadRoute(thread);
    const path = router.buildLocation(route).pathname;
    await router.navigate(route);
    if (router.state.location.pathname !== path) {
      return false;
    }
    // Full view reserves Preview for the main pane until navigation commits.
    if (preview) {
      const inspector = useInspectorTabsStore.getState();
      const tab = inspector.tabs.find((item) => item.id === preview.fieldId);
      if (tab?.type === "pdf" && tab.entityId === preview.entityId) {
        inspector.openFile({
          ...tab,
          metadataLane: "closed",
          facet: "preview",
        });
        if (mobile) {
          inspector.setMinimized(true);
        }
      }
    }
    return true;
  };
  return { mobile, moveToMain };
};
