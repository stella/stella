import type { ReactNode } from "react";

import { View } from "react-native";
import { useLocale } from "use-intl";

import { MatterIcon } from "@stll/ui/matter-icon";
import { Text } from "@stll/ui/text";

import type { MatterSummary } from "@/state/matters";

const ICON_SIZE = 18;
const TITLE_GAP = 12;

export const MatterRowLabel = ({
  children,
  matter,
  caption: customCaption,
  titleLines = 1,
}: {
  children?: ReactNode;
  matter: MatterSummary;
  caption?: string | null;
  titleLines?: 1 | 2;
}) => {
  const locale = useLocale();
  const caption =
    customCaption === undefined ? matter.client?.displayName : customCaption;
  return (
    <View className="flex-1 gap-0.5">
      <View className="flex-row items-center" style={{ gap: TITLE_GAP }}>
        <MatterIcon
          locale={locale}
          matter={{
            id: matter.id,
            color: matter.color ?? null,
            name: matter.name,
          }}
          size={ICON_SIZE}
        />
        <Text className="flex-1" numberOfLines={titleLines} variant="rowTitle">
          {matter.name}
        </Text>
      </View>
      {caption === null || caption === undefined ? null : (
        <Text
          numberOfLines={1}
          style={{ marginStart: ICON_SIZE + TITLE_GAP }}
          variant="caption"
        >
          {caption}
        </Text>
      )}
      {children}
    </View>
  );
};
