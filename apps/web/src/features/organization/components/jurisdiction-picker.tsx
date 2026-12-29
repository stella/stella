import { useState } from "react";

import { useTranslations } from "use-intl";

import { isCountryCode } from "@stll/country-codes";
import type { CountryCode } from "@stll/country-codes";
import { Button } from "@stll/ui/button";
import { CheckIcon, SearchIcon, StarIcon } from "@stll/ui/icons";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@stll/ui/input-group";
import { cn } from "@stll/ui/utils";

import { SearchFindsRest } from "@/components/search-finds-rest";
import { useBrowserRegion } from "@/hooks/use-browser-region";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { likelyCountries } from "@/i18n/likely-countries.logic";
import { likelyFirst } from "@/i18n/likely-first.logic";
import { createCountryOptions, removeJurisdiction } from "@/lib/jurisdictions";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";

const MAX_SELECTED_JURISDICTIONS = 12;

const NO_SUGGESTED_COUNTRY_CODES: readonly CountryCode[] = [];

type JurisdictionPickerProps = {
  selected: readonly PracticeJurisdiction[];
  /** Where the person seems to be, best guess first; the browser's region
   *  where the caller knows nothing better. */
  suggestedCountryCodes?: readonly CountryCode[];
  onChange: (jurisdictions: PracticeJurisdiction[]) => void;
  autoFocus?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  /** `popup`: the popup is the list's box already, so it draws none. */
  surface?: "page" | "popup";
};

export const JurisdictionPicker = ({
  selected,
  suggestedCountryCodes = NO_SUGGESTED_COUNTRY_CODES,
  onChange,
  autoFocus = false,
  disabled = false,
  disabledReason,
  surface = "page",
}: JurisdictionPickerProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const browserRegion = useBrowserRegion();
  const [query, setQuery] = useState("");
  // The rows keep their places while countries are picked from them; the next
  // search or opening sorts them anew.
  const [sortedBy, setSortedBy] = useState(selected);
  const selectedCodes = selected.map(
    (jurisdiction) => jurisdiction.countryCode,
  );
  const selectedSet = new Set(selectedCodes);
  const countries = likelyFirst({
    items: createCountryOptions(locale, format.displayName),
    keyOf: ({ code }) => code,
    likely: [
      ...likelyCountries({
        locale,
        selected: sortedBy,
        suggested:
          suggestedCountryCodes.length === 0 && isCountryCode(browserRegion)
            ? [browserRegion]
            : suggestedCountryCodes,
      }),
      ...selectedCodes,
    ],
    query,
    fields: ({ code, name }) => [name, code],
  });

  const toggleCountry = (countryCode: CountryCode) => {
    if (disabled) {
      return;
    }
    if (selectedSet.has(countryCode)) {
      onChange(removeJurisdiction(selected, countryCode));
      return;
    }

    if (selected.length >= MAX_SELECTED_JURISDICTIONS) {
      return;
    }

    onChange([
      ...selected,
      {
        countryCode,
        isPrimary: selected.length === 0,
      },
    ]);
  };

  const makePrimary = (countryCode: CountryCode, action: HTMLElement) => {
    if (disabled) {
      return;
    }
    // The popup replaces Make main with a label. Keep focus on that country.
    if (surface === "popup") {
      action.parentElement
        ?.querySelector<HTMLButtonElement>("button[aria-pressed]")
        ?.focus();
    }
    onChange(
      selected.map((jurisdiction) => ({
        ...jurisdiction,
        isPrimary: jurisdiction.countryCode === countryCode,
      })),
    );
  };

  return (
    <div className="flex min-h-0 flex-col gap-4">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon className="text-muted-foreground" />
        </InputGroupAddon>
        <InputGroupInput
          aria-label={t("onboarding.jurisdictionSearchLabel")}
          autoFocus={autoFocus}
          onChange={(e) => {
            setQuery(e.target.value);
            setSortedBy(selected);
          }}
          placeholder={t("onboarding.jurisdictionSearchPlaceholder")}
          value={query}
        />
      </InputGroup>

      <div
        className={cn(
          "max-h-[310px] min-h-0 overflow-y-auto",
          surface === "page" && "border-border rounded-lg border",
        )}
      >
        {countries.map((country) => {
          const isSelected = selectedSet.has(country.code);
          const isPrimary = selected.some(
            (jurisdiction) =>
              jurisdiction.countryCode === country.code &&
              jurisdiction.isPrimary,
          );

          const primaryLabel = t("settings.organization.makeMain");
          const current = isPrimary && surface === "popup";
          return (
            <div
              className={cn(
                "border-border/70 flex items-center gap-2 border-b px-2 py-1.5 last:border-b-0",
                isSelected && "bg-accent text-foreground",
              )}
              key={country.code}
            >
              <Button
                aria-pressed={isSelected}
                aria-current={current || undefined}
                className="min-w-0 flex-1"
                disabled={disabled}
                disabledReason={disabledReason}
                onClick={() => toggleCountry(country.code)}
                size="row"
                variant="ghost"
              >
                <span
                  className={cn(
                    "border-border flex size-5 shrink-0 items-center justify-center rounded-full border",
                    isSelected && "bg-primary text-primary-foreground",
                  )}
                >
                  {isSelected && <CheckIcon className="size-3" />}
                </span>
                <span className="min-w-0 flex-1 text-start font-normal text-pretty whitespace-normal">
                  {country.name}
                </span>
                <span className="text-muted-foreground text-xs">
                  {current
                    ? t("settings.organization.mainCountry")
                    : country.code}
                </span>
              </Button>
              {isSelected && !current && selected.length > 1 && (
                // Keep the country in the accessible name when several rows offer the same action.
                <Button
                  aria-label={
                    surface === "popup"
                      ? `${primaryLabel}: ${country.name}`
                      : t("onboarding.jurisdictionMakePrimary", {
                          name: country.name,
                        })
                  }
                  aria-pressed={surface === "page" ? isPrimary : undefined}
                  disabled={disabled}
                  disabledReason={disabledReason}
                  onClick={(event) =>
                    makePrimary(country.code, event.currentTarget)
                  }
                  size={surface === "popup" ? "sm" : "icon-sm"}
                  variant={surface === "popup" || isPrimary ? "ghost" : "muted"}
                >
                  {surface === "popup" ? (
                    primaryLabel
                  ) : (
                    <StarIcon
                      className={cn(
                        "size-4",
                        isPrimary && "text-primary fill-current",
                      )}
                    />
                  )}
                </Button>
              )}
            </div>
          );
        })}
      </div>
      <SearchFindsRest query={query} rest="countries" />
      {countries.length === 0 && (
        <p className="text-muted-foreground px-3 py-2 text-sm" role="status">
          {t("common.noResults")}
        </p>
      )}
    </div>
  );
};
