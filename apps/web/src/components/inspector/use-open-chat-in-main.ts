import { useRouter } from "@tanstack/react-router";

import { useIsMobile } from "@stll/ui/use-mobile";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { type ChatThreadRef, chatThreadRoute } from "@/lib/chat-thread-ref";

type FilePreview = { fieldId: string; entityId: string };

/** The file's tab, also when a save on the way out gave it a newer field. */
const findFileTab = ({ fieldId, entityId }: FilePreview) => {
  const files = useInspectorTabsStore
    .getState()
    .tabs.filter((tab) => tab.type === "pdf")
    .filter((tab) => tab.entityId === entityId);
  return files.find((tab) => tab.id === fieldId) ?? files.at(0);
};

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
      const tab = findFileTab(preview);
      if (tab) {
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
