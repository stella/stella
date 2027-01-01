import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { XIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

export const CancelDictation = ({
  disabled,
  onCancel,
}: {
  disabled: boolean;
  onCancel: () => void;
}) => {
  const t = useTranslations("chat");
  const ui = useUiColors();
  return (
    <Button
      accessibilityLabel={t("dictationCancel")}
      disabled={disabled}
      icon={<XIcon color={ui.foreground} size={18} />}
      onPress={onCancel}
      size="icon-sm"
      variant="ghost"
    />
  );
};
