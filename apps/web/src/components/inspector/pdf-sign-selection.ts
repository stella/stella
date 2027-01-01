import { useRouter } from "@tanstack/react-router";

import { useInlinePdfTabs } from "@/components/inspector/inline-pdf-tabs";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { PdfSignableFile } from "@/components/inspector/pdf-signing";
import { getAddressedWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

export type PdfSignIdentity = Pick<
  PdfSignableFile,
  "entityId" | "fieldId" | "workspaceId"
>;

/**
 * Whether a file is the one the person has chosen at the moment of the call.
 * Read from where the choice is kept, never from what is rendered: a chosen
 * version can take a while to draw, and signing must not go on for the one
 * before it.
 */
export type IsPdfSelected = (file: PdfSignIdentity) => boolean;

/** On the document page the address keeps the choice. */
export const useIsPdfAddressed = (): IsPdfSelected => {
  const router = useRouter();
  return ({ entityId, fieldId, workspaceId }) => {
    const addressed = getAddressedWorkspaceDocument(router);
    return (
      addressed?.workspaceId === workspaceId &&
      addressed.entityId === entityId &&
      addressed.fieldId === fieldId
    );
  };
};

/**
 * In the inspector the tab in front keeps the choice, also for a list row,
 * which opens its file there to place the stamp. A folded pane still has its
 * tab in front.
 */
export const isPdfInFrontInspectorTab: IsPdfSelected = ({
  entityId,
  fieldId,
  workspaceId,
}) => {
  const { activeId, tabs } = useInspectorTabsStore.getState();
  const sessions = useInlinePdfTabs.getState();
  return tabs.some(
    (tab) =>
      tab.id === activeId &&
      tab.type === "pdf" &&
      (sessions[tab.id]?.receipt?.fieldId ?? tab.id) === fieldId &&
      !sessions[tab.id]?.dirty &&
      tab.entityId === entityId &&
      tab.workspaceId === workspaceId,
  );
};
