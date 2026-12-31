import type { ReactNode } from "react";

import { TabFacetBar } from "@/components/inspector/file-facets";
import type { Facet } from "@/components/inspector/file-facets";
import {
  FACETS,
  FULLVIEW_FACETS,
} from "@/components/inspector/file-tab-panel.logic";
import type { FileTab } from "@/components/inspector/inspector-tabs-store";

type FileTabFullViewProps = {
  facet: Facet;
  /** The non-preview facets, rendered for `facet`. */
  facetContent: ReactNode;
  header: ReactNode;
  isActive: boolean;
  onFacetChange: (facet: Facet) => void;
  /** The route's main pane shows the review, so this tab reads the document. */
  readsDocumentInInspector: boolean;
  tab: FileTab;
  viewer: ReactNode;
};

/**
 * "Expanded" persona: the route already renders the file in its main content
 * (full folio), so the inspector tab drops the file chrome (zoom, file viewer)
 * and shows itself as a metadata panel — same tab state, different rendering.
 */
export const FileTabFullView = ({
  facet,
  facetContent,
  header,
  isActive,
  onFacetChange,
  readsDocumentInInspector,
  tab,
  viewer,
}: FileTabFullViewProps) => {
  if (!isActive) {
    return null;
  }
  return (
    <div className="bg-background flex flex-1 flex-col overflow-hidden">
      {header}
      <TabFacetBar
        isActive={isActive}
        baseFacets={readsDocumentInInspector ? FACETS : FULLVIEW_FACETS}
        entityId={tab.entityId}
        facet={facet}
        fieldId={tab.id}
        fileName={tab.fileName}
        mimeType={tab.mimeType}
        onChange={onFacetChange}
        pulseSeq={tab.facetPulseSeq}
        workspaceId={tab.workspaceId}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        {/* The document itself, when the main pane is showing the review
            instead. Same viewer the sidepeek persona mounts, so the block
            scroll a finding requests lands in it unchanged. */}
        {readsDocumentInInspector && facet === "preview" && (
          <div className="flex min-h-0 min-w-0 flex-1">{viewer}</div>
        )}
        {facetContent}
      </div>
    </div>
  );
};
