import { useWindowDimensions, View } from "react-native";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { DisclosureIcon } from "@/components/direction-icons";
import { PlusIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

export const DetailFieldRow = ({
  disabled,
  expanded,
  add,
  hint,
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
  label: string;
  loading?: boolean;
  onPress: () => void;
  value: string;
  tone?: "today" | "overdue" | undefined;
}) => {
  const ui = useUiColors();
  const { fontScale, width } = useWindowDimensions();
  const stacked = width / fontScale < 340;
  const colors = {
    overdue: "text-destructive-foreground",
    today: "text-warning-foreground",
  };
  const color = tone ? colors[tone] : "";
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
          <Text
            variant="rowTitle"
            className={stacked ? color : `flex-1 ${color}`}
          >
            {value}
          </Text>
        </View>
        {disabled || loading ? null : icon}
      </View>
    </Button>
  );
};
