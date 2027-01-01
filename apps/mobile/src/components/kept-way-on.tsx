import { useRouter } from "expo-router";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import type { WayOn } from "@/components/kept-recording-words";

/**
 * What moves a kept recording on, the main button last: trying it again,
 * another model, or both.
 */
export const KeptWayOn = ({
  disabled = false,
  fill = false,
  onRetry,
  retrying,
  way,
}: {
  disabled?: boolean;
  /** The buttons share the full width, as in the card. */
  fill?: boolean;
  onRetry: () => void;
  retrying: boolean;
  way: WayOn;
}) => {
  const t = useTranslations("chat");
  const router = useRouter();
  const className = fill ? "grow" : "";
  const size = fill ? "lg" : "default";
  return (
    <View
      className={
        fill
          ? "flex-row flex-wrap gap-2"
          : "flex-row flex-wrap items-center justify-end gap-1"
      }
    >
      {way === "retry" ? null : (
        <Button
          className={className}
          onPress={() => {
            router.push("/dictation-settings");
          }}
          size={size}
          variant={way === "model" ? "default" : "outline"}
        >
          {t("dictationChooseModel")}
        </Button>
      )}
      {way === "model" ? null : (
        <Button
          className={className}
          disabled={disabled}
          loading={retrying}
          onPress={onRetry}
          size={size}
        >
          {t("retry")}
        </Button>
      )}
    </View>
  );
};
