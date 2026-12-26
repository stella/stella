import { useTranslations } from "use-intl";

import { toLanguageCode } from "@stll/locales";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { XIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";

import Tooltip from "@/components/tooltip";
import type { LanguagePickerOption } from "@/i18n/language-picker-options.logic";
import {
  languagePickerLabel,
  languagePickerOptions,
  languagePickerTag,
  matchesLanguagePickerOption,
} from "@/i18n/language-picker-options.logic";
import { useMessageLocale } from "@/i18n/message-locale";

const MAX_TEMPLATE_LANGUAGES = 4;

// ── Languages field (searchable multi-select over the shipped languages) ─

type TemplateLanguagesFieldProps = {
  languages: string[];
  /** The languages the template is saved with: one outside the short list
   *  stays pickable after its chip is removed, so removing it is undoable. */
  storedLanguages: readonly string[];
  onChange: (languages: string[]) => void;
};

/** The template's languages: chosen ones as chips, more picked from the
 *  short list of shipped languages, both named by `languagePickerLabel`. */
export const TemplateLanguagesField = ({
  languages,
  storedLanguages,
  onChange,
}: TemplateLanguagesFieldProps) => {
  const t = useTranslations();
  // Labels follow the catalogue on screen, not a language still loading.
  const lang = useMessageLocale();

  const selectedCodes = new Set(languages);
  // Offer the short list of languages stella ships plus the saved ones,
  // minus already-picked codes, sorted by the localized label so search and
  // scanning are predictable.
  const options = languagePickerOptions({
    displayLocale: lang,
    keep: storedLanguages,
    exclude: selectedCodes,
  });

  const atLimit = languages.length >= MAX_TEMPLATE_LANGUAGES;

  const addLanguage = (pick: LanguagePickerOption | null) => {
    if (!pick || atLimit) {
      return;
    }
    // A saved legacy value has no base code; re-adding it keeps it as saved.
    const code = toLanguageCode(pick.code) ?? pick.code;
    if (selectedCodes.has(code)) {
      return;
    }
    onChange([...languages, code]);
  };

  return (
    <div className="grid gap-1.5">
      <Label htmlFor="template-languages">{t("templates.languages")}</Label>

      {languages.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {languages.map((tag) => (
            <span
              className="bg-muted text-foreground flex items-center gap-1 rounded-full py-0.5 ps-2 pe-1 text-xs font-medium"
              key={tag}
            >
              {languagePickerLabel(tag, lang)}
              <span className="text-muted-foreground">
                {languagePickerTag(tag)}
              </span>
              <Tooltip
                content={t("common.remove")}
                render={
                  <Button
                    aria-label={t("common.remove")}
                    onClick={() => onChange(languages.filter((x) => x !== tag))}
                    size="inline"
                    variant="muted"
                  />
                }
              >
                <XIcon className="size-3" />
              </Tooltip>
            </span>
          ))}
        </div>
      )}

      {!atLimit && (
        <Combobox<LanguagePickerOption>
          autoHighlight
          filter={matchesLanguagePickerOption}
          isItemEqualToValue={(a, b) => a.code === b.code}
          items={options}
          itemToStringLabel={(item) => item.label}
          onValueChange={addLanguage}
          value={null}
        >
          <ComboboxInput
            id="template-languages"
            placeholder={t("templates.languagesPlaceholder")}
            triggerLabel={t("common.showOptions")}
          />
          <ComboboxPopup>
            <ComboboxList>
              {(item: LanguagePickerOption) => (
                <ComboboxItem key={item.code} value={item}>
                  {item.label}
                  <span className="text-muted-foreground ms-2">
                    {languagePickerTag(item.code)}
                  </span>
                </ComboboxItem>
              )}
            </ComboboxList>
            <ComboboxEmpty>
              {t("translate.dialog.noLanguagesFound")}
            </ComboboxEmpty>
          </ComboboxPopup>
        </Combobox>
      )}
    </div>
  );
};
