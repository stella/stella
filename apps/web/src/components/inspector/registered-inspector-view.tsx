import { Suspense } from "react";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import type { GenericTab } from "@/components/inspector/inspector-store-types";
import { InspectorTabHeaderPending } from "@/components/inspector/inspector-tab-header-frame";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { getInspectorView } from "@/components/inspector/view-registry";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";

/**
 * A panel whose code is still loading. Its header is the loaded one's frame
 * with a Back that works: on a phone the panel fills the screen, so a blank
 * one could not be left.
 */
export const InspectorPanelPending = () => {
  const activeTab = useInspectorTabsStore((s) =>
    s.tabs.find((tab) => tab.id === s.activeId),
  );
  return (
    <div className="bg-background flex h-full min-w-0 flex-1 flex-col">
      <InspectorTabHeaderPending />
      {activeTab?.type === "pdf" && activeTab.mimeType === DOCX_MIME_TYPE ? (
        <>
          {/* The row of the document's views, which its panel brings. */}
          <div className={cn("shrink-0 border-b", TOOLBAR_ROW_HEIGHT)} />
          <DocxLoadingSheet />
        </>
      ) : (
        <div className="space-y-3 px-4 py-4">
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      )}
    </div>
  );
};

type RegisteredInspectorViewProps = {
  onClose: () => void;
  onMoveToMain: () => void;
  tab: GenericTab;
};

/**
 * Mounts the renderer registered for the tab's kind, and owns the loading
 * view of every kind: while the view's code loads, and while the route that
 * registers it has not loaded (a tab restored or synced from another window).
 */
export const RegisteredInspectorView = ({
  onClose,
  onMoveToMain,
  tab,
}: RegisteredInspectorViewProps) => {
  const registration = getInspectorView(tab.viewType);
  if (registration === undefined) {
    return <InspectorPanelPending />;
  }
  // A component, not a call: the view owns its hooks, so an invalidated query
  // renders the view again instead of waiting for this component's parent.
  const Renderer = registration.render;
  return (
    <Suspense fallback={<InspectorPanelPending />}>
      <Renderer
        onClose={onClose}
        onMoveToMain={onMoveToMain}
        tab={{
          id: tab.id,
          label: tab.label,
          ownerRouteId: tab.ownerRouteId,
          payload: tab.payload,
        }}
      />
    </Suspense>
  );
};
