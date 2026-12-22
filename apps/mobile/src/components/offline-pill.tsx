import { useSyncExternalStore } from "react";

import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Text } from "@stll/ui/text";

import { CircleAlertIcon } from "@/icons.gen";
import { isOffline, subscribeConnectivity } from "@/state/connectivity";
import { useUiColors } from "@/theme";

/**
 * Reserve space below the navigator. A window overlay would cover the native
 * bar of a presented sheet, including the keyboard's recording controls.
 */
export const OfflinePill = () => {
  const offline = useSyncExternalStore(
    subscribeConnectivity,
    isOffline,
    isOffline,
  );
  const insets = useSafeAreaInsets();
  const ui = useUiColors();
  const t = useTranslations("network");

  if (!offline) {
    return null;
  }

  return (
    <View
      accessibilityLiveRegion="polite"
      className="bg-card border-border flex-row items-center justify-center gap-2 border-t px-4 pt-2"
      pointerEvents="none"
      style={{ paddingBottom: insets.bottom + 8 }}
    >
      <CircleAlertIcon color={ui.mutedForeground} size={14} />
      <Text className="shrink text-center" variant="caption">
        {t("offline")}
      </Text>
    </View>
  );
};
