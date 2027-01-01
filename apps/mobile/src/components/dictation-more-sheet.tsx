import { useRef } from "react";
import type { ReactNode } from "react";

import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";

import { DocumentMark } from "@stll/ui/document-mark";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { PickerCard, PickerRow } from "@/components/picker-row";
import { FileTextIcon, MessageSquareIcon, UploadIcon } from "@/icons.gen";
import type { DictationFormat } from "@/state/quick-dictation";
import { useUiColors } from "@/theme";

const MARK_SIZE = 20;

type Row = {
  readonly icon: ReactNode;
  readonly label: string;
  readonly onPress: () => void;
};

/** Everywhere else a dictated text can go, each file with its format's mark. */
export const DictationMoreSheet = ({
  onClose,
  onFile,
  onSendToChat,
  onShare,
  open,
}: {
  onClose: () => void;
  onFile: (format: DictationFormat) => void;
  onSendToChat: () => void;
  onShare: () => void;
  open: boolean;
}) => {
  const t = useTranslations("quickDictation");
  const link = useTranslations("link");
  const tabs = useTranslations("tabs");
  const ui = useUiColors();
  // What was chosen waits for the sheet to go: the share sheet or the next
  // screen cannot open over one still closing.
  const chosen = useRef<(() => void) | null>(null);
  const glyph = { color: ui.foreground, size: MARK_SIZE };
  // Android's share sheet takes text only here: no file it could not hand on.
  const files: Row[] = [
    {
      icon: <DocumentMark kind="word" size={MARK_SIZE} />,
      label: t("saveDocx"),
      onPress: () => {
        onFile("docx");
      },
    },
    {
      icon: <DocumentMark kind="markdown" {...glyph} />,
      label: t("exportMarkdown"),
      onPress: () => {
        onFile("md");
      },
    },
    {
      icon: <FileTextIcon {...glyph} />,
      label: t("exportText"),
      onPress: () => {
        onFile("txt");
      },
    },
  ];
  const rows: Row[] = [
    {
      icon: <MessageSquareIcon {...glyph} />,
      label: t("sendToChat"),
      onPress: onSendToChat,
    },
    ...(Platform.OS === "ios" ? files : []),
    { icon: <UploadIcon {...glyph} />, label: link("share"), onPress: onShare },
  ];
  return (
    <Sheet
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
      onOpenChangeComplete={() => {
        const next = chosen.current;
        chosen.current = null;
        next?.();
      }}
      open={open}
    >
      <SheetPopup>
        <SheetHeader>
          <SheetTitle>{tabs("more")}</SheetTitle>
          <SheetClose>{tabs("close")}</SheetClose>
        </SheetHeader>
        <PickerCard>
          {rows.map(({ icon, label, onPress }, index) => (
            <PickerRow
              key={label}
              last={index === rows.length - 1}
              leadingIcon
              onPress={() => {
                chosen.current = onPress;
                onClose();
              }}
            >
              <View className="w-6 items-center">{icon}</View>
              <Text className="flex-1" variant="rowTitle">
                {label}
              </Text>
            </PickerRow>
          ))}
        </PickerCard>
      </SheetPopup>
    </Sheet>
  );
};
