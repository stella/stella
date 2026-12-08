import { useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { GlobeIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";

import type { SelectionExplainMenu } from "@/components/selection-toolbar-actions";
import { supportedLanguages } from "@/i18n/i18n-store";
import { useMessageLocale } from "@/i18n/message-locale";

type AnswerLanguageChoice = {
  /** The decision's own language, the answer's default. */
  documentLanguage: string;
  /** The saved preference: `document`, or a UI language. */
  value: string;
  onChange: (value: string) => void;
};

/**
 * A language as the reader's interface names it ("Czech" in English): the
 * choice is a sentence of the interface, not a switch of its language.
 */
const useLanguageName = () => {
  const uiLanguage = useMessageLocale();
  return (language: string, placement: "sentence" | "standalone") =>
    displayLanguageName(language, {
      prefer: "localized",
      displayLocale: uiLanguage,
      standalone: placement === "standalone",
    });
};

/**
 * Whether choosing the answer language can change anything. A reader whose
 * interface speaks the decision's language, with no other language chosen,
 * gets every answer in that language anyway, so the choice is not offered;
 * an override stays reachable so it can be undone.
 */
const useAnswerLanguageOffered = ({
  documentLanguage,
  value,
}: Pick<AnswerLanguageChoice, "documentLanguage" | "value">): boolean => {
  const uiLanguage = useMessageLocale();
  const documentLanguageBase = documentLanguage.split("-").at(0);
  return !(
    documentLanguageBase === uiLanguage.split("-").at(0) &&
    (value === "document" || value.split("-").at(0) === documentLanguageBase)
  );
};

/** The languages an answer can be written in, under "Answer in". */
const AnswerLanguageMenuPopup = ({
  documentLanguage,
  value,
  onChange,
}: AnswerLanguageChoice) => {
  const t = useTranslations();
  const languageName = useLanguageName();
  return (
    <MenuPopup>
      <MenuGroup>
        <MenuGroupLabel>{t("readerAnswers.answerIn")}</MenuGroupLabel>
        <MenuRadioGroup value={value}>
          <MenuRadioItem value="document" onClick={() => onChange("document")}>
            {t("readerAnswers.documentLanguage", {
              language: languageName(documentLanguage, "sentence"),
            })}
          </MenuRadioItem>
          {supportedLanguages.map((language) => (
            <MenuRadioItem
              key={language}
              value={language}
              onClick={() => onChange(language)}
            >
              {languageName(language, "standalone")}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuGroup>
    </MenuPopup>
  );
};

/**
 * The answer language as Explain's own menu: chosen before asking, so the
 * first answer already comes in it. Undefined where the choice changes
 * nothing, which leaves Explain a plain button.
 */
export const useExplainLanguageMenu = ({
  disabled,
  ...choice
}: AnswerLanguageChoice & { disabled: boolean }):
  SelectionExplainMenu | undefined => {
  const t = useTranslations();
  const offered = useAnswerLanguageOffered(choice);
  return offered
    ? {
        disabledReason: disabled ? t("common.loading") : undefined,
        label: t("readerAnswers.answerLanguage"),
        popup: <AnswerLanguageMenuPopup {...choice} />,
      }
    : undefined;
};

/** The language one of the reader's own answers is written in, to change it. */
export const ReaderAnswerLanguagePicker = ({
  disabled,
  disabledReason,
  ...choice
}: AnswerLanguageChoice & {
  disabled: boolean;
  disabledReason?: string | undefined;
}) => {
  const t = useTranslations();
  const languageName = useLanguageName();
  const offered = useAnswerLanguageOffered(choice);
  if (!offered) {
    return null;
  }
  // One of the answer's quiet icon actions: the language is its name and
  // tooltip, not a word-wide button beside Copy.
  const label = t("readerAnswers.answerInLanguage", {
    language: languageName(
      choice.value === "document" ? choice.documentLanguage : choice.value,
      "sentence",
    ),
  });
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={label}
            disabled={disabled}
            disabledReason={disabledReason ?? t("common.loading")}
            size="icon-xs"
            variant="muted"
          />
        }
      >
        <GlobeIcon aria-hidden="true" className="size-3.5" />
      </MenuTrigger>
      <AnswerLanguageMenuPopup {...choice} />
    </Menu>
  );
};
