import { useSyncExternalStore } from "react";

import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Text } from "@stll/ui/text";

import { WindowOverlay } from "@/components/window-overlay";
import { CircleAlertIcon } from "@/icons.gen";
import { isOffline, subscribeConnectivity } from "@/state/connectivity";
import { useUiColors } from "@/theme";

/**
 * Quiet floating status pill shown when an API call could not reach the server
 * (e.g. courthouse basement, train, airplane mode). Clears automatically on the
 * next successful response.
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
    <WindowOverlay>
      <View pointerEvents="none" style={[styles.host, { top: insets.top + 8 }]}>
        <View className="border-border/80 bg-card flex-row items-center gap-2 rounded-full border px-3.5 py-1.5 shadow-sm">
          <CircleAlertIcon color={ui.mutedForeground} size={14} />
          <Text numberOfLines={1} variant="caption">
            {t("offline")}
          </Text>
        </View>
      </View>
    </WindowOverlay>
  );
};

const styles = StyleSheet.create({
  host: {
    alignItems: "center",
    left: 16,
    position: "absolute",
    right: 16,
  },
});
