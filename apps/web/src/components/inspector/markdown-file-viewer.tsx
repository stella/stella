import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";
import { CheckIcon, XIcon } from "@stll/ui/icons";

import type { MarkdownFileDraft } from "@/components/inspector/use-markdown-file-draft";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { detached } from "@/lib/detached";
import { openIsolatedWindow } from "@/lib/open-isolated-window";

type MarkdownFileViewerProps = {
  draft: MarkdownFileDraft;
  readOnly: boolean;
  tabId: string;
};

export const MarkdownFileViewer = ({
  draft: {
    comparedText,
    currentText,
    editorRef,
    isSaving,
    setDraft,
    textQuery,
  },
  readOnly,
  tabId,
}: MarkdownFileViewerProps) => {
  const t = useTranslations();
  if (textQuery.isPending) {
    return (
      <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-6 text-sm">
        {t("common.loading")}
      </div>
    );
  }
  if (textQuery.error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-muted-foreground max-w-sm text-sm">
          {textQuery.error.message || t("errors.actionFailed")}
        </p>
        <Button
          onClick={() => {
            detached(textQuery.refetch(), "file-tab-panel.refetch");
          }}
          size="xs"
          variant="secondary"
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  // Workspace .md edits use the same hybrid editor as skills. Edits feed
  // the draft; the existing Save button uploads a new file version.
  return (
    <div className="contents" data-print-root="">
      <MarkdownHybridEditor
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        baseline={comparedText}
        // The text is unsaved from the first keystroke.
        changeEmission="immediate"
        label={t("markdownEditor.rawLabel")}
        onOpenLink={openIsolatedWindow}
        key={tabId}
        // The editor reads its text only when it mounts, and it mounts again
        // when a folded panel opens: it then continues the kept draft.
        markdown={currentText}
        onMarkdownChange={setDraft}
        readOnly={readOnly || isSaving}
        ref={editorRef}
      />
    </div>
  );
};

/** Cancel and Save for an unsaved Markdown draft; nothing while it is clean. */
export const MarkdownDraftActions = ({
  draft: { discard, isDirty, isSaving, save },
}: {
  draft: MarkdownFileDraft;
}) => {
  const t = useTranslations();
  if (!isDirty) {
    return null;
  }
  return (
    <>
      <Button
        disabled={isSaving}
        disabledReason={t("common.saving")}
        onClick={discard}
        size="xs"
        variant="ghost"
      >
        <XIcon className="size-3.5" />
        {t("common.cancel")}
      </Button>
      <Button
        disabled={isSaving}
        disabledReason={t("common.saving")}
        onClick={save}
        size="xs"
      >
        <CheckIcon className="size-3.5" />
        {t("common.save")}
      </Button>
    </>
  );
};
