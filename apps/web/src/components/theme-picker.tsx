import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { MonitorIcon, MoonIcon, SunIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";

import {
  PickerTriggerIcon,
  pickerTriggerProps,
} from "@/components/picker-trigger.pending";
import { THEMES, useTheme } from "@/components/theme-provider";

const THEME_ICON = {
  light: SunIcon,
  dark: MoonIcon,
  system: MonitorIcon,
} as const;

export const ThemePicker = () => {
  const { theme, resolvedTheme } = useTheme();
  const t = useTranslations();
  const TriggerIcon = THEME_ICON[resolvedTheme];

  return (
    <Menu>
      <MenuTrigger
        aria-label={t("appearance.theme")}
        render={<Button {...pickerTriggerProps} />}
      >
        <PickerTriggerIcon icon={TriggerIcon} />
        {t(`appearance.${theme}`)}
      </MenuTrigger>
      <MenuPopup side="bottom">
        <ThemeMenuItems />
      </MenuPopup>
    </Menu>
  );
};

/** The themes, as the choices of an open menu. */
export const ThemeMenuItems = () => {
  const { theme, setTheme } = useTheme();
  const t = useTranslations();
  return (
    <MenuRadioGroup value={theme}>
      {THEMES.map((themeOption) => {
        const Icon = THEME_ICON[themeOption];
        return (
          <MenuRadioItem
            key={themeOption}
            onClick={() => setTheme(themeOption)}
            value={themeOption}
          >
            <div className="flex items-center gap-1.5">
              <Icon className="size-4" />
              {t(`appearance.${themeOption}`)}
            </div>
          </MenuRadioItem>
        );
      })}
    </MenuRadioGroup>
  );
};
