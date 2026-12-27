import { useState } from "react";

import { useTranslations } from "use-intl";

import { toLanguageCode } from "@stll/locales";
import { Label } from "@stll/ui/label";

import { LanguageCombobox } from "@/components/language-combobox";
import type { LanguagePickerOption } from "@/i18n/language-picker-options.logic";
import {
  languagePickerOptions,
  selectedLanguagePickerOption,
} from "@/i18n/language-picker-options.logic";
import { useMessageLocale } from "@/i18n/message-locale";

// ── Language field (searchable single-select over the shipped languages) ─

/** Single nullable clause language, picked from the short list of languages
 *  stella ships via a searchable combobox and autosaved as the base ISO 639-1
 *  code (region tags canonicalized through `toLanguageCode`). Clearing the
 *  selection saves `null`. A stored value outside that list (another language
 *  or legacy free text) is still offered and stays selected until the user
 *  re-picks. */
export const ClauseLanguageField = ({
  value,
  canEdit,
  onSave,
}: {
  value: string | null;
  canEdit: boolean;
  /** Saves the picked language, `null` when cleared; never called for a pick
   *  that leaves the stored value unchanged. */
  onSave: (language: string | null) => void;
}) => {
  const t = useTranslations();
  // Labels follow the catalogue on screen, not a language still loading.
  const lang = useMessageLocale();

  // The language saved when the clause opened stays pickable after a re-pick
  // or a clear, so an out-of-list language can be chosen again.
  const [savedLanguage] = useState(value);
  const options = languagePickerOptions({
    displayLocale: lang,
    keep: [savedLanguage, value],
  });
  const selected = selectedLanguagePickerOption(options, value);

  const handleChange = (pick: LanguagePickerOption | null) => {
    // A kept legacy value has no base code; re-picking it keeps it as stored.
    const next =
      pick === null ? null : (toLanguageCode(pick.code) ?? pick.code);
    if (next === value) {
      return;
    }
    onSave(next);
  };

  if (!canEdit) {
    if (selected === null) {
      return null;
    }
    return (
      <div className="grid gap-1">
        <span className="text-muted-foreground text-xs font-medium">
          {t("common.language")}
        </span>
        <p className="text-muted-foreground text-sm">{selected.label}</p>
      </div>
    );
  }

  return (
    <div className="grid gap-1.5">
      <Label htmlFor="clause-language">{t("common.language")}</Label>
      <LanguageCombobox
        className="w-60"
        clearable
        id="clause-language"
        onValueChange={handleChange}
        options={options}
        placeholder={t("clauses.languagePlaceholder")}
        showCode
        used={[savedLanguage]}
        value={selected}
      />
    </div>
  );
};
