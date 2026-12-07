import { useTranslations } from "use-intl";

import { DEFAULT_PRESETS } from "@stll/ui/color-picker";
import type {
  ColorPickerLabels,
  ColorPreset,
  DefaultColorName,
} from "@stll/ui/color-picker";

import type { TranslationKey } from "@/i18n/types";

const DEFAULT_COLOR_NAME_KEYS = {
  amber: "common.colorPicker.colors.amber",
  black: "common.colorPicker.colors.black",
  blue: "common.colorPicker.colors.blue",
  cyan: "common.colorPicker.colors.cyan",
  emerald: "common.colorPicker.colors.emerald",
  fuchsia: "common.colorPicker.colors.fuchsia",
  gray: "common.colorPicker.colors.gray",
  green: "common.colorPicker.colors.green",
  indigo: "common.colorPicker.colors.indigo",
  lime: "common.colorPicker.colors.lime",
  orange: "common.colorPicker.colors.orange",
  purple: "common.colorPicker.colors.purple",
  red: "common.colorPicker.colors.red",
  sky: "common.colorPicker.colors.sky",
  teal: "common.colorPicker.colors.teal",
  violet: "common.colorPicker.colors.violet",
  white: "common.colorPicker.colors.white",
  yellow: "common.colorPicker.colors.yellow",
} as const satisfies Record<DefaultColorName, TranslationKey>;

/** The curated color presets and the picker's names, in the reader's language. */
export const useColorPickerText = (): {
  labels: ColorPickerLabels;
  presets: ColorPreset[];
} => {
  const t = useTranslations();
  return {
    labels: {
      area: t("common.colorPicker.area"),
      areaValue: ({ brightness, saturation }) =>
        t("common.colorPicker.areaValue", {
          brightness: String(brightness),
          saturation: String(saturation),
        }),
      customHex: t("common.colorPicker.customHex"),
      hue: t("common.colorPicker.hue"),
      more: t("common.showMore"),
    },
    presets: DEFAULT_PRESETS.map(({ color, name, value }) => ({
      color,
      label: t(DEFAULT_COLOR_NAME_KEYS[name]),
      value,
    })),
  };
};
