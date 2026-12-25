import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

type DocumentPanelFacetProps = {
  fieldId: string;
  /** The `panel` of the page's address. */
  panel: "versions" | undefined;
  /** Takes `panel` out of the address. */
  onShown: () => void;
};

/**
 * Shows the panel the address names in the document's inspector tab. The
 * address asks once: it waits for the tab, and is told when the panel shows,
 * so a panel chosen since stays and the same link asks again.
 */
export const DocumentPanelFacet = ({
  fieldId,
  panel,
  onShown,
}: DocumentPanelFacetProps) => {
  const isTabOpen = useInspectorTabsStore((s) =>
    s.tabs.some((tab) => tab.id === fieldId && tab.type === "pdf"),
  );
  const tellShown = useLatestCallback(onShown);
  useExternalSyncEffect(() => {
    if (panel === undefined || !isTabOpen) {
      return;
    }
    const inspector = useInspectorTabsStore.getState();
    inspector.setActive(fieldId);
    // Opens a minimized inspector, too.
    inspector.setFileFacet(fieldId, panel, { pulse: true });
    tellShown();
  }, [fieldId, isTabOpen, panel, tellShown]);

  return null;
};
