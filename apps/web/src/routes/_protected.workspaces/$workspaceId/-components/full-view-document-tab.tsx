import { useMountEffect } from "@stll/ui/effects";
import { useIsMobile } from "@stll/ui/use-mobile";

import type { FileFacet } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { takeOpenedDocument } from "@/components/inspector/opened-document";

type InspectorFileOpenLifecycleProps = {
  entityId: string;
  fieldId: string;
  fileLabel: string;
  mimeType: string;
  pdfFileId: string | null;
  propertyId: string;
  workspaceId: string;
  /** Which facet the tab should open on; the tab's own default otherwise. */
  facet?: FileFacet | undefined;
};

/**
 * Gives the document in full view its tab, and again whenever its file
 * changes. The tab comes forward when the document is opened; a reload or a
 * new file leaves the tab the person chose.
 *
 * On a phone the panel would cover the document it was opened for, so it
 * waits behind the page until the reader asks for it. An address that names
 * a facet asks for the panel.
 */
export const InspectorFileOpenLifecycle = ({
  entityId,
  facet,
  fieldId,
  fileLabel,
  mimeType,
  pdfFileId,
  propertyId,
  workspaceId,
}: InspectorFileOpenLifecycleProps) => {
  const openFileForEntity = useInspectorTabsStore((s) => s.openFileForEntity);
  const setActive = useInspectorTabsStore((s) => s.setActive);
  const setMinimized = useInspectorTabsStore((s) => s.setMinimized);
  const waitsBehindPage = useIsMobile() && facet === undefined;
  useMountEffect(() => {
    const { minimized, tabs } = useInspectorTabsStore.getState();
    const isNewTab = !tabs.some(
      (tab) => tab.type === "pdf" && tab.entityId === entityId,
    );
    openFileForEntity({
      id: fieldId,
      entityId,
      label: fileLabel,
      fileName: fileLabel,
      workspaceId,
      mimeType,
      pdfFileId,
      propertyId,
      metadataLane: "expanded",
      ...(facet === undefined ? {} : { facet }),
    });
    const isOpened = takeOpenedDocument(entityId);
    if (isOpened) {
      setActive(fieldId);
    }
    if (waitsBehindPage) {
      setMinimized(isOpened || isNewTab || minimized);
    }
  });

  return null;
};
