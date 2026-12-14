import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { MonitorIcon, MoonIcon, SunIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";

import { commandErrorMessage } from "../mainview/command-error";
import { DESKTOP_APPEARANCES, isDesktopAppearance } from "./desktop-appearance";
import type { DesktopAppearance } from "./desktop-appearance";
import { useDesktopAppearance } from "./use-desktop-appearance";

const APPEARANCE_ICONS = {
  dark: MoonIcon,
  light: SunIcon,
  system: MonitorIcon,
} as const satisfies Record<DesktopAppearance, typeof MonitorIcon>;

const AppearanceIcon = ({ appearance }: { appearance: DesktopAppearance }) => {
  const Icon = APPEARANCE_ICONS[appearance];
  return <Icon aria-hidden="true" className="size-3.5" />;
};

/**
 * Saves an appearance for every window and takes the saved choice from the
 * answer, so the caller never waits on the change event. Resolves to the
 * message to show, or `null` once it is saved.
 */
export const useChooseDesktopAppearance = () => {
  const t = useTranslations("settings");
  const { adopt, appearance } = useDesktopAppearance();
  const choose = async (next: DesktopAppearance) => {
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("set_desktop_appearance", { appearance: next }),
    );
    if (Result.isError(result)) {
      return commandErrorMessage(
        result.error.cause,
        t("errorUpdateAppearance"),
      );
    }
    if (!isDesktopAppearance(result.value)) {
      return t("errorUpdateAppearance");
    }
    adopt(result.value);
    return null;
  };
  return { appearance, choose };
};

/** The sidebar's appearance switcher (`Match system` / `Light` / `Dark`):
 *  a row of its own that names the current choice. */
export const DesktopAppearanceMenuButton = ({
  onError,
}: {
  onError: (message: string | null) => void;
}) => {
  const t = useTranslations("settings");
  const { appearance, choose } = useChooseDesktopAppearance();
  const label = `${t("appearance.title")}: ${t(`appearance.choices.${appearance}`)}`;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={label}
            className="text-muted-foreground w-full justify-start gap-2 px-2 font-normal"
            size="xs"
            variant="ghost"
          />
        }
      >
        <AppearanceIcon appearance={appearance} />
        {t(`appearance.choices.${appearance}`)}
      </MenuTrigger>
      <MenuPopup align="end" className="w-44" side="top">
        <MenuGroup>
          <MenuGroupLabel>{t("appearance.title")}</MenuGroupLabel>
          <MenuRadioGroup
            onValueChange={(value) => {
              if (isDesktopAppearance(value) && value !== appearance) {
                void choose(value).then(onError);
              }
            }}
            value={appearance}
          >
            {DESKTOP_APPEARANCES.map((choice) => (
              <MenuRadioItem closeOnClick key={choice} value={choice}>
                {t(`appearance.choices.${choice}`)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
};
