import { use, useState } from "react";

import { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Input } from "@stll/ui/input";
import { ListItemContent } from "@stll/ui/list";
import { Text } from "@stll/ui/text";

import { MatterTile } from "@/components/matter-tile";
import { PickerRow } from "@/components/picker-row";
import { CheckIcon } from "@/icons.gen";
import type { MatterSummary } from "@/state/matters";
import { useUiColors } from "@/theme";

/** The most matters the picker lists at once; a search narrows the rest. */
const MATTERS_SHOWN = 40;

/**
 * The person's matters to choose one from, narrowed by what is typed, the
 * chosen one marked. With `noneLabel`, a first row chooses no matter.
 */
export const MatterPicker = ({
  matters,
  noneLabel,
  onSelect,
  selected,
}: {
  matters: Promise<Result<MatterSummary[], unknown>>;
  noneLabel?: string;
  onSelect: (matterId: string | null) => void;
  selected: string | null;
}) => {
  const t = useTranslations("tasks");
  const ui = useUiColors();
  const [search, setSearch] = useState("");
  const result = use(matters);

  if (Result.isError(result)) {
    return <Text variant="error">{t("mattersFailed")}</Text>;
  }
  const matches = createSearchQueryMatcher(search);
  const shown = result.value
    .filter(
      (matter) =>
        matter.id === selected ||
        [matter.name, matter.reference, matter.client?.displayName].some(
          matches,
        ),
    )
    .slice(0, MATTERS_SHOWN);

  return (
    <View className="gap-2">
      <Input
        accessibilityLabel={t("findMatter")}
        autoCapitalize="none"
        onChangeText={setSearch}
        placeholder={t("findMatter")}
        value={search}
        type="search"
      />
      <View className="border-border bg-card rounded-xl border px-3">
        {noneLabel === undefined ? null : (
          <PickerRow
            accessibilityRole="radio"
            accessibilityState={{ selected: selected === null }}
            onPress={() => {
              onSelect(null);
            }}
            last={shown.length === 0}
          >
            <View className="flex-1">
              <Text numberOfLines={1} variant="rowTitle">
                {noneLabel}
              </Text>
            </View>
            {selected === null ? (
              <CheckIcon color={ui.foreground} size={18} />
            ) : null}
          </PickerRow>
        )}
        {shown.map((matter, index) => (
          <PickerRow
            accessibilityRole="radio"
            accessibilityState={{ selected: matter.id === selected }}
            key={matter.id}
            onPress={() => {
              onSelect(matter.id);
            }}
            last={index === shown.length - 1}
          >
            <MatterTile matter={matter} />
            <ListItemContent
              description={matter.client?.displayName}
              title={matter.name}
            />
            {matter.id === selected ? (
              <CheckIcon color={ui.foreground} size={18} />
            ) : null}
          </PickerRow>
        ))}
      </View>
    </View>
  );
};
