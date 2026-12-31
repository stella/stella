import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { Trash2Icon, XIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

// The standalone sheet already has a cross to close it.
export const CancelDictation = ({
  standalone,
  disabled,
  onCancel,
}: {
  standalone: boolean;
  disabled: boolean;
  onCancel: () => void;
}) => {
  const t = useTranslations("chat");
  const ui = useUiColors();
  const Icon = standalone ? Trash2Icon : XIcon;
  return (
    <Button
      accessibilityLabel={
        standalone ? t("dictationDiscard") : t("dictationCancel")
      }
      className={standalone ? "size-9" : ""}
      disabled={disabled}
      icon={<Icon color={ui.foreground} size={18} />}
      onPress={onCancel}
      size="icon-sm"
      variant="ghost"
    />
  );
};
