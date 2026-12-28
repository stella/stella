import { ButtonFace } from "@stll/ui/control-face";
import { SlidersHorizontalIcon } from "@stll/ui/icons";

/** A finger's room on a phone, without pushing the row's height or end. */
export const themeLanguageTriggerProps = {
  className: "-my-2 -me-3 size-11 md:my-0 md:-me-2 md:size-8",
  size: "icon",
  variant: "ghost",
} as const;

export const ThemeLanguagePickerPending = () => (
  <ButtonFace {...themeLanguageTriggerProps}>
    <SlidersHorizontalIcon />
  </ButtonFace>
);
