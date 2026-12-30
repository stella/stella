import type { PropsWithChildren } from "react";
import { use, useState } from "react";

import { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { ListItemContent } from "@stll/ui/list";
import { Text } from "@stll/ui/text";

import { DetailFieldRow } from "@/components/detail-field-row";
import { MatterTile } from "@/components/matter-tile";
import { PickerCard, PickerRow } from "@/components/picker-row";
import { CheckIcon } from "@/icons.gen";
import type { MatterSummary } from "@/state/matters";
import { useUiColors } from "@/theme";

/** The most matters the picker lists at once; a search narrows the rest. */
const MATTERS_SHOWN = 40;

/** Rows straight on the screen, their words on its own edge. */
const InlineRows = ({ children }: PropsWithChildren) => (
  <View className="-mx-3">{children}</View>
);

/**
 * The person's matters to choose one from, narrowed by what is typed, the
 * chosen one marked. With `noneLabel`, a first row chooses no matter.
 */
export const MatterPicker = ({
  inline = false,
  disabled = false,
  matters,
  missing = false,
  noneLabel,
  onSelect,
  selected,
}: {
  matters: Promise<Result<MatterSummary[], unknown>>;
  /** The form was sent without a matter, which it needs. */
  missing?: boolean;
  noneLabel?: string;
  disabled?: boolean;
  inline?: boolean;
  onSelect: (matterId: string | null) => void;
  selected: string | null;
}) => {
  const t = useTranslations("tasks");
  const tEmpty = useTranslations("palette");
  const ui = useUiColors();
  const [search, setSearch] = useState("");
  const result = use(matters);

  if (Result.isError(result)) {
    return <Text variant="error">{t("mattersFailed")}</Text>;
  }
  const matches = createSearchQueryMatcher(search);
  const chosen = result.value.find((item) => item.id === selected);
  const matching = result.value.filter((matter) =>
    [matter.name, matter.reference, matter.client?.displayName].some(matches),
  );
  const filtered = matching
    .filter((matter) => matter.id !== selected)
    .slice(0, chosen ? MATTERS_SHOWN - 1 : MATTERS_SHOWN);
  const shown = chosen ? [chosen, ...filtered] : filtered;

  const Rows = inline ? InlineRows : PickerCard;
  return (
    <View className="gap-2">
      {missing && !inline ? (
        <Text accessibilityLiveRegion="polite" variant="error">
          {t("chooseMatter")}
        </Text>
      ) : null}
      <Input
        accessibilityLabel={t("findMatter")}
        disabled={disabled}
        autoCapitalize="none"
        onChangeText={setSearch}
        placeholder={t("findMatter")}
        value={search}
        type="search"
      />
      {search.trim() !== "" && matching.length === 0 ? (
        <Text variant="caption">
          {tEmpty("noResults", { query: search.trim() })}
        </Text>
      ) : null}
      {noneLabel === undefined && shown.length === 0 ? null : (
        <Rows>
          {noneLabel === undefined ? null : (
            <PickerRow
              disabled={disabled}
              accessibilityRole="radio"
              accessibilityState={{ selected: selected === null }}
              onPress={() => {
                onSelect(null);
              }}
              last={shown.length === 0}
            >
              <View className="flex-1">
                <Text
                  className={inline ? "text-muted-foreground" : ""}
                  variant="rowTitle"
                >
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
              disabled={disabled}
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
        </Rows>
      )}
    </View>
  );
};

export const MatterChoice = ({
  matters,
  missing = false,
  noneLabel,
  label,
  selected,
  expanded,
  onRetry,
  onSelect,
  onPress,
  disabled,
}: {
  matters: Promise<Result<MatterSummary[], unknown>>;
  /** The form was sent without a matter, which it needs. */
  missing?: boolean;
  noneLabel?: string;
  label: string;
  selected: string | null;
  expanded: boolean;
  onRetry: () => void;
  onSelect: (id: string | null) => void;
  onPress: () => void;
  disabled: boolean;
}) => {
  const t = useTranslations("tasks");
  const result = use(matters);
  if (Result.isError(result)) {
    return (
      <View className="gap-2 py-2">
        <Text variant="error">{t("mattersFailed")}</Text>
        <Button disabled={disabled} variant="outline" onPress={onRetry}>
          {t("retry")}
        </Button>
      </View>
    );
  }
  const chosen = result.value.find((m) => m.id === selected);
  return (
    <>
      <DetailFieldRow
        label={label}
        empty={!chosen}
        media={chosen ? <MatterTile matter={chosen} size={22} /> : null}
        value={
          chosen?.name ??
          (selected === null ? noneLabel : undefined) ??
          t("chooseMatter")
        }
        expanded={expanded}
        onPress={onPress}
        disabled={disabled}
        tone={missing ? "missing" : undefined}
      />
      {expanded ? (
        <MatterPicker
          inline
          disabled={disabled}
          {...(noneLabel === undefined ? {} : { noneLabel })}
          matters={matters}
          onSelect={onSelect}
          selected={selected}
        />
      ) : null}
    </>
  );
};
