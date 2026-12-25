import { useRef } from "react";

import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { stellaToast } from "@stll/ui/toast";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { FileTab } from "@/components/inspector/inspector-tabs-store";
import {
  dropMarkdownDraft,
  keepMarkdownDraft,
  markdownDraft,
  useMarkdownDraft,
} from "@/components/inspector/markdown-drafts";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { filesKeys, textFileOptions } from "@/lib/files/queries";
import { toSafeId } from "@/lib/safe-id";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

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
  const replaceFileFieldId = useInspectorTabsStore((s) => s.replaceFileFieldId);
  const textQuery = useQuery({
    ...textFileOptions({ workspaceId: tab.workspaceId, fieldId: tab.id }),
    enabled: isMarkdownDisplay,
  });
  const text = textQuery.data?.text ?? "";
  const draft = useMarkdownDraft(tab.id) ?? text;
  const isDirty = draft !== text;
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
    // A paused save would lock the text until the connection is back.
    networkMode: "always",
    mutationFn: async ({
      entityId,
      fileName,
      text: nextText,
      workspaceId,
    }: {
      entityId: string;
      fieldId: string;
      fileName: string;
      propertyId?: string | undefined;
      text: string;
      workspaceId: string;
    }) => {
      // This path serializes editor text into a fixed Markdown file; it cannot
      // carry user-supplied DOCX bytes that require attached-template preflight.
      const file = new File([nextText], fileName, { type: MARKDOWN_MIME_TYPE });
      const entitiesApi = api.entities({
        workspaceId: toSafeId<"workspace">(workspaceId),
      });

      const response = await entitiesApi["upload-version"].post({
        entityId: toSafeId<"entity">(entityId),
        file,
      });

      return unwrapApiResponse(response);
    },
    onSuccess: async (response, variables) => {
      const latest = markdownDraft(variables.fieldId);
      dropMarkdownDraft(variables.fieldId);
      replaceFileFieldId(variables.fieldId, {
        id: response.fieldId,
        mimeType: MARKDOWN_MIME_TYPE,
        pdfFileId: null,
        ...(variables.propertyId ? { propertyId: variables.propertyId } : {}),
      });
      const isOpen = useInspectorTabsStore
        .getState()
        .tabs.some(({ id }) => id === response.fieldId);
      if (isOpen && latest !== undefined && latest !== variables.text) {
        // Typed during the upload, over the version just saved.
        keepMarkdownDraft(response.fieldId, latest);
      }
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
    onError: (error) => {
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
