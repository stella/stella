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

import { SearchFindsRest } from "@/components/search-finds-rest";
import { useCaseLawReadingLanguages } from "@/features/case-law/reading-languages";
import { useLikelyFirst } from "@/hooks/use-likely-first";
import { languagePickerTag } from "@/i18n/language-picker-options.logic";

export type LanguageOption = {
  readonly code: string;
  readonly label: string;
  /** Every name a person may type to find it, its label first. */
  readonly searchTerms: readonly string[];
};

const NO_LANGUAGES: readonly (string | null)[] = [];

type LanguageComboboxProps<T extends LanguageOption> = {
  id: string;
  placeholder: string;
  options: readonly T[];
  value: T | null;
  /** The languages used here already, which the list opens with. */
  used?: readonly (string | null)[] | undefined;
  onValueChange: (option: T | null) => void;
  /** Whether no language is an answer too. */
  clearable?: boolean | undefined;
  /** Whether each row ends with the language's code. */
  showCode?: boolean | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
};

/**
 * The picker of a content language: it opens with the ones used here, the
 * language of the app, those of the organization's jurisdictions and English;
 * a search finds every other one.
 */
export const LanguageCombobox = <T extends LanguageOption>({
  className,
  clearable = false,
  disabled = false,
  id,
  onOpenChange,
  onValueChange,
  open,
  options,
  placeholder,
  showCode = false,
  used = NO_LANGUAGES,
  value,
}: LanguageComboboxProps<T>) => {
  const t = useTranslations();
  const readingLanguages = useCaseLawReadingLanguages();
  // One language can stand for several options: English is both the British
  // and the American one where a translation is ordered.
  const base = (code: string) => (toLanguageCode(code) ?? code).toLowerCase();
  const likely = [value?.code ?? null, ...used, ...readingLanguages].flatMap(
    (code) =>
      code === null
        ? []
        : [
            code,
            ...options
              .filter((option) => base(option.code) === base(code))
              .map((option) => option.code),
          ],
  );
  const { props, query } = useLikelyFirst({
    items: options,
    keyOf: ({ code }) => code,
    likely,
    fields: ({ code, searchTerms }) => [...searchTerms, code],
  });
  return (
    <Combobox<T>
      {...props}
      autoHighlight
      disabled={disabled}
      isItemEqualToValue={(a, b) => a.code === b.code}
      itemToStringLabel={(item) => item.label}
      onValueChange={onValueChange}
      value={value}
      {...(open === undefined ? {} : { open })}
      {...(onOpenChange === undefined ? {} : { onOpenChange })}
    >
      <ComboboxInput
        className={className}
        clearLabel={t("common.clearSelection")}
        id={id}
        placeholder={placeholder}
        showClear={clearable}
        triggerLabel={t("common.showOptions")}
      />
      <ComboboxPopup>
        <ComboboxList>
          {(item: T) => (
            <ComboboxItem key={item.code} value={item}>
              {item.label}
              {showCode && (
                <span className="text-muted-foreground ms-2">
                  {languagePickerTag(item.code)}
                </span>
              )}
            </ComboboxItem>
          )}
        </ComboboxList>
        <ComboboxEmpty>{t("translate.dialog.noLanguagesFound")}</ComboboxEmpty>
        <SearchFindsRest query={query} rest="languages" />
      </ComboboxPopup>
    </Combobox>
  );
};
