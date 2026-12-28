import { useState } from "react";

import * as Updates from "expo-updates";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { RefreshCwIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

/**
 * Surfaces a quiet restart card in Settings and More whenever `expo-updates`
 * has downloaded a newer JS bundle in the background, so the person can apply
 * it with one tap instead of waiting for a manual force-quit.
 */
export const AppUpdateBanner = () => {
  const t = useTranslations("updates");
  const ui = useUiColors();
  const { isUpdatePending } = Updates.useUpdates();
  const [reloading, setReloading] = useState(false);

  if (!isUpdatePending) {
    return null;
  }

  return (
    <View className="border-border bg-background flex-row items-center gap-3 rounded-xl border px-4 py-3">
      <RefreshCwIcon color={ui.info} size={18} />
      <Text className="flex-1" variant="rowTitle">
        {t("ready")}
      </Text>
      <Button
        disabled={reloading}
        loading={reloading}
        onPress={() => {
          setReloading(true);
          void Updates.reloadAsync().catch(() => {
            setReloading(false);
          });
        }}
        size="sm"
        variant="default"
      >
        {t("restart")}
      </Button>
    </View>
  );
};
