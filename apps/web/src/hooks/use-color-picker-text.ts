import { useTranslations } from "use-intl";

import { DEFAULT_PRESETS, OPTION_PRESETS } from "@stll/ui/color-picker";
import type { ColorPreset, PresetColorName } from "@stll/ui/color-picker";

import type { TranslationKey } from "@/i18n/types";

const COLOR_NAME_KEYS = {
  amber: "common.colorPicker.colors.amber",
  blue: "common.colorPicker.colors.blue",
  fuchsia: "common.colorPicker.colors.fuchsia",
  gray: "common.colorPicker.colors.gray",
  green: "common.colorPicker.colors.green",
  indigo: "common.colorPicker.colors.indigo",
  orange: "common.colorPicker.colors.orange",
  purple: "common.colorPicker.colors.purple",
  red: "common.colorPicker.colors.red",
  teal: "common.colorPicker.colors.teal",
  violet: "common.colorPicker.colors.violet",
  yellow: "common.colorPicker.colors.yellow",
} as const satisfies Record<PresetColorName, TranslationKey>;

/** The colours on offer, in the reader's language: `presets` for a matter,
 *  `optionPresets` for the options of a list. */
export const useColorPickerText = (): {
  optionPresets: ColorPreset[];
  presets: ColorPreset[];
} => {
  const t = useTranslations();
  const named = ({ color, name, value }: (typeof OPTION_PRESETS)[number]) => ({
    color,
    label: t(COLOR_NAME_KEYS[name]),
    value,
  });
  return {
    optionPresets: OPTION_PRESETS.map(named),
    presets: DEFAULT_PRESETS.map(named),
  };
};
