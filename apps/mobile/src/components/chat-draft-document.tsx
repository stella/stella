import { useState } from "react";

import { panic } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { Sheet } from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { ChatAttachmentChip } from "@/components/chat-attachment-chip";
import { ReadOnlyPages } from "@/components/document-viewer/read-only-pages";
import {
  type DraftCheckNote,
  draftCheckNoteOf,
} from "@/components/draft-check-note.logic";
import { AlertTriangleIcon, CheckIcon, InfoIcon } from "@/icons.gen";
import type { ChatDraftDocument } from "@/state/chat-documents";
import { useUiColors } from "@/theme";

/**
 * The drafts an answer wrote with `create-document`, each a file under the
 * answer. Tapping one lays it out in pages, as the web's draft view shows
 * it, built from the source the answer stored.
 */
export const ChatDraftDocuments = ({
  drafts,
}: {
  drafts: readonly ChatDraftDocument[];
}) => {
  const t = useTranslations("chat");
  const [open, setOpen] = useState<ChatDraftDocument | null>(null);

  if (drafts.length === 0) {
    return null;
  }
  return (
    <View className="flex-row flex-wrap gap-2">
      {drafts.map((draft) => (
        <View className="gap-1" key={draft.toolCallId}>
          <Button
            accessibilityHint={t("documentOpen")}
            onPress={() => {
              setOpen(draft);
            }}
            variant="plain"
          >
            <ChatAttachmentChip
              detail={t("documentReady")}
              mimeType={DOCX_MIME_TYPE}
              name={draft.fileName}
            />
          </Button>
          <DraftCheckLine note={draftCheckNoteOf(draft.verification)} />
        </View>
      ))}
      <Sheet
        onOpenChange={(next) => {
          if (!next) {
            setOpen(null);
          }
        }}
        open={open !== null}
      >
        {open === null ? null : (
          <ReadOnlyPages
            source={{ type: "draft", draft: open }}
            onClose={() => {
              setOpen(null);
            }}
          />
        )}
      </Sheet>
    </View>
  );
};

/** The draft's check result under its chip; nothing when there is none. */
const DraftCheckLine = ({ note }: { note: DraftCheckNote | null }) => {
  const t = useTranslations("chat");
  const ui = useUiColors();
  if (note === null) {
    return null;
  }
  const text =
    note.message === "needsUser"
      ? t("draftCheck.needsUser", { count: note.count })
      : t(`draftCheck.${note.message}`);
  switch (note.tone) {
    case "warning":
      return (
        <View
          accessibilityRole="alert"
          className="max-w-60 flex-row items-center gap-1"
          testID="draft-check-failed"
        >
          <AlertTriangleIcon color={ui.warningForeground} size={14} />
          <Text className="text-warning-foreground shrink" variant="caption">
            {text}
          </Text>
        </View>
      );
    case "quiet":
      return (
        <View className="max-w-60 flex-row items-center gap-1">
          <InfoIcon color={ui.mutedForeground} size={14} />
          <Text className="shrink" variant="caption">
            {text}
          </Text>
        </View>
      );
    case "mark":
      return (
        <View className="max-w-60 flex-row items-center gap-1">
          <CheckIcon color={ui.mutedForeground} size={14} />
          <Text className="shrink" variant="caption">
            {text}
          </Text>
        </View>
      );
    default:
      note satisfies never;
      return panic(`Unhandled draft check note: ${String(note)}`);
  }
};
