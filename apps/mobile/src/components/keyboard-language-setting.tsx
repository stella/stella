import { useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";

import { SettingMenu } from "@/components/setting-menu";
import { setKeyboardLanguage } from "@/native/keyboard-dictation";
import { KEYBOARD_LANGUAGES } from "@/state/keyboard-dictation";
import type { KeyboardLanguage } from "@/state/keyboard-dictation";

export const KeyboardLanguageSetting = ({
  language,
  last,
  onChange,
}: {
  language: KeyboardLanguage;
  last: boolean;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboard");
  return (
    <SettingMenu
      last={last}
      title={t("language")}
      selected={language}
      rows={KEYBOARD_LANGUAGES.map((id) => ({
        id,
        title: id === "auto" ? t("languageAuto") : displayLanguageName(id),
      }))}
      onPick={(value) => {
        if (setKeyboardLanguage(value)) {
          onChange();
        }
      }}
    />
  );
};
