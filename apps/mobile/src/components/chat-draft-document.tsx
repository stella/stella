import { useState } from "react";

import { panic } from "better-result";
import { StyleSheet, useColorScheme, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocale, useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { Sheet } from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { ChatAttachmentChip } from "@/components/chat-attachment-chip";
import DocumentView from "@/components/document-viewer/document-view.dom";
import { useDocumentFind } from "@/components/document-viewer/find-bar";
import { FIT_ZOOM } from "@/components/document-viewer/zoom";
import {
  type DraftCheckNote,
  draftCheckNoteOf,
} from "@/components/draft-check-note.logic";
import { AlertTriangleIcon, CheckIcon, InfoIcon } from "@/icons.gen";
import type { ChatDraftDocument } from "@/state/chat-documents";
import { draftTitleFallback } from "@/state/chat-documents";
import { useUiColors } from "@/theme";

/** The draft's pages never ask the app for bytes, edit or save. */
const IGNORED = () => undefined;
const NO_BYTES = async () => await Promise.resolve("");
const NOT_SAVED = async () => await Promise.resolve(false);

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
          <DraftPages
            draft={open}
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

const DraftPages = ({
  draft,
  onClose,
}: {
  draft: ChatDraftDocument;
  onClose: () => void;
}) => {
  const t = useTranslations("chat");
  const locale = useLocale();
  const scheme = useColorScheme();
  const insets = useSafeAreaInsets();
  const search = useDocumentFind();
  const [failed, setFailed] = useState(false);

  return (
    <View className="bg-background" style={styles.fill}>
      <View className="border-border flex-row items-center gap-2 border-b px-4 py-3">
        <Text className="flex-1" numberOfLines={1} variant="rowTitle">
          {draft.fileName}
        </Text>
        {failed ? null : search.button}
        <Button onPress={onClose} size="sm" variant="ghost">
          {t("documentClose")}
        </Button>
      </View>
      {failed ? null : search.bar}
      {failed ? (
        <View className="p-4">
          <Text variant="error">{t("documentFailed")}</Text>
        </View>
      ) : (
        <DocumentView
          find={search.find}
          onFound={search.onFound}
          appearance={scheme === "dark" ? "dark" : "light"}
          clearance={insets.bottom}
          dom={{ style: styles.fill }}
          draftSource={draft.source}
          draftTitle={draftTitleFallback(draft.name)}
          mode="viewing"
          fileName={draft.fileName}
          kind="docx"
          locale={locale}
          onEditDirty={IGNORED}
          onEditSaved={NOT_SAVED}
          onFailed={() => {
            setFailed(true);
          }}
          onReady={IGNORED}
          readChunk={NO_BYTES}
          saveRequest={0}
          size={0}
          writeEdit={IGNORED}
          zoom={FIT_ZOOM}
        />
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
