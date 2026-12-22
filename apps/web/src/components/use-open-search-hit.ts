import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { openEntityInInspector } from "@/components/chat/entity-open";
import {
  getCaseLawHitRoute,
  getChatHitRoute,
  getEntityHitLocation,
  getEntityLocation,
  resolveEntityDocumentRoute,
} from "@/components/search-dialog.logic";
import type { EntityLocation } from "@/components/search-dialog.logic";
import type { GlobalSearchHit } from "@/lib/api-contract";
import { FILE_OPEN_TARGET, resolveFileOpenTarget } from "@/lib/file-open.logic";
import { isPublicLawEnabled } from "@/lib/public-law-launch";
import { recentFilePreviewFieldOptions } from "@/lib/search";
import {
  isSearchRecentsScopeCurrent,
  recordRecentFile,
} from "@/lib/search-recents";
import type {
  RecentFileWithIdentity,
  SearchRecentsScope,
} from "@/lib/search-recents";
import { navigateToWorkspaceReveal } from "@/lib/workspaces/reveal-navigation";
import {
  getCurrentWorkspaceDocument,
  useCurrentWorkspaceView,
} from "@/lib/workspaces/use-workspace-view-params";

type RecentFileFieldInput = {
  entityId: string;
  fileFieldId: string | null;
  filePropertyId: string | null;
  mimeType: string | null;
  workspaceId: string;
};

type OpenSearchHitOptions = {
  scope: SearchRecentsScope;
  /** Receives the recent-files list after an opened file joins it. */
  onRecentFiles: (files: RecentFileWithIdentity[]) => void;
  openEntityLocation: ReturnType<typeof useOpenEntityLocation>;
  resolveCurrentFileFieldId: (
    hit: RecentFileFieldInput,
  ) => Promise<string | null>;
};

type InspectorFile = {
  entityId: string;
  label: string;
  location: EntityLocation;
  workspaceId: string;
};

export const useOpenEntityLocation = (scope: SearchRecentsScope) => {
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();

  return async (location: EntityLocation): Promise<"opened" | "superseded"> => {
    if (!isSearchRecentsScopeCurrent(scope)) {
      return "superseded";
    }
    if (location.type === "matter") {
      await navigate({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: location.workspaceId },
      });
      return "opened";
    }
    return await navigateToWorkspaceReveal({
      entityId: location.entityId,
      fallbackFolderId: location.fallbackFolderId,
      navigate: async (options) => {
        if (!isSearchRecentsScopeCurrent(scope)) {
          return;
        }
        await navigate(options);
      },
      queryClient,
      router,
      targetWorkspaceId: location.workspaceId,
    });
  };
};

export const useResolveRecentFileField = (scope: SearchRecentsScope) => {
  const queryClient = useQueryClient();
  return async (hit: RecentFileFieldInput): Promise<string | null> =>
    await queryClient.query(
      recentFilePreviewFieldOptions({
        entityId: hit.entityId,
        fileFieldId: hit.fileFieldId,
        filePropertyId: hit.filePropertyId,
        mimeType: hit.mimeType,
        organizationId: scope.organizationId,
        userId: scope.userId,
        workspaceId: hit.workspaceId,
      }),
    );
};

/**
 * Opens a global search hit where it lives, for every surface that lists
 * hits (the search dialog, a collection's search miss), so a hit opens the
 * same way wherever the reader found it.
 */
export const useOpenSearchHit = ({
  scope,
  onRecentFiles,
  openEntityLocation,
  resolveCurrentFileFieldId,
}: OpenSearchHitOptions) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const router = useRouter();
  const currentView = useCurrentWorkspaceView();

  // Formats without a mime-only full-screen viewer (emails, markdown,
  // anything unknown) open inside their matter: reveal the entity in the
  // file tree, then hand it to the inspector, which resolves the right file
  // facet (email HTML viewer, markdown, metadata plus download as the
  // floor).
  const openFileInWorkspaceInspector = async ({
    entityId,
    label,
    location,
    workspaceId,
  }: InspectorFile) => {
    const outcome = await openEntityLocation(location);
    if (outcome === "superseded" || !isSearchRecentsScopeCurrent(scope)) {
      return;
    }
    await openEntityInInspector({
      documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
      entityId,
      label,
      workspaceId,
    });
  };

  const openHit = async (hit: GlobalSearchHit): Promise<void> => {
    switch (hit.type) {
      case "contact":
        await navigate({
          to: "/contacts/$contactId",
          params: { contactId: hit.contactId },
        });
        return;
      case "case-law":
        if (!isPublicLawEnabled()) {
          stellaToast.add({ title: t("common.comingSoon"), type: "neutral" });
          return;
        }
        await navigate(getCaseLawHitRoute(hit));
        return;
      case "matter":
        await navigate({
          to: "/workspaces/$workspaceId",
          params: { workspaceId: hit.workspaceId },
        });
        return;
      case "chat":
        await navigate(getChatHitRoute(hit));
        return;
      case "document": {
        const label = hit.title || hit.id;
        if (
          resolveFileOpenTarget(hit.mimeType) ===
          FILE_OPEN_TARGET.workspaceInspector
        ) {
          onRecentFiles(
            recordRecentFile(
              {
                entityId: hit.entityId,
                fileFieldId: hit.fileFieldId,
                filePropertyId: hit.filePropertyId,
                mimeType: hit.mimeType,
                title: label,
                workspaceId: hit.workspaceId,
                workspaceName: hit.workspaceName,
                updatedAt: hit.updatedAt,
              },
              scope,
            ),
          );
          await openFileInWorkspaceInspector({
            entityId: hit.entityId,
            label,
            location: getEntityHitLocation(hit),
            workspaceId: hit.workspaceId,
          });
          return;
        }
        const { fileFieldId, route } = await resolveEntityDocumentRoute({
          currentView,
          hit,
          resolveCurrentFileFieldId: async () =>
            await resolveCurrentFileFieldId(hit),
        });
        if (!isSearchRecentsScopeCurrent(scope)) {
          return;
        }
        onRecentFiles(
          recordRecentFile(
            {
              entityId: hit.entityId,
              fileFieldId,
              filePropertyId: hit.filePropertyId,
              mimeType: hit.mimeType,
              title: label,
              workspaceId: hit.workspaceId,
              workspaceName: hit.workspaceName,
              updatedAt: hit.updatedAt,
            },
            scope,
          ),
        );
        if (fileFieldId === null) {
          await openEntityLocation(getEntityHitLocation(hit));
          return;
        }
        await navigate(route);
        return;
      }
      case "folder":
      case "task":
      case "message":
      case "link": {
        // These open where they sit in the tree.
        const location = getEntityLocation(hit);
        if (location) {
          await openEntityLocation(location);
        }
        return;
      }
      default:
        hit satisfies never;
        return panic("Unhandled search hit type");
    }
  };

  return { openHit, openFileInWorkspaceInspector };
};
