import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";

import { isEntityActiveInMainRoute } from "@/components/chat/entity-route-detect";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { EntityVersion } from "@/lib/workspaces/queries/entity-versions";
import {
  getCurrentWorkspaceDocument,
  useWorkspaceViewParams,
} from "@/lib/workspaces/use-workspace-view-params";

type UseShowVersionFileOptions = {
  workspaceId: string;
  entityId: string;
};

type VersionFile = Pick<
  NonNullable<EntityVersion["file"]>,
  "fieldId" | "fileName" | "mimeType" | "propertyId"
>;

type ShowVersionFileOptions = {
  /** Where the side panel alone can show the version: `front` answers a press
   * and ends with the version in sight, whatever the panel showed; `preview`
   * is for a result that arrives later, so the document's tab turns to it but
   * another tab in front stays there; `keep` is for a control in the
   * document's own tab, which stays on what it shows. Beside the document page
   * the panel always keeps what it shows. */
  sidePanel?: "front" | "preview" | "keep";
};

type VersionFileInSight = UseShowVersionFileOptions & { fieldId: string };

/** Whether the person sees this version's file now, on the document's page or
 * in the side panel. */
export const useIsVersionFileInSight = ({
  workspaceId,
  entityId,
  fieldId,
}: VersionFileInSight): boolean => {
  const page = useRouterState({
    select: ({ matches }) => {
      const document = getCurrentWorkspaceDocument(matches);
      if (
        document === undefined ||
        !isEntityActiveInMainRoute({ entityId, workspaceId }, document)
      ) {
        return "elsewhere";
      }
      if (document.fieldId === undefined) {
        return "unnamed";
      }
      return document.fieldId === fieldId ? "shown" : "another-version";
    },
  });
  const inPanel = useInspectorTabsStore(({ activeId, minimized, tabs }) => {
    const tab = tabs.find(({ id }) => id === fieldId && id === activeId);
    if (tab?.type !== "pdf") {
      return false;
    }
    // The address names no version: the document's tab says which one it is.
    if (page === "unnamed") {
      return true;
    }
    return (
      !minimized &&
      (tab.facet ?? "preview") === "preview" &&
      tab.metadataLane !== "expanded"
    );
  });
  return page === "shown" || inPanel;
};

/** Puts another version's file in the place of the one on screen. */
export const useShowVersionFile = ({
  workspaceId,
  entityId,
}: UseShowVersionFileOptions) => {
  const navigate = useNavigate();
  const router = useRouter();
  const viewParams = useWorkspaceViewParams(workspaceId);
  const openFileForEntity = useInspectorTabsStore((s) => s.openFileForEntity);
  const setActive = useInspectorTabsStore((s) => s.setActive);

  return async (
    file: VersionFile,
    { sidePanel = "keep" }: ShowVersionFileOptions = {},
  ) => {
    // On the document's own page the URL follows, so a reload and back/forward
    // keep the version. Anywhere else, another document's page included, the
    // person picked it in the side panel and stays where they are.
    const onDocumentRoute = isEntityActiveInMainRoute(
      { entityId, workspaceId },
      getCurrentWorkspaceDocument(router.state.matches),
    );
    openFileForEntity({
      id: file.fieldId,
      entityId,
      label: file.fileName,
      fileName: file.fileName,
      mimeType: file.mimeType,
      pdfFileId: null,
      propertyId: file.propertyId,
      workspaceId,
      // The main pane shows the file: the panel must not draw it first, or the
      // document would open at the panel's width and move over from there.
      ...(onDocumentRoute ? { metadataLane: "expanded" as const } : {}),
      ...(!onDocumentRoute && sidePanel !== "keep"
        ? { facet: "preview" as const }
        : {}),
    });
    if (!onDocumentRoute && sidePanel === "front") {
      // An open tab of this document stays behind another one until activated.
      setActive(file.fieldId);
    }
    if (onDocumentRoute) {
      // The route stays under whichever view the user opened it from.
      await navigate({
        to: "/workspaces/$workspaceId/$viewId/document",
        params: viewParams,
        replace: true,
        search: (prev) => ({
          ...prev,
          entity: entityId,
          editing: undefined,
          field: file.fieldId,
          pdfPage: undefined,
        }),
      });
    }
  };
};
