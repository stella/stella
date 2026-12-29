import { Fragment, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSeparator,
  ComboboxTrigger,
} from "@stll/ui/combobox";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon, ChevronsUpDownIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { SearchFindsRest } from "@/components/search-finds-rest";
import { useLikelyFirst } from "@/hooks/use-likely-first";
import {
  timeZoneCity,
  timeZoneOptions,
  timeZoneTexts,
} from "@/lib/time-zone-picker.logic";
import type {
  TimeZoneFollowOption,
  TimeZoneOption,
} from "@/lib/time-zone-picker.logic";
import { jurisdictionTimeZones } from "@/lib/timezones";

const NO_COUNTRIES: readonly string[] = [];

type TimeZonePickerProps = {
  variant?: "field" | "row";
  id: string;
  label: string;
  value: string;
  onValueChange: (zone: string) => void;
  disabled?: boolean;
  jurisdictionCountries?: readonly string[];
  follow?: TimeZoneFollowOption;
};

export const TimeZonePicker = ({
  id,
  variant = "field",
  label,
  value,
  onValueChange,
  disabled,
  jurisdictionCountries = NO_COUNTRIES,
  follow,
}: TimeZonePickerProps) => {
  const t = useTranslations();
  // Offsets follow the moment the list opens, so a page left open across a
  // clock change shows the current ones.
  const [now, setNow] = useState(() => new Date());
  const [browserZone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const jurisdictionZones = jurisdictionCountries.flatMap(
    jurisdictionTimeZones,
  );
  const items = timeZoneOptions({
    zones: ["UTC", ...Intl.supportedValuesOf("timeZone")],
    browserZone,
    jurisdictionZones,
    selectedZone: value,
    follow,
    now,
  });
  const selected =
    items.find((item) => item.value === value) ??
    panic(`Missing selected time zone ${value}`);

  const prague = t("settings.organization.timeZone.prague");
  const city = (zone: string) => timeZoneCity(zone, prague);
  let summary = selected.label;
  if (follow !== undefined) {
    summary =
      selected.value === follow.value
        ? (follow.trigger ?? selected.label)
        : city(selected.value);
  }
  const { props, query } = useLikelyFirst({
    items,
    keyOf: (item) => item.value,
    likely: [
      ...(follow === undefined ? [] : [follow.value]),
      value,
      browserZone,
      ...jurisdictionZones,
      "UTC",
    ],
    fields:
      follow === undefined
        ? timeZoneTexts
        : (item) => {
            const zone = item.value === follow.value ? follow.zone : item.value;
            return [...timeZoneTexts(item), zone, city(zone)];
          },
  });

  return (
    <Combobox
      {...props}
      disabled={disabled}
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(item, current) => item.value === current.value}
      value={selected}
      onOpenChange={(open) => {
        if (open) {
          setNow(new Date());
        }
      }}
      onValueChange={(item) => {
        if (item !== null) {
          onValueChange(item.value);
        }
      }}
    >
      <ComboboxTrigger
        aria-label={`${label}: ${summary}`}
        id={id}
        variant={follow ? "field" : variant}
        className={cn(
          follow && "w-60 max-sm:w-fit max-sm:max-w-52 max-sm:min-w-0",
        )}
      >
        {follow ? (
          <TruncatedText className="min-w-0 flex-1 max-sm:text-xs">
            {summary}
          </TruncatedText>
        ) : (
          <span className="min-w-0 flex-1 wrap-break-word whitespace-normal">
            {summary}
          </span>
        )}
        {variant === "row" && !follow ? (
          <DirectionalIcon
            icon={ChevronRightIcon}
            className="size-4 shrink-0"
          />
        ) : (
          <ChevronsUpDownIcon className="-me-1" />
        )}
      </ComboboxTrigger>
      <ComboboxPopup>
        <ComboboxInput
          aria-label={t("common.search")}
          placeholder={t("common.search")}
          showTrigger={false}
        />
        <ComboboxList>
          {(item: TimeZoneOption) => (
            <Fragment key={item.value}>
              <ComboboxItem value={item}>
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 wrap-break-word whitespace-normal">
                    {follow &&
                    item.value !== follow.value &&
                    item.value.includes("/") ? (
                      <>
                        {city(item.value)}
                        <bdi className="text-muted-foreground block text-xs">
                          {item.value}
                        </bdi>
                      </>
                    ) : (
                      item.label
                    )}
                  </span>
                  <span className="text-muted-foreground shrink-0 tabular-nums">
                    {item.offset}
                  </span>
                </div>
              </ComboboxItem>
              {item.value === follow?.value && <ComboboxSeparator />}
            </Fragment>
          )}
        </ComboboxList>
        <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
        <SearchFindsRest query={query} rest="timeZones" />
      </ComboboxPopup>
    </Combobox>
  );
};
