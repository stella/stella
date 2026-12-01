import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { buttonVariants } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import {
  type DesktopPlatform,
  MACOS_DMG_URL,
  WINDOWS_ARM64_EXE_URL,
  WINDOWS_EXE_URL,
} from "@/lib/desktop-downloads";

/**
 * - `stack` (default): the download for this computer, the other platform's
 *   link under it, for a step of its own (onboarding).
 * - `inline`: the other platform's link, then the download, as bare items
 *   for a row's actions (`ListItemActions`), which lays them out and wraps
 *   them with the row's other actions.
 */
type DesktopDownloadButtonsLayout = "stack" | "inline";

type DesktopDownloadButtonsProps = {
  platform: DesktopPlatform;
  size?: "sm" | "default" | "lg";
  layout?: DesktopDownloadButtonsLayout;
};

export const DesktopDownloadButtons = ({
  layout = "stack",
  platform,
  size = "default",
}: DesktopDownloadButtonsProps) => {
  const t = useTranslations();
  const fitClass = layout === "stack" ? "w-full sm:w-fit" : undefined;
  const primaryClass = cn(buttonVariants({ size }), fitClass);
  const outlineClass = cn(
    buttonVariants({ size, variant: "outline" }),
    fitClass,
  );
  const secondaryClass = cn(
    "text-muted-foreground hover:text-foreground w-fit underline-offset-2 hover:underline",
    layout === "inline" ? "text-xs" : "text-sm",
  );

  // Inline, the link to the other platform reads first and the download for
  // this computer ends the row, where a row's control sits.
  const lay = (primary: ReactNode, secondary: ReactNode) =>
    layout === "inline" ? (
      <>
        {secondary}
        {primary}
      </>
    ) : (
      <div className="flex flex-col items-start gap-2">
        {primary}
        {secondary}
      </div>
    );

  if (platform === "mac") {
    return lay(
      <a className={primaryClass} href={sanitizeHref(MACOS_DMG_URL)}>
        <DownloadIcon />
        {t("settings.account.desktopDownloadMac")}
      </a>,
      <a className={secondaryClass} href={sanitizeHref(WINDOWS_EXE_URL)}>
        {t("settings.account.desktopDownloadOtherMac")}
      </a>,
    );
  }

  if (platform === "windows") {
    return lay(
      <a className={primaryClass} href={sanitizeHref(WINDOWS_EXE_URL)}>
        <DownloadIcon />
        {t("settings.account.desktopDownloadWindows")}
      </a>,
      <a className={secondaryClass} href={sanitizeHref(WINDOWS_ARM64_EXE_URL)}>
        {t("settings.account.desktopDownloadWindowsArm")}
      </a>,
    );
  }

  const both = (
    <>
      <a className={primaryClass} href={sanitizeHref(WINDOWS_EXE_URL)}>
        <DownloadIcon />
        {t("settings.account.desktopDownloadWindows")}
      </a>
      <a className={outlineClass} href={sanitizeHref(MACOS_DMG_URL)}>
        <DownloadIcon />
        {t("settings.account.desktopDownloadMac")}
      </a>
    </>
  );
  return layout === "inline" ? (
    both
  ) : (
    <div className="flex flex-col items-start gap-2 sm:flex-row">{both}</div>
  );
};
