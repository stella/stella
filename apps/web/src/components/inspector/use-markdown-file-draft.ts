import { useRef } from "react";

import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { stellaToast } from "@stll/ui/toast";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { FileTab } from "@/components/inspector/inspector-tabs-store";
import {
  carryMarkdownDraft,
  dropMarkdownDraft,
  hasMarkdownDraft,
  keepMarkdownDraft,
  markdownDraft,
  useMarkdownDraft,
  useMarkdownDraftBase,
} from "@/components/inspector/markdown-drafts";
import { duringPageWork } from "@/lib/account/page-work";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { isVersionConflict, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { nativeFilePreviewKind } from "@/lib/files/preview-kind";
import { filesKeys, textFileOptions } from "@/lib/files/queries";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

type SaveMarkdownDraftOptions = {
  entityId: string;
  fieldId: string;
  fileName: string;
  propertyId?: string | undefined;
  text: string;
  workspaceId: string;
};

/** Settles the draft over the version just saved from it. */
const settleSavedDraft = (
  draft: SaveMarkdownDraftOptions,
  savedFieldId: string,
) => {
  const { replaceFileFieldId } = useInspectorTabsStore.getState();
  const latest = markdownDraft(draft.fieldId);
  dropMarkdownDraft(draft.fieldId);
  replaceFileFieldId(draft.fieldId, {
    id: savedFieldId,
    mimeType: MARKDOWN_MIME_TYPE,
    pdfFileId: null,
    ...(draft.propertyId ? { propertyId: draft.propertyId } : {}),
  });
  const isOpen = useInspectorTabsStore
    .getState()
    .tabs.some(({ id }) => id === savedFieldId);
  if (isOpen && latest !== undefined && latest !== draft.text) {
    // Typed during the upload, over the version just saved.
    keepMarkdownDraft(savedFieldId, latest);
  }
};

type CarryRefusedDraftOptions = {
  draft: SaveMarkdownDraftOptions;
  queryClient: QueryClient;
};

/**
 * Moves the tab to the file someone else saved and keeps the refused text as
 * a draft over it. The next save then replaces a file its author has seen.
 * The text stays where it is when the newer file has a draft of its own or is
 * no longer Markdown.
 */
const carryRefusedDraft = async ({
  draft,
  queryClient,
}: CarryRefusedDraftOptions): Promise<boolean> => {
  const entity = await Result.tryPromise(
    async () =>
      await readUnlessOffline(
        async () =>
          await queryClient.query({
            ...entityOptions(draft.workspaceId, draft.entityId),
            staleTime: 0,
          }),
      ),
  );
  if (Result.isError(entity)) {
    return false;
  }
  const current = entity.value.fields.findLast(
    (field) =>
      field.propertyId === draft.propertyId && field.content.type === "file",
  );
  const { replaceFileFieldId, tabs } = useInspectorTabsStore.getState();
  if (
    current?.content.type !== "file" ||
    current.id === draft.fieldId ||
    hasMarkdownDraft(current.id) ||
    nativeFilePreviewKind(current.content) !== "markdown" ||
    !tabs.some(({ id }) => id === draft.fieldId)
  ) {
    return false;
  }
  const latest = markdownDraft(draft.fieldId) ?? draft.text;
  // A tab with a draft stays on its file, so the draft leaves it first.
  dropMarkdownDraft(draft.fieldId);
  replaceFileFieldId(draft.fieldId, {
    id: current.id,
    fileName: current.content.fileName,
    label: current.content.fileName,
    mimeType: current.content.mimeType,
    encrypted: current.content.encrypted,
    pdfFileId: current.content.pdfFileId,
    propertyId: current.propertyId,
  });
  carryMarkdownDraft(current.id, latest);
  return true;
};

type UseMarkdownFileDraftOptions = {
  filePropertyId: string | undefined;
  isMarkdownDisplay: boolean;
  tab: FileTab;
};

/**
 * The editable draft of a workspace Markdown file: the server text, the local
 * draft that stands over it, and the save that uploads the draft as a new version.
 */
export const useMarkdownFileDraft = ({
  filePropertyId,
  isMarkdownDisplay,
  tab,
}: UseMarkdownFileDraftOptions) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const editorRef = useRef<MarkdownHybridEditorHandle>(null);
  const textQuery = useQuery({
    ...textFileOptions({ workspaceId: tab.workspaceId, fieldId: tab.id }),
    enabled: isMarkdownDisplay,
  });
  const text = textQuery.data?.text ?? "";
  const draft = useMarkdownDraft(tab.id) ?? text;
  const isDirty = draft !== text;
  // The other person's text, which the carried draft is compared with.
  const comparedText =
    useMarkdownDraftBase(tab.id) === "newer" ? text : undefined;
  const setDraft = (next: string) => {
    if (next === text) {
      dropMarkdownDraft(tab.id);
    } else {
      keepMarkdownDraft(tab.id, next);
    }
  };
  // Keyed by tab: a panel mounted again during the upload sees it too.
  const saveKey = ["markdown-draft-save", tab.id];
  const isSaving = useIsMutating({ mutationKey: saveKey }) > 0;
  const { mutate: saveDraft } = useMutation({
    mutationKey: saveKey,
    // The page has a save under way until the draft is settled too, so nobody
    // is asked about a stored text.
    mutationFn: async (saving: SaveMarkdownDraftOptions) =>
      await duringPageWork("write", async () => {
        // This path serializes editor text into a fixed Markdown file; it cannot
        // carry user-supplied DOCX bytes that require attached-template preflight.
        const file = new File([saving.text], saving.fileName, {
          type: MARKDOWN_MIME_TYPE,
        });
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(saving.workspaceId),
        });
        const response = await entitiesApi["upload-version"].post({
          entityId: toSafeId<"entity">(saving.entityId),
          // The tab stays on the file its draft was begun from.
          expectedFieldId: toSafeId<"field">(saving.fieldId),
          file,
        });
        settleSavedDraft(saving, unwrapApiResponse(response).fieldId);
      }),
    onSuccess: async (_, variables) => {
      stellaToast.add({
        title: t("workspaces.files.versionUploaded"),
        type: "success",
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: filesKeys.all() }),
        invalidateChangedEntities({
          queryClient,
          workspaceId: variables.workspaceId,
          entityIds: [variables.entityId],
        }),
      ]);
    },
    onError: async (error, variables) => {
      if (isVersionConflict(error)) {
        const isCarried = await carryRefusedDraft({
          draft: variables,
          queryClient,
        });
        stellaToast.add({
          title: isCarried
            ? t("workspaces.files.changedMeanwhile")
            : t("workspaces.files.changedElsewhere"),
          type: "warning",
        });
        return;
      }
      analytics.captureError(error, {
        fingerprintKey: "useMarkdownFileDraft:failure",
        scope: { type: "handler", handlerId: "useMarkdownFileDraft:failure" },
      });
      notifyUserError(error, t("workspaces.files.versionUploadFailed"), {
        description: userErrorFromThrown(error, t("errors.actionFailed")),
      });
    },
  });

  const discard = () => {
    if (isSaving) {
      return;
    }
    editorRef.current?.resetMarkdown(text);
    setDraft(text);
  };
  const save = () => {
    if (queryClient.isMutating({ mutationKey: saveKey }) > 0) {
      return;
    }
    const currentTab = useInspectorTabsStore
      .getState()
      .tabs.find(
        (candidate) =>
          candidate.id === tab.id &&
          candidate.type === "pdf" &&
          candidate.workspaceId === tab.workspaceId,
      );
    if (currentTab?.type !== "pdf") {
      panic("Markdown publication requires a mounted file tab");
    }
    saveDraft({
      entityId: tab.entityId,
      fieldId: tab.id,
      fileName: currentTab.fileName,
      propertyId: filePropertyId,
      // A mounted editor is the source of truth (it may hold an edit inside
      // the debounce window). When it is unmounted, e.g. while a failed
      // refetch shows the error state, the retained draft is the source.
      text: editorRef.current?.captureForSave() ?? draft,
      workspaceId: tab.workspaceId,
    });
  };
  const textQueryState = {
    error: textQuery.error,
    isPending: textQuery.isPending,
    refetch: textQuery.refetch,
  };

  return {
    comparedText,
    currentText: draft,
    discard,
    editorRef,
    isDirty,
    isSaving,
    save,
    setDraft,
    textQuery: textQueryState,
  };
};

export type MarkdownFileDraft = ReturnType<typeof useMarkdownFileDraft>;
