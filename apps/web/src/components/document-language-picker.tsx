/**
 * Language combobox shared by the translation dialogs. The locale defaults
 * and the typeahead match key live in the sibling `.logic.ts`.
 */

import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import { Label } from "@stll/ui/label";

import { LanguageCombobox } from "@/components/language-combobox";
import { useFormattingLocale } from "@/i18n/formatting-context";
import {
  DEEPL_TARGET_LANGUAGES,
  type DeepLTargetLanguageCode,
} from "@/lib/deepl/languages";

type DocumentLanguagePickerProps = {
  id: string;
  label: string;
  value: DeepLTargetLanguageCode | null;
  onChange: (code: DeepLTargetLanguageCode) => void;
  disabled?: boolean | undefined;
};

export const DocumentLanguagePicker = ({
  id,
  label,
  value,
  onChange,
  disabled = false,
}: DocumentLanguagePickerProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const compareLabel = compareByLocale(locale);
  const options = DEEPL_TARGET_LANGUAGES.map(({ code }) => {
    const name = t(`common.languages.${code}`);
    return { code, label: name, searchTerms: [name] };
  }).toSorted((a, b) => compareLabel(a.label, b.label));

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <LanguageCombobox
        disabled={disabled}
        id={id}
        onValueChange={(option) => {
          if (option) {
            onChange(option.code);
          }
        }}
        options={options}
        placeholder={t("translate.dialog.selectPlaceholder")}
        value={options.find((option) => option.code === value) ?? null}
      />
    </div>
  );
};
