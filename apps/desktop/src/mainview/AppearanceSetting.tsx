import { useState } from "react";

import { useTranslations } from "use-intl";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import {
  DESKTOP_APPEARANCES,
  isDesktopAppearance,
} from "../shared/desktop-appearance";
import type { DesktopAppearance } from "../shared/desktop-appearance";
import { useChooseDesktopAppearance } from "../shared/DesktopAppearanceMenu";

/**
 * Light, dark or the system's appearance for every window. The native side
 * saves the choice and tells every open window; this one takes the saved
 * choice from the answer as well, so it never depends on that event.
 */
export const AppearanceSetting = () => {
  const t = useTranslations("settings");
  const { appearance, choose } = useChooseDesktopAppearance();
  const [error, setError] = useState<string | null>(null);
  const ids = settingsRowIds("desktop-appearance");
  const label = (value: DesktopAppearance) => t(`appearance.choices.${value}`);

  return (
    <SettingsRow
      footer={
        error === null ? null : (
          <p className="text-destructive-foreground text-xs" role="alert">
            {error}
          </p>
        )
      }
      id="desktop-appearance"
      title={t("appearance.title")}
    >
      <Select
        onValueChange={(value) => {
          if (isDesktopAppearance(value) && value !== appearance) {
            void choose(value).then(setError);
          }
        }}
        value={appearance}
      >
        <SelectTrigger aria-labelledby={ids.label} className="w-40">
          <SelectValue>
            {(value: unknown) =>
              isDesktopAppearance(value) ? label(value) : null
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {DESKTOP_APPEARANCES.map((value) => (
            <SelectItem key={value} value={value}>
              {label(value)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};
