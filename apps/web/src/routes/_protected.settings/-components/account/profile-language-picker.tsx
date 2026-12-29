import { useTranslations } from "use-intl";

import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "@stll/ui/combobox";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";

import { useLikelyFirst } from "@/hooks/use-likely-first";
import { LANG_ENDONYMS, supportedLanguages } from "@/i18n/i18n-store";
import type { SupportedLanguage } from "@/i18n/i18n-store";
import { languagePickerLabel } from "@/i18n/language-picker-options.logic";

type ProfileLanguagePickerProps = {
  id: string;
  label: string;
  value: SupportedLanguage;
  onValueChange: (language: SupportedLanguage) => void;
};

/**
 * The interface language. Every language is listed under its own name, so a
 * reader who cannot read the current one still finds theirs; a search also
 * takes the name in the current language, the English name and the code.
 */
export const ProfileLanguagePicker = ({
  id,
  label,
  value,
  onValueChange,
}: ProfileLanguagePickerProps) => {
  const t = useTranslations();
  const { props } = useLikelyFirst({
    items: supportedLanguages,
    keyOf: (language) => language,
    likely: supportedLanguages,
    fields: (language) => [
      LANG_ENDONYMS[language],
      languagePickerLabel(language, value),
      languagePickerLabel(language, "en"),
      language,
    ],
  });

  return (
    <Combobox
      {...props}
      autoHighlight
      itemToStringLabel={(language) => LANG_ENDONYMS[language]}
      onValueChange={(language) => {
        if (language !== null) {
          onValueChange(language);
        }
      }}
      value={value}
    >
      <ComboboxTrigger
        aria-label={`${label}: ${LANG_ENDONYMS[value]}`}
        id={id}
        variant="row"
      >
        {LANG_ENDONYMS[value]}
        <DirectionalIcon icon={ChevronRightIcon} className="size-4 shrink-0" />
      </ComboboxTrigger>
      <ComboboxPopup>
        <ComboboxInput
          aria-label={t("common.search")}
          placeholder={t("common.search")}
          showTrigger={false}
        />
        <ComboboxList>
          {(language: SupportedLanguage) => (
            <ComboboxItem key={language} value={language}>
              {LANG_ENDONYMS[language]}
            </ComboboxItem>
          )}
        </ComboboxList>
        <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
      </ComboboxPopup>
    </Combobox>
  );
};
