import { useTranslations } from "use-intl";

import { toLanguageCode } from "@stll/locales";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { Label } from "@stll/ui/label";

import { selectLang, useI18nStore } from "@/i18n/i18n-store";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { LanguagePickerOption } from "@/lib/language-picker-options.logic";
import {
  languagePickerOptions,
  matchesLanguagePickerOption,
  selectedLanguagePickerOption,
} from "@/lib/language-picker-options.logic";

// ── Language field (searchable single-select over the shipped languages) ─

/** Single nullable clause language, picked from the short list of languages
 *  stella ships via a searchable combobox and autosaved as the base ISO 639-1
 *  code (region tags canonicalized through `toLanguageCode`). Clearing the
 *  selection saves `null`. A stored value outside that list (another language
 *  or legacy free text) is still offered and stays selected until the user
 *  re-picks. */
export const ClauseLanguageField = ({
  value,
  clauseId,
  canEdit,
  onRefresh,
}: {
  value: string | null;
  clauseId: string;
  canEdit: boolean;
  onRefresh: () => void;
}) => {
  const t = useTranslations();
  const lang = useI18nStore(selectLang);

  const options = languagePickerOptions({ displayLocale: lang, keep: [value] });
  const selected = selectedLanguagePickerOption(options, value);

  const save = async (next: string | null) => {
    const response = await api.clauses({ clauseId }).post({ language: next });

    if (response.error) {
      notifyUserError(toAPIError(response.error), t("clauses.saveFailed"), {
        description: userErrorMessage(
          response.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    onRefresh();
  };

  const handleChange = (pick: LanguagePickerOption | null) => {
    // A kept legacy value has no base code; re-picking it keeps it as stored.
    const next =
      pick === null ? null : (toLanguageCode(pick.code) ?? pick.code);
    if (next === value) {
      return;
    }
    detached(save(next), "clause-language-field.save");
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
      <Combobox<LanguagePickerOption>
        autoHighlight
        filter={matchesLanguagePickerOption}
        isItemEqualToValue={(a, b) => a.code === b.code}
        items={options}
        itemToStringLabel={(item) => item.label}
        onValueChange={handleChange}
        value={selected}
      >
        <ComboboxInput
          className="w-60"
          id="clause-language"
          placeholder={t("clauses.languagePlaceholder")}
          showClear
          triggerLabel={t("common.showOptions")}
          clearLabel={t("common.clearSelection")}
        />
        <ComboboxPopup>
          <ComboboxList>
            {(item: LanguagePickerOption) => (
              <ComboboxItem key={item.code} value={item}>
                {item.label}
                <span className="text-muted-foreground ms-2 uppercase">
                  {item.code}
                </span>
              </ComboboxItem>
            )}
          </ComboboxList>
          <ComboboxEmpty>
            {t("translate.dialog.noLanguagesFound")}
          </ComboboxEmpty>
        </ComboboxPopup>
      </Combobox>
    </div>
  );
};
