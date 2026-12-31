import { useNavigate, useRouter } from "@tanstack/react-router";

import type { FileFacet } from "@stll/api-contract/inspector-file-facet";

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
  /** What the side panel turns to where it alone shows the version. Beside the
   * document page it keeps what it shows. */
  sidePanelFacet?: FileFacet;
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

  return async (
    file: VersionFile,
    { sidePanelFacet }: ShowVersionFileOptions = {},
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
      ...(onDocumentRoute
        ? { metadataLane: "expanded" as const }
        : { facet: sidePanelFacet }),
    });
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
