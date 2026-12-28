import { Platform, useWindowDimensions, View } from "react-native";
import { useLocale } from "use-intl";

import { getUiLocaleDirection } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { DisclosureIcon } from "@/components/direction-icons";
import { PlusIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

// On web a Text node can pick its own direction from the first letter.
// Align the value to the page even when the name uses another script.
export const useDetailTextAlign = (): "start" | "left" | "right" => {
  const direction = getUiLocaleDirection(useLocale());
  if (Platform.OS !== "web") {
    return "start";
  }
  return direction === "rtl" ? "right" : "left";
};

export const DetailFieldRow = ({
  disabled,
  expanded,
  add,
  hint,
  media,
  empty = false,
  label,
  loading = false,
  onPress,
  value,
  tone,
}: {
  disabled: boolean;
  expanded?: boolean;
  add?: boolean;
  hint?: string;
  media?: React.ReactNode;
  empty?: boolean;
  label: string;
  loading?: boolean;
  onPress: () => void;
  value: string;
  tone?: "today" | "overdue" | undefined;
}) => {
  const ui = useUiColors();
  const textAlign = useDetailTextAlign();
  const { fontScale, width } = useWindowDimensions();
  const stacked = width / fontScale < 340;
  const colors = {
    overdue: "text-destructive-foreground",
    today: "text-warning-foreground",
  };
  const baseColor = empty ? "text-muted-foreground" : "";
  const color = tone ? colors[tone] : baseColor;
  const icon =
    add && !expanded ? (
      <PlusIcon color={ui.mutedForeground} size={19} />
    ) : (
      <DisclosureIcon
        open={expanded === true}
        color={ui.mutedForeground}
        size={16}
      />
    );
  return (
    <Button
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={expanded === undefined ? {} : { expanded }}
      accessibilityValue={{ text: value }}
      className="min-h-13 items-center px-0 py-1"
      disabled={disabled}
      loading={loading}
      onPress={onPress}
      size="row"
      variant="ghost"
    >
      <View className="flex-1 flex-row items-center gap-2 py-1">
        <View
          className={
            stacked ? "flex-1 gap-1" : "flex-1 flex-row items-center gap-x-2"
          }
        >
          <Text variant="caption" className={stacked ? "" : "w-22"}>
            {label}
          </Text>
          <View
            className={
              stacked
                ? "flex-row items-center gap-2"
                : "flex-1 flex-row items-center gap-2"
            }
          >
            {media}
            <Text
              variant="rowTitle"
              style={{ textAlign }}
              className={`flex-1 ${color}`}
            >
              {value}
            </Text>
          </View>
        </View>
        {disabled || loading ? null : icon}
      </View>
    </Button>
  );
};
