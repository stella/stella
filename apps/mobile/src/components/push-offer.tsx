import { useSyncExternalStore, useTransition } from "react";

import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import type { PhonePushStore } from "@/state/phone-push";

/**
 * What alerts on this phone are for, with the button that opens the system's
 * question. Shows only while the person has not decided.
 */
export const PushOffer = ({
  phonePush,
}: {
  readonly phonePush: PhonePushStore;
}) => {
  const t = useTranslations("notifications.push");
  const phone = useSyncExternalStore(phonePush.subscribe, phonePush.read);
  const [asking, startAsking] = useTransition();
  if (phone !== "undecided") {
    return null;
  }
  return (
    <View className="flex-row flex-wrap items-center justify-end gap-2 pb-2">
      <Text className="grow basis-48" variant="caption">
        {t("offer")}
      </Text>
      <Button
        loading={asking}
        onPress={() => {
          startAsking(async () => {
            await phonePush.turnOn();
          });
        }}
        variant="outline"
      >
        {t("turnOn")}
      </Button>
    </View>
  );
};
