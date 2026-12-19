import { useWindowDimensions, View } from "react-native";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { ChevronDownIcon, ChevronUpIcon } from "@/icons.gen";
import type { LucideIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

export const TaskFieldRow = ({
  disabled,
  expanded,
  icon: Icon,
  label,
  loading = false,
  onPress,
  value,
}: {
  disabled: boolean;
  expanded?: boolean;
  icon: LucideIcon;
  label: string;
  loading?: boolean;
  onPress: () => void;
  value: string;
}) => {
  const ui = useUiColors();
  const { fontScale, width } = useWindowDimensions();
  const stacked = width / fontScale < 340;
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;
  return (
    <Button
      accessibilityLabel={label}
      accessibilityState={expanded === undefined ? {} : { expanded }}
      accessibilityValue={{ text: value }}
      className="min-h-12 items-center px-3"
      disabled={disabled}
      loading={loading}
      onPress={onPress}
      size="row"
      variant="ghost"
    >
      <View className="flex-1 flex-row items-center gap-3">
        {loading ? null : <Icon color={ui.mutedForeground} size={19} />}
        <View
          className={
            stacked
              ? "flex-1 gap-1"
              : "flex-1 flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1"
          }
        >
          <Text variant="rowTitle">{label}</Text>
          <Text className="text-muted-foreground shrink">{value}</Text>
        </View>
        {disabled ? null : <Chevron color={ui.mutedForeground} size={16} />}
      </View>
    </Button>
  );
};
