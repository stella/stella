import { useState } from "react";

import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { COMPOSER_CONTROL_BUTTON_SIZE } from "@stll/ui/composer-tokens";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";

import { PlusIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

export type ComposerAttachMenuProps = {
  /** Opens the system document picker. */
  onAttachFile: () => void;
  /** Opens the document camera; absent where the device has none. */
  onScan: (() => void) | undefined;
  /** Opens the camera to attach a single photo; absent where unavailable. */
  onTakePhoto: (() => void) | undefined;
};

/**
 * The composer's (+) on Android and web: opens a sheet with Attach file and
 * Take a photo when the device has a camera, or opens the document picker
 * directly when only file attachment is available.
 */
export const ComposerAttachMenu = ({
  onAttachFile,
  onTakePhoto,
}: ComposerAttachMenuProps) => {
  const ui = useUiColors();
  const t = useTranslations("chat");
  const tabs = useTranslations("tabs");
  const parts = useTranslations("fileParts");
  const [open, setOpen] = useState(false);

  if (onTakePhoto === undefined) {
    return (
      <Button
        accessibilityLabel={t("attachFile")}
        className="border-border size-9 rounded-full"
        onPress={onAttachFile}
        size={COMPOSER_CONTROL_BUTTON_SIZE}
        variant="secondary"
      >
        <PlusIcon color={ui.secondaryForeground} size={18} />
      </Button>
    );
  }

  return (
    <>
      <Button
        accessibilityLabel={t("composerMenu")}
        className="border-border size-9 rounded-full"
        onPress={() => {
          setOpen(true);
        }}
        size={COMPOSER_CONTROL_BUTTON_SIZE}
        variant="secondary"
      >
        <PlusIcon color={ui.secondaryForeground} size={18} />
      </Button>
      <Sheet onOpenChange={setOpen} open={open}>
        <SheetPopup>
          <SheetHeader>
            <SheetTitle>{parts("attachments")}</SheetTitle>
            <SheetClose>{tabs("close")}</SheetClose>
          </SheetHeader>
          <View className="gap-2">
            <Button
              onPress={() => {
                setOpen(false);
                onAttachFile();
              }}
              variant="outline"
            >
              {t("attachFile")}
            </Button>
            <Button
              onPress={() => {
                setOpen(false);
                onTakePhoto();
              }}
              variant="outline"
            >
              {t("takePhoto")}
            </Button>
          </View>
        </SheetPopup>
      </Sheet>
    </>
  );
};
