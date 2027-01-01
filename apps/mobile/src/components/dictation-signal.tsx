import { StyleSheet, View } from "react-native";

import { Text } from "@stll/ui/text";

import { DictationMeter } from "@/native/dictation-meter";

export const DictationSignal = ({
  level,
  status,
  warning,
}: {
  level: number | undefined;
  status: string;
  warning: boolean;
}) => (
  <View className="w-full gap-1">
    {level === undefined ? null : <DictationLevel level={level} />}
    <Text
      accessibilityLiveRegion="polite"
      className="text-center"
      variant={warning ? "error" : "caption"}
    >
      {status}
    </Text>
  </View>
);

export const DictationLevel = ({ level }: { level: number }) => (
  <View
    accessibilityElementsHidden
    className="h-[34px] w-full overflow-hidden"
    importantForAccessibility="no-hide-descendants"
  >
    {DictationMeter === null ? (
      <View className="bg-secondary my-auto h-1.5 overflow-hidden rounded-full">
        <View
          className="bg-foreground h-full"
          style={{ width: `${Math.round(level * 100)}%` }}
        />
      </View>
    ) : (
      <DictationMeter level={level} style={StyleSheet.absoluteFill} />
    )}
  </View>
);
