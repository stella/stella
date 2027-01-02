import { useRouterState } from "@tanstack/react-router";

import type { CountedDocumentPlace } from "@stll/api-contract/document-place";
import { useIsMobile } from "@stll/ui/use-mobile";

import { DOCUMENT_PANE } from "@/components/inspector/document-pane";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

export type ShowInDocument = {
  /** "beside": the document is in view next to the panel. "covered": the panel
   *  has to give way to it first. */
  document: "beside" | "covered";
  show: (place: CountedDocumentPlace) => void;
};

/** Takes the reader of a side panel to a place in the file it is about. */
export const useShowInDocument = ({
  entityId,
  fieldId,
}: {
  entityId: string;
  fieldId: string;
}): ShowInDocument => {
  const isPhone = useIsMobile();
  const isInMainView = useRouterState({
    select: ({ matches }) =>
      matches.some(
        ({ routeId, search }) =>
          routeId === "/_protected/workspaces/$workspaceId/$viewId/document" &&
          search.entity === entityId &&
          search.field === fieldId &&
          search.pane !== DOCUMENT_PANE.review,
      ),
  });
  return {
    document: isInMainView && !isPhone ? "beside" : "covered",
    show: (place) => {
      const tabs = useInspectorTabsStore.getState();
      if (!isInMainView) {
        tabs.setFileFacet(fieldId, "preview");
      } else if (isPhone) {
        tabs.setMinimized(true);
      }
      useInspectorCommandStore
        .getState()
        .requestDocxPlace({ tabId: fieldId, place });
    },
  };
};
