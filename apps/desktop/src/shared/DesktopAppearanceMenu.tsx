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

const failureMessage = (cause: unknown, fallback: string): string => {
  if (cause instanceof Error && cause.message.trim() !== "") {
    return cause.message;
  }
  if (typeof cause === "string" && cause.trim() !== "") {
    return cause;
  }
  return fallback;
};

/** Compact 3-way appearance switcher (`Match system` / `Light` / `Dark`) synced
 *  across all desktop windows via `set_desktop_appearance`. */
export const DesktopAppearanceMenuButton = ({
  onError,
  labelled = false,
}: {
  onError?: (message: string | null) => void;
  /** Names the current choice beside the icon, for a row of its own. */
  labelled?: boolean;
}) => {
  const t = useTranslations("settings");
  const { appearance, adopt } = useDesktopAppearance();
  const label = `${t("appearance.title")}: ${t(`appearance.choices.${appearance}`)}`;

  const choose = async (next: DesktopAppearance) => {
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("set_desktop_appearance", { appearance: next }),
    );
    if (Result.isError(result)) {
      onError?.(failureMessage(result.error.cause, t("errorUpdateAppearance")));
      return;
    }
    if (!isDesktopAppearance(result.value)) {
      onError?.(t("errorUpdateAppearance"));
      return;
    }
    adopt(result.value);
    onError?.(null);
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          labelled ? (
            <Button
              aria-label={label}
              className="text-muted-foreground w-full justify-start gap-2 px-2 font-normal"
              size="xs"
              variant="ghost"
            />
          ) : (
            <Button
              aria-label={label}
              className="shrink-0"
              size="icon-xs"
              variant="ghost"
            />
          )
        }
      >
        <AppearanceIcon appearance={appearance} />
        {labelled ? t(`appearance.choices.${appearance}`) : null}
      </MenuTrigger>
      <MenuPopup align="end" className="w-44" side="top">
        <MenuGroup>
          <MenuGroupLabel>{t("appearance.title")}</MenuGroupLabel>
          <MenuRadioGroup
            onValueChange={(value) => {
              if (isDesktopAppearance(value) && value !== appearance) {
                void choose(value);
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
