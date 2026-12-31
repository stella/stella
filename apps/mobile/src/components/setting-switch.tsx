import type { ComponentProps } from "react";

import { View } from "react-native";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { Switch } from "@stll/ui/switch";
import { Text } from "@stll/ui/text";

import { SettingsLine } from "@/components/picker-row";
import { SettingsLabel } from "@/components/settings-card";

type SettingSwitchProps = Pick<
  ComponentProps<typeof Switch>,
  "checked" | "disabled" | "onCheckedChange"
> & {
  title: string;
  detail?: string | undefined;
  label?: string;
  faded?: boolean;
  last?: boolean;
} & (
    | { variant: "settings"; hint?: string | undefined; detail?: never }
    | { variant: "settings"; hint?: never }
    | { variant?: "default"; hint?: never }
  );

export const SettingSwitch = ({
  title,
  variant,
  hint,
  detail,
  label,
  faded,
  last,
  ...props
}: SettingSwitchProps) => {
  const control = (
    <View className={faded ? "opacity-50" : ""}>
      <Switch accessibilityLabel={label ?? title} {...props} />
    </View>
  );
  if (variant === "settings") {
    return (
      <SettingsLine hasDetail={Boolean(detail)} last={last ?? false}>
        {detail ? (
          <DottedDetail
            size="settings"
            title={title}
            detail={detail}
            trailing={control}
          >
            {title}
          </DottedDetail>
        ) : (
          <>
            <SettingsLabel title={title} hint={hint} />
            {control}
          </>
        )}
      </SettingsLine>
    );
  }
  return (
    <View
      className={
        last
          ? "min-h-14 justify-center py-1"
          : "border-border min-h-14 justify-center border-b py-1"
      }
    >
      {detail ? (
        <DottedDetail title={title} detail={detail} trailing={control}>
          {title}
        </DottedDetail>
      ) : (
        <View className="flex-row items-center gap-3">
          <Text variant="rowTitle" className="flex-1">
            {title}
          </Text>
          {control}
        </View>
      )}
    </View>
  );
};
