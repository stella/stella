import { useNavigate, useRouter } from "@tanstack/react-router";

import type { FileTab } from "@/components/inspector/file-tab";
import {
  releaseInlinePdfTab,
  useInlinePdfTabs,
} from "@/components/inspector/inline-pdf-tabs";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { detached } from "@/lib/detached";
import { useCurrentWorkspaceView } from "@/lib/workspaces/use-workspace-view-params";
import { resolveWorkspaceViewParams } from "@/lib/workspaces/view-params.logic";

type SettledInlinePdf = {
  /** The tab under the field its edits were published as. */
  tab: FileTab;
  /** Points the inspector tab at that field, once the document opened. */
  adopt: () => void;
};

/**
 * Publishes the edits made in an inspector PDF before the document opens
 * elsewhere. Returns null when they were not saved, or when another tab came
 * to the front meanwhile.
 */
export const settleInlinePdf = async (
  tab: FileTab,
): Promise<SettledInlinePdf | null> => {
  const session = useInlinePdfTabs.getState()[tab.id];
  if (session && !(await session.editorRef.current?.flush())) {
    return null;
  }
  if (useInspectorTabsStore.getState().activeId !== tab.id) {
    return null;
  }
  const receipt = useInlinePdfTabs.getState()[tab.id]?.receipt;
  if (!receipt) {
    return { tab, adopt: () => undefined };
  }
  return {
    tab: { ...tab, id: receipt.fieldId },
    adopt: () => {
      releaseInlinePdfTab(tab.id);
      useInspectorTabsStore
        .getState()
        .replaceFileFieldId(tab.id, receipt.fieldId);
    },
  };
};

type OpenFullViewOptions = { carryEditing: boolean };

/** Moves an inspector file tab into the full document view and back. The
 * document route is opened under the view it was expanded from, so leaving
 * it returns there even without a history entry (a reload or a shared
 * link); with one, leaving is a history back, the same as the browser's. */
export const useFileFullViewNavigation = () => {
  const router = useRouter();
  const navigate = useNavigate();
  const currentView = useCurrentWorkspaceView();

  const resolveOriginView = (tab: FileTab) =>
    resolveWorkspaceViewParams(tab.workspaceId, currentView);

  const openFullView = async (
    tab: FileTab,
    { carryEditing }: OpenFullViewOptions,
  ) => {
    await navigate({
      to: "/workspaces/$workspaceId/$viewId/document",
      params: resolveOriginView(tab),
      search: {
        entity: tab.entityId,
        field: tab.id,
        justification: undefined,
        justificationPage: undefined,
        ...(carryEditing && { editing: true }),
      },
    });
  };

  const leaveFullView = (tab: FileTab) => {
    useInspectorTabsStore.getState().setFileMetadataLane(tab.id, "closed");
    // Full-view file switches replace their entry, so the previous one is
    // the screen the file was expanded from, scroll and selection intact.
    if (router.history.canGoBack()) {
      router.history.back();
      return;
    }
    detached(
      navigate({
        to: "/workspaces/$workspaceId/$viewId",
        params: resolveOriginView(tab),
      }),
      "file-full-view.leave",
    );
  };

  return { leaveFullView, openFullView };
};
