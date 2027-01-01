import { useColorScheme, useWindowDimensions, View } from "react-native";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

/** Tabs switch panels. Radio buttons change a stored value. Both leave
 * the platform's selection announcement on the control itself. */
export const SettingSegments = <T extends string | number>({
  items,
  selected,
  onSelect,
  role,
  label,
}: {
  items: readonly { value: T; label: string }[];
  selected: T;
  onSelect: (value: T) => void;
  role: "tablist" | "radiogroup";
  label?: string;
}) => {
  const { fontScale } = useWindowDimensions();
  const fill = useColorScheme() === "dark" ? "bg-foreground/15" : "bg-card";
  const tabs = role === "tablist";
  return (
    <View
      accessibilityRole={role}
      accessibilityLabel={label}
      className={
        fontScale > 1.3
          ? "bg-muted gap-1 rounded-xl p-1"
          : "bg-muted flex-row flex-wrap gap-1 rounded-xl p-1"
      }
    >
      {items.map(({ label: name, value }) => {
        const active = selected === value;
        return (
          <Button
            key={value}
            variant="plain"
            accessibilityRole={tabs ? "tab" : "radio"}
            accessibilityState={
              tabs ? { selected: active } : { checked: active }
            }
            className={
              active
                ? `${fill} min-h-11 grow basis-auto items-center justify-center rounded-lg border-0 px-2 py-1`
                : "min-h-11 grow basis-auto items-center justify-center rounded-lg border-0 px-2 py-1"
            }
            onPress={() => onSelect(value)}
          >
            <Text
              className="text-center"
              variant={active ? "label" : "caption"}
            >
              {name}
            </Text>
          </Button>
        );
      })}
    </View>
  );
};
