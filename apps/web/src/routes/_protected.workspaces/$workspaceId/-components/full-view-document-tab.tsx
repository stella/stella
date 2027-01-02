import { useRef } from "react";

import { useRouter } from "@tanstack/react-router";

import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { useIsMobile } from "@stll/ui/use-mobile";

import type { FileFacet } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { takeOpenedDocument } from "@/components/inspector/opened-document";
import { getAddressedWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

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
 * a facet asks for the panel, also when the open document's address changes.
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
  const setFileFacet = useInspectorTabsStore((s) => s.setFileFacet);
  const isMobile = useIsMobile();
  const waitsBehindPage = isMobile && facet === undefined;
  const addressedFacet = useRef(facet);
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
  useExternalSyncEffect(() => {
    if (addressedFacet.current === facet) {
      return;
    }
    addressedFacet.current = facet;
    if (isMobile && facet !== undefined) {
      setActive(fieldId);
      setFileFacet(fieldId, facet);
      setMinimized(false);
    }
  }, [facet, fieldId, isMobile, setActive, setFileFacet, setMinimized]);

  return null;
};

type InspectorFieldLifecycleProps = { entityId: string; fieldId: string };

/**
 * Gives the preview back to the document's tab once the page is left. A save
 * on the way out may have moved the tab to a newer field already. A closed
 * tab is no longer offered again: it would come back as the document's.
 */
export const InspectorFieldLifecycle = ({
  entityId,
  fieldId,
}: InspectorFieldLifecycleProps) => {
  const router = useRouter();
  useMountEffect(() => () => {
    const { reviveSuggestion, setFileMetadataLane, tabs } =
      useInspectorTabsStore.getState();
    const isLeft = getAddressedWorkspaceDocument(router)?.entityId !== entityId;
    for (const tab of reviveSuggestion ? [...tabs, reviveSuggestion] : tabs) {
      if (
        tab.type === "pdf" &&
        (tab.id === fieldId || (isLeft && tab.entityId === entityId))
      ) {
        setFileMetadataLane(tab.id, "closed");
      }
    }
  });

  return null;
};
