import { useMountEffect } from "@stll/ui/effects";

import {
  leaveFullView,
  showInFullView,
} from "@/components/inspector/full-view-document";
import type { FileFacet } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

/** Mounted once per document in full view, whichever version it shows. */
export const FullViewDocumentLifecycle = ({
  entityId,
}: {
  entityId: string;
}) => {
  useMountEffect(() => () => {
    leaveFullView(entityId);
  });

  return null;
};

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
  useMountEffect(() => {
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
    if (showInFullView(entityId)) {
      setActive(fieldId);
    }
  });

  return null;
};
