import { useState } from "react";

import { View } from "react-native";

import { Button } from "./button.native";
import type { DottedDetailContract } from "./dotted-detail.shared";
import { Text } from "./text.native";

/** The explanation expands in place, keeping the label and focus in reach. */
export const DottedDetail = ({
  children,
  detail,
  title,
  trailing,
}: DottedDetailContract & { trailing?: React.ReactNode }) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="shrink">
      <View className="flex-row flex-wrap items-center justify-between gap-x-2">
        <Button
          accessibilityState={{ expanded }}
          className="min-h-11 max-w-full min-w-11 justify-center"
          onPress={() => setExpanded((open) => !open)}
          variant="plain"
        >
          <Text
            variant="rowTitle"
            style={{
              textDecorationLine: "underline",
              textDecorationStyle: "dotted",
            }}
          >
            {children}
          </Text>
        </Button>
        {trailing}
      </View>
      {expanded ? (
        <View className="gap-1 pb-2" accessibilityLiveRegion="polite">
          {title === children ? null : <Text variant="rowTitle">{title}</Text>}
          <Text selectable variant="caption">
            {detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
};
