import { useRouter } from "@tanstack/react-router";

import { useIsMobile } from "@stll/ui/use-mobile";

import type { FileTab } from "@/components/inspector/file-tab";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { type ChatThreadRef, chatThreadRoute } from "@/lib/chat-thread-ref";

const findFileTab = (fieldId: string) =>
  useInspectorTabsStore
    .getState()
    .tabs.filter((tab) => tab.type === "pdf")
    .find((tab) => tab.id === fieldId);

/**
 * Leaves the page that shows the file and returns the file's tab: a save on
 * the way out gives the file a newer field. An older tab kept for its unsaved
 * edits, or another file of the same entity, is never taken for it.
 */
const leaveFollowingFile = async (
  shown: FileTab,
  navigate: () => Promise<void>,
): Promise<FileTab | undefined> => {
  let { id } = shown;
  const stop = useInspectorTabsStore.subscribe(({ tabs }, { tabs: before }) => {
    const sameFile = tabs
      .filter((tab) => tab.type === "pdf")
      .filter(
        (tab) =>
          tab.entityId === shown.entityId &&
          tab.propertyId === shown.propertyId,
      );
    const next =
      sameFile.find((tab) => tab.metadataLane === "expanded") ??
      (sameFile.some((tab) => tab.id === id)
        ? undefined
        : sameFile.find((tab) => !before.some((old) => old.id === tab.id)));
    id = next?.id ?? id;
  });
  try {
    await navigate();
  } finally {
    stop();
  }
  return findFileTab(id);
};

export const useOpenChatInMain = () => {
  const router = useRouter();
  const mobile = useIsMobile();
  const moveToMain = async (thread: ChatThreadRef, previewFieldId?: string) => {
    const route = chatThreadRoute(thread);
    const path = router.buildLocation(route).pathname;
    const shown =
      previewFieldId === undefined ? undefined : findFileTab(previewFieldId);
    const leave = async () => await router.navigate(route);
    let tab: FileTab | undefined;
    if (shown) {
      tab = await leaveFollowingFile(shown, leave);
    } else {
      await leave();
    }
    if (router.state.location.pathname !== path) {
      return false;
    }
    // Full view reserves Preview for the main pane until navigation commits.
    if (tab) {
      const inspector = useInspectorTabsStore.getState();
      inspector.openFile({ ...tab, metadataLane: "closed", facet: "preview" });
      if (mobile) {
        inspector.setMinimized(true);
      }
    }
    return true;
  };
  return { mobile, moveToMain };
};
