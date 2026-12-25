import { useExternalSyncEffect } from "@stll/ui/effects";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

type DocumentPanelFacetProps = {
  fieldId: string;
  /** The `panel` of the page's address. */
  panel: "versions" | undefined;
};

/**
 * Shows the panel the address names in the document's inspector tab, on a page
 * already open too. Render it after what opens the tab.
 */
export const DocumentPanelFacet = ({
  fieldId,
  panel,
}: DocumentPanelFacetProps) => {
  const setFileFacet = useInspectorTabsStore((s) => s.setFileFacet);
  useExternalSyncEffect(() => {
    if (panel !== undefined) {
      setFileFacet(fieldId, panel);
    }
  }, [fieldId, panel, setFileFacet]);

  return null;
};
