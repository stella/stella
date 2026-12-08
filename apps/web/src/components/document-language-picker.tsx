/**
 * Language combobox shared by the translation dialogs. The locale defaults
 * and the typeahead match key live in the sibling `.logic.ts`.
 */

import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { Label } from "@stll/ui/label";

import { matchesLanguageQuery } from "@/components/document-language-picker.logic";
import { useFormattingLocale } from "@/i18n/formatting-context";
import {
  DEEPL_TARGET_LANGUAGES,
  type DeepLTargetLanguageCode,
} from "@/lib/deepl/languages";

type LanguagePickerProps = {
  id: string;
  label: string;
  languages: readonly { code: DeepLTargetLanguageCode }[];
  value: DeepLTargetLanguageCode | null;
  onChange: (code: DeepLTargetLanguageCode) => void;
  disabled?: boolean | undefined;
};

const LanguagePicker = ({
  id,
  label,
  languages,
  value,
  onChange,
  disabled = false,
}: LanguagePickerProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();

  const options: LanguageOption[] = (() => {
    const items = languages.map((lang) => ({
      code: lang.code,
      label: t(`common.languages.${lang.code}`),
    }));
    const compareLabel = compareByLocale(locale);
    return items.toSorted((a, b) => compareLabel(a.label, b.label));
  })();

  const selected = options.find((option) => option.code === value) ?? null;

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Combobox<LanguageOption>
        autoHighlight
        disabled={disabled}
        filter={matchesLanguageQuery}
        isItemEqualToValue={(a, b) => a.code === b.code}
        items={options}
        itemToStringLabel={(item) => item.label}
        onValueChange={(option) => {
          if (option) {
            onChange(option.code);
          }
        }}
        value={selected}
      >
        <ComboboxInput
          id={id}
          placeholder={t("translate.dialog.selectPlaceholder")}
          triggerLabel={t("common.showOptions")}
        />
        <ComboboxPopup>
          <ComboboxList>
            {(item: LanguageOption) => (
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
  );
};

type LanguageOption = {
  code: DeepLTargetLanguageCode;
  label: string;
};

type DocumentLanguagePickerProps = Omit<LanguagePickerProps, "languages">;

export const DocumentLanguagePicker = (props: DocumentLanguagePickerProps) => (
  <LanguagePicker {...props} languages={DEEPL_TARGET_LANGUAGES} />
);
