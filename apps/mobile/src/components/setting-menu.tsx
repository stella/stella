import { View } from "react-native";

import { DottedDetail } from "@stll/ui/dotted-detail";

import { ChoiceMenu } from "@/components/choice-menu";
import { SettingsLine } from "@/components/picker-row";
import { SettingsLabel } from "@/components/settings-card";

export const SettingMenu = <T extends string>({
  title,
  selected,
  detail,
  onPick,
  rows,
  value,
  last = false,
}: {
  title: string;
  selected: T;
  detail?: string;
  onPick: (value: T) => void;
  rows: readonly { id: T; title: string }[];
  value?: string;
  last?: boolean;
}) => (
  <SettingsLine hasDetail last={last}>
    <SettingsLabel
      title={
        detail ? (
          <DottedDetail size="settings" title={title} detail={detail}>
            {title}
          </DottedDetail>
        ) : (
          title
        )
      }
    />
    <View className="max-w-[50%]">
      <ChoiceMenu
        variant="settings"
        title={title}
        value={selected}
        valueLabel={value}
        onChange={onPick}
        options={rows.map((row) => ({ value: row.id, label: row.title }))}
      />
    </View>
  </SettingsLine>
);
