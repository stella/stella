import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

/** The person brought the tab in front to the screen: a chat's composer takes
 *  the caret. */
const requestVisibleComposerFocus = (): void => {
  const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
  const visible = minimized
    ? undefined
    : tabs.find((tab) => tab.id === activeId);
  if (visible?.type === "chat") {
    useInspectorCommandStore.getState().requestComposerFocus(visible.id);
  }
};

/** The person picked a tab, on the rail or in the switcher. */
export const selectInspectorTab = (tabId: string): void => {
  const store = useInspectorTabsStore.getState();
  store.setActive(tabId);
  store.setMinimized(false);
  requestVisibleComposerFocus();
};

/** The person pressed the pane's toggle, or its shortcut. */
export const toggleInspectorPane = (): void => {
  useInspectorTabsStore.getState().toggleMinimized();
  requestVisibleComposerFocus();
};

/** The person reopened the tab the rail offered back. */
export const reopenSuggestedInspectorTab = (): void => {
  useInspectorTabsStore.getState().reviveSuggestedTab();
  requestVisibleComposerFocus();
};
