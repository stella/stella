import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";

export const KeyboardCaptureButtons = ({
  onCancel,
  onStop,
}: {
  onCancel: () => void;
  onStop: () => void;
}) => {
  const t = useTranslations("keyboard");
  return (
    <DecisionBar
      footer
      main={<Button onPress={onStop}>{t("stop")}</Button>}
      cancel={
        <Button variant="outline" onPress={onCancel}>
          {t("cancel")}
        </Button>
      }
    />
  );
};
