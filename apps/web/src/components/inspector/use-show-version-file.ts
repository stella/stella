import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import type { MakeRouteMatchUnion } from "@tanstack/react-router";

import { isEntityActiveInMainRoute } from "@/components/chat/entity-route-detect";
import { DOCUMENT_PANE } from "@/components/inspector/document-pane";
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
   * document's own tab, which stays on what it shows. While the page itself
   * draws the document, the panel always keeps what it shows. */
  sidePanel?: "front" | "preview" | "keep";
};

/** Who draws the document: its own page, the side panel next to the page's
 * review of it, or the side panel next to anything else. */
type DocumentPlace = "page" | "panel-beside-review" | "panel";

const documentPlace = (
  entity: UseShowVersionFileOptions,
  matches: readonly MakeRouteMatchUnion[],
): DocumentPlace => {
  if (
    !isEntityActiveInMainRoute(entity, getCurrentWorkspaceDocument(matches))
  ) {
    return "panel";
  }
  const pane = matches.find(
    (match) =>
      match.routeId === "/_protected/workspaces/$workspaceId/$viewId/document",
  )?.search.pane;
  return pane === DOCUMENT_PANE.review ? "panel-beside-review" : "page";
};

type VersionFileInSight = UseShowVersionFileOptions & { fieldId: string };

/** Whether the person sees this version's file now, on the document's page or
 * in the side panel. */
export const useIsVersionFileInSight = ({
  workspaceId,
  entityId,
  fieldId,
}: VersionFileInSight): boolean => {
  const place = useRouterState({
    select: ({ matches }) => documentPlace({ entityId, workspaceId }, matches),
  });
  const addressedFieldId = useRouterState({
    select: ({ matches }) => getCurrentWorkspaceDocument(matches)?.fieldId,
  });
  const inPanel = useInspectorTabsStore(({ activeId, minimized, tabs }) => {
    const tab = tabs.find(({ id }) => id === fieldId && id === activeId);
    return (
      tab?.type === "pdf" &&
      !minimized &&
      (tab.facet ?? "preview") === "preview" &&
      // Such a tab leaves the document to the page, unless that has the review.
      (tab.metadataLane !== "expanded" || place === "panel-beside-review")
    );
  });
  return (place === "page" && addressedFieldId === fieldId) || inPanel;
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
    const place = documentPlace(
      { entityId, workspaceId },
      router.state.matches,
    );
    const onDocumentRoute = place !== "panel";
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
      ...(place !== "page" && sidePanel !== "keep"
        ? { facet: "preview" as const }
        : {}),
    });
    if (place !== "page" && sidePanel === "front") {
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
