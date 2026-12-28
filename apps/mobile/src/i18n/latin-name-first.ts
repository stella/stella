import { getUiLocaleDirection, type UiLocale } from "@stll/locales";

// A Latin name would set the paragraph direction on first-strong renderers.
// Only the displayed line needs the right-to-left mark.
export const textStartingWithLatinName = (locale: UiLocale, text: string) => ({
  accessibilityLabel: text,
  display: getUiLocaleDirection(locale) === "rtl" ? `\u200F${text}` : text,
});
