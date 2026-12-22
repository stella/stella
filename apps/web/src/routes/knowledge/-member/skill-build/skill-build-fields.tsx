import { useId } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { EU_MEMBER_STATES } from "@stll/catalogue";
import { toLanguageCode } from "@stll/locales";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { Label } from "@stll/ui/label";

import { useFormatter } from "@/i18n/formatting-context";
import {
  type LanguagePickerOption,
  languagePickerOptions,
  matchesLanguagePickerOption,
  selectedLanguagePickerOption,
} from "@/i18n/language-picker-options.logic";
import { useMessageLocale } from "@/i18n/message-locale";
import { detached } from "@/lib/detached";
import { countryName } from "@/lib/jurisdictions";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { SkillBuildLoadFailed } from "@/routes/knowledge/-member/skill-build/skill-build-load-failed";
import {
  type SkillCountryOption,
  skillCountryOptions,
} from "@/routes/knowledge/-member/skill-build/skill-build.logic";

type SkillBuildFieldsProps = {
  country: string | null;
  language: string | null;
  onCountryChange: (country: string | null) => void;
  onLanguageChange: (language: string | null) => void;
  organizationId: string;
  userId: string;
};

const matchesCountry = (option: SkillCountryOption, query: string) =>
  createSearchQueryMatcher(query)([option.label, option.code].join(" "));

const primaryFirst = <T extends { isPrimary: boolean }>(
  items: readonly T[],
): T[] => [
  ...items.filter(({ isPrimary }) => isPrimary),
  ...items.filter(({ isPrimary }) => !isPrimary),
];

/** Whose law the skill applies, and the language it is written in. */
export const SkillBuildFields = ({
  country,
  language,
  onCountryChange,
  onLanguageChange,
  organizationId,
  userId,
}: SkillBuildFieldsProps) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  const locale = useMessageLocale();
  const id = useId();

  const settingsView = queryView(
    useQuery(organizationSettingsOptions({ organizationId, userId })),
  );
  useQueryViewError(settingsView, "SkillBuildFields:settings");
  const practiceJurisdictions =
    settingsView.type === "items"
      ? primaryFirst(settingsView.items.practiceJurisdictions)
      : [];

  const countries = skillCountryOptions({
    countryLabel: (code) => countryName(code, format.displayName),
    euLabel: format.displayName("EU", { type: "region" }),
    isEuMember: (code) => EU_MEMBER_STATES.has(code),
    keep: country,
    locale,
    practiceJurisdictions: practiceJurisdictions.map(
      ({ countryCode }) => countryCode,
    ),
    withEuLaw: (name) => tNew("countryWithEu", { country: name }),
  });
  const languages = languagePickerOptions({
    displayLocale: locale,
    keep: [language],
  });

  return (
    <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="grid content-start gap-1.5">
        <Label htmlFor={`${id}-country`} variant="muted">
          {t("common.country")}
        </Label>
        <Combobox<SkillCountryOption>
          autoHighlight
          filter={matchesCountry}
          isItemEqualToValue={(a, b) => a.code === b.code}
          items={countries}
          itemToStringLabel={(item) => item.label}
          onValueChange={(pick) => {
            const next = pick?.code ?? null;
            if (next !== country) {
              onCountryChange(next);
            }
          }}
          value={countries.find(({ code }) => code === country) ?? null}
        >
          <ComboboxInput
            clearLabel={t("common.clearSelection")}
            id={`${id}-country`}
            placeholder={tNew("countryPlaceholder")}
            showClear
            triggerLabel={t("common.showOptions")}
          />
          <ComboboxPopup>
            <ComboboxList>
              {(item: SkillCountryOption) => (
                <ComboboxItem key={item.code} value={item}>
                  {item.label}
                </ComboboxItem>
              )}
            </ComboboxList>
            <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
          </ComboboxPopup>
        </Combobox>
        {settingsView.type === "error" && (
          <SkillBuildLoadFailed
            onRetry={() =>
              detached(settingsView.retry(), "new-skill.retry-settings")
            }
          />
        )}
      </div>
      <div className="grid content-start gap-1.5">
        <Label htmlFor={`${id}-language`} variant="muted">
          {tNew("skillLanguage")}
        </Label>
        <Combobox<LanguagePickerOption>
          autoHighlight
          filter={matchesLanguagePickerOption}
          isItemEqualToValue={(a, b) => a.code === b.code}
          items={languages}
          itemToStringLabel={(item) => item.label}
          onValueChange={(pick) => {
            const next =
              pick === null ? null : (toLanguageCode(pick.code) ?? pick.code);
            if (next !== language) {
              onLanguageChange(next);
            }
          }}
          value={selectedLanguagePickerOption(languages, language)}
        >
          <ComboboxInput
            clearLabel={t("common.clearSelection")}
            id={`${id}-language`}
            placeholder={t("translate.dialog.selectPlaceholder")}
            showClear
            triggerLabel={t("common.showOptions")}
          />
          <ComboboxPopup>
            <ComboboxList>
              {(item: LanguagePickerOption) => (
                <ComboboxItem key={item.code} value={item}>
                  {item.label}
                </ComboboxItem>
              )}
            </ComboboxList>
            <ComboboxEmpty>
              {t("translate.dialog.noLanguagesFound")}
            </ComboboxEmpty>
          </ComboboxPopup>
        </Combobox>
      </div>
    </div>
  );
};
