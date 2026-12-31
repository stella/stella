import { useState } from "react";

import { StyleSheet, useColorScheme, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useIsMounted } from "@stll/ui/effects";
import { Sheet } from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { FileName } from "@/components/file-name";
import { type OpenedFile, readOpenedFile } from "@/native/document-files";
import { readPdfEngine } from "@/native/pdf-engine";
import {
  type ChatDraftDocument,
  draftTitleFallback,
} from "@/state/chat-documents";

import { DocumentView } from "./document-view";
import { useDocumentFind } from "./find-bar";
import { FIT_ZOOM } from "./zoom";

const UNANSWERED = new Promise<never>(() => {
  // A removed web view can no longer receive a reply.
});
const IGNORED = () => undefined;
const NO_BYTES = async () => await Promise.resolve("");
const NOT_SAVED = async () => await Promise.resolve(false);

export type DeliveredPages = {
  type: "file";
  fileName: string;
  kind: "pdf" | "docx";
  opened: OpenedFile;
};

export const DeliveredReader = ({
  source,
  onClose,
}: {
  source: DeliveredPages | null;
  onClose: () => void;
}) =>
  source === null ? null : (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <ReadOnlyPages source={source} onClose={onClose} />
    </Sheet>
  );

export const ReadOnlyPages = ({
  source,
  onClose,
}: {
  source: { type: "draft"; draft: ChatDraftDocument } | DeliveredPages;
  onClose: () => void;
}) => {
  const t = useTranslations("chat");
  const document = useTranslations("document");
  const mounted = useIsMounted();
  const fileName =
    source.type === "draft" ? source.draft.fileName : source.fileName;
  const locale = useLocale();
  const scheme = useColorScheme();
  const insets = useSafeAreaInsets();
  const search = useDocumentFind();
  const [failed, setFailed] = useState(false);

  return (
    <View className="bg-background" style={styles.fill}>
      <View className="border-border flex-row items-center gap-2 border-b px-4 py-3">
        <View className="flex-1">
          <FileName name={fileName} variant="rowTitle" />
        </View>
        {failed ? null : search.button}
        <Button onPress={onClose} size="sm" variant="ghost">
          {t("documentClose")}
        </Button>
      </View>
      {failed ? null : search.bar}
      {failed ? (
        <View className="p-4">
          <Text variant="error">
            {source.type === "draft"
              ? t("documentFailed")
              : document("unrendered")}
          </Text>
        </View>
      ) : (
        <DocumentView
          find={search.find}
          onFound={search.onFound}
          appearance={scheme === "dark" ? "dark" : "light"}
          clearance={insets.bottom}
          dom={{ style: styles.fill }}
          {...(source.type === "draft"
            ? ({
                draftSource: source.draft.source,
                draftTitle: draftTitleFallback(source.draft.name),
                kind: "docx",
                size: 0,
                readChunk: NO_BYTES,
              } as const)
            : {
                kind: source.kind,
                size: source.opened.size,
                readEngine: readPdfEngine,
                readChunk: async (offset: number, length: number) => {
                  const bytes = await readOpenedFile(
                    source.opened,
                    offset,
                    length,
                  );
                  return mounted() ? bytes : await UNANSWERED;
                },
              })}
          mode="viewing"
          fileName={fileName}
          locale={locale}
          onEditDirty={IGNORED}
          onEditSaved={NOT_SAVED}
          onFailed={() => {
            setFailed(true);
          }}
          onReady={IGNORED}
          saveRequest={0}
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
