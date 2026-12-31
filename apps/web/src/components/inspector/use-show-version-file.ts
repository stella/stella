import { useNavigate, useRouter } from "@tanstack/react-router";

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

/** Puts another version's file in the place of the one on screen. */
export const useShowVersionFile = ({
  workspaceId,
  entityId,
}: UseShowVersionFileOptions) => {
  const navigate = useNavigate();
  const router = useRouter();
  const viewParams = useWorkspaceViewParams(workspaceId);
  const openFileForEntity = useInspectorTabsStore((s) => s.openFileForEntity);

  return async (file: VersionFile) => {
    // On the document route the URL follows, so a reload and back/forward keep
    // the version. Anywhere else the person picked it in the side panel and
    // stays where they are.
    const onDocumentRoute =
      getCurrentWorkspaceDocument(router.state.matches)?.workspaceId ===
      workspaceId;
    if (onDocumentRoute) {
      // The route stays under whichever view the user opened it from. It goes
      // first: a tab whose file the page does not show yet draws the document
      // in the side panel, and the document would move from there.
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
    openFileForEntity({
      id: file.fieldId,
      entityId,
      label: file.fileName,
      fileName: file.fileName,
      mimeType: file.mimeType,
      pdfFileId: null,
      propertyId: file.propertyId,
      workspaceId,
    });
  };
};
