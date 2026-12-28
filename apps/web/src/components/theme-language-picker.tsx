import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { SlidersHorizontalIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";

import { LanguageMenuItems } from "@/components/language-picker";
import { themeLanguageTriggerProps } from "@/components/theme-language-picker.pending";
import { ThemeMenuItems } from "@/components/theme-picker";
import { useFormatter } from "@/i18n/formatting-context";

/** One quiet button for how the app looks and which language it speaks. */
export const ThemeLanguagePicker = () => {
  const t = useTranslations();
  const format = useFormatter();
  const theme = t("appearance.theme");
  const language = t("common.language");
  const label = format.list([theme, language]);

  return (
    <Menu>
      <MenuTrigger
        aria-label={label}
        render={<Button {...themeLanguageTriggerProps} />}
        tooltip={label}
      >
        <SlidersHorizontalIcon />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom">
        <MenuGroup>
          <MenuGroupLabel>{theme}</MenuGroupLabel>
          <ThemeMenuItems />
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{language}</MenuGroupLabel>
          <LanguageMenuItems />
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
};
