/**
 * What the composer floating over a document says while it is empty, and
 * which document it names.
 *
 * One owner, because two bars ask: the live one the chat runtime mounts, and
 * the sign-in offer a visitor without an account gets in its place, which
 * names the same document. Kept out of the overlay's own module so the offer
 * can have the copy without the editor bundle behind it.
 */

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { COMPOSER_TEXT_CLASS } from "@stll/ui/composer";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { activeLegalDocumentRef } from "@/components/ai-suggestions/active-legal-document";
import type { FileViewerWithAIProps } from "@/components/ai-suggestions/file-viewer-with-ai.impl";
import { PromptBarPlaceholderContent } from "@/components/chat/docked-composer";
import { useOlderVersionNumber } from "@/components/inspector/shown-version";

export type FileChatPlaceholderSource = Pick<
  FileViewerWithAIProps,
  "activeDraft" | "activeExternal" | "activeFile" | "activeLegal"
> & {
  docxEditSafety?: FileViewerWithAIProps["docxEditSafety"];
  workspaceId?: FileViewerWithAIProps["workspaceId"] | undefined;
};

type FileChatPlaceholder = {
  /** The editor's own placeholder text, which names the document. */
  placeholder: string | undefined;
  /** The verb half of the empty row, drawn beside the document's name; the
   *  whole row where there is no name beside it. */
  placeholderAction: string | undefined;
  sourceLabel: string | undefined;
};

export const useFileChatPlaceholder = ({
  activeDraft,
  activeExternal,
  activeFile,
  activeLegal,
  docxEditSafety,
  workspaceId,
}: FileChatPlaceholderSource): FileChatPlaceholder => {
  const t = useTranslations();
  const olderVersion = useOlderVersionNumber(
    activeFile?.fileFieldId !== undefined && workspaceId !== undefined
      ? {
          workspaceId,
          entityId: activeFile.entityId,
          fieldId: activeFile.fileFieldId,
        }
      : null,
  );
  if (activeDraft !== undefined) {
    return {
      placeholder: t("chat.editableFilePlaceholder", {
        title: activeDraft.fileName,
      }),
      placeholderAction: t("chat.editableFilePlaceholderAction"),
      sourceLabel: activeDraft.fileName,
    };
  }
  // The chat reads the version on screen, so the field names that version.
  if (activeFile !== undefined && olderVersion !== null) {
    const placeholder = t("chat.sourcePlaceholder", {
      title: t("chat.sourceVersion", { version: olderVersion }),
    });
    return {
      placeholder,
      placeholderAction: placeholder,
      sourceLabel: undefined,
    };
  }
  if (activeFile !== undefined) {
    const canOfferEdit =
      activeFile.editable === true && docxEditSafety !== "unsafe";
    return {
      placeholder: t(
        canOfferEdit
          ? "chat.editableFilePlaceholder"
          : "chat.sourcePlaceholder",
        { title: activeFile.fileName },
      ),
      placeholderAction: t(
        canOfferEdit
          ? "chat.editableFilePlaceholderAction"
          : "chat.sourcePlaceholderAction",
      ),
      sourceLabel: activeFile.fileName,
    };
  }
  if (activeExternal !== undefined) {
    return {
      placeholder: t("chat.sourcePlaceholder", { title: activeExternal.title }),
      placeholderAction: t("chat.sourcePlaceholderAction"),
      sourceLabel: activeExternal.title,
    };
  }
  if (activeLegal !== undefined) {
    const { label } = activeLegalDocumentRef(activeLegal);
    return {
      placeholder: t("chat.sourcePlaceholder", { title: label }),
      placeholderAction: t("chat.sourcePlaceholderAction"),
      sourceLabel: label,
    };
  }
  return {
    placeholder: undefined,
    placeholderAction: undefined,
    sourceLabel: undefined,
  };
};

/**
 * The empty row itself: the verb, then the document it acts on. Returns null
 * where the surface names no document, which is the bar's own empty state.
 */
export const FileChatEmptyPlaceholder = ({
  placeholderAction,
  questionPlaceholder,
  sourceLabel,
}: Pick<FileChatPlaceholder, "placeholderAction" | "sourceLabel"> & {
  /** Asks for the answer instead while a message answers a question. */
  questionPlaceholder?: string | undefined;
}) => {
  if (questionPlaceholder !== undefined) {
    return (
      <PromptBarPlaceholderContent>
        {questionPlaceholder}
      </PromptBarPlaceholderContent>
    );
  }
  if (placeholderAction === undefined) {
    return null;
  }

  return (
    <span
      className={cn(
        "text-foreground-ghost flex min-w-0 items-center gap-1.5",
        COMPOSER_TEXT_CLASS,
      )}
    >
      <span className="shrink-0">{placeholderAction}</span>
      {sourceLabel !== undefined && (
        <TruncatedText
          className="text-foreground-label max-w-64"
          render={<BidiText as="span" />}
        >
          {sourceLabel}
        </TruncatedText>
      )}
    </span>
  );
};
