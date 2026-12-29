import { srgbFromHex } from "@stll/brand";

import { getOfficeRuntime, supportsOutlookFeature } from "@/lib/office";

const HEX_COLOR = /^#?(?<channels>[0-9a-f]{6})$/iu;
/** Below this share of full brightness a background counts as dark. */
const DARK_BELOW = 0.5;

/**
 * Whether a pane background reported by Outlook is a dark one. Outlook gives
 * its colors only, not the name of its theme. A color that is not a
 * hexadecimal triplet settles nothing and counts as light.
 */
export const isDarkBackground = (color: unknown): boolean => {
  if (typeof color !== "string") {
    return false;
  }
  const channels = HEX_COLOR.exec(color.trim())?.groups?.["channels"];
  if (channels === undefined) {
    return false;
  }
  const [red, green, blue] = srgbFromHex(`#${channels}`);
  // The weights the eye gives each channel (ITU-R BT.601).
  return 0.299 * red + 0.587 * green + 0.114 * blue < DARK_BELOW;
};

const themeBackground = (theme: unknown): unknown =>
  typeof theme === "object" && theme !== null
    ? Reflect.get(theme, "bodyBackgroundColor")
    : undefined;

/**
 * Reports whether Outlook is dark, now and at every change. An Outlook that
 * does not report its theme (before Mailbox 1.14) is never reported, so the
 * pane stays light there.
 */
export const followOutlookTheme = (
  onChange: (isDark: boolean) => void,
): void => {
  const office = getOfficeRuntime();
  if (!office || !supportsOutlookFeature("officeTheme", office)) {
    return;
  }
  const apply = (theme: unknown) => {
    onChange(isDarkBackground(themeBackground(theme)));
  };
  apply(office.context.officeTheme);
  const { mailbox } = office.context;
  if (typeof mailbox.addHandlerAsync !== "function") {
    return;
  }
  mailbox.addHandlerAsync(
    office.EventType.OfficeThemeChanged,
    (event: unknown) => {
      apply(
        typeof event === "object" && event !== null
          ? Reflect.get(event, "officeTheme")
          : undefined,
      );
    },
  );
};
