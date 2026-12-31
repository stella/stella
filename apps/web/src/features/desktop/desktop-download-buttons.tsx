import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { buttonVariants } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { pageStays } from "@/lib/account/page-stays";
import {
  DESKTOP_INSTALLERS,
  type DesktopPlatform,
} from "@/lib/desktop-downloads";

export const DesktopDownloadButtons = ({
  platform,
}: {
  platform: DesktopPlatform;
}) => {
  const t = useTranslations();
  const [primary, secondary] = DESKTOP_INSTALLERS[platform];
  return (
    <div
      className={cn(
        "flex flex-col items-start gap-2",
        platform === "other" && "sm:flex-row",
      )}
    >
      <a
        className={cn(buttonVariants(), "w-full sm:w-fit")}
        href={sanitizeHref(primary.href)}
        onClick={() => pageStays("download")}
      >
        <DownloadIcon />
        {platform === "mac"
          ? t("settings.account.desktopDownloadMac")
          : t("settings.account.desktopDownloadWindows")}
      </a>
      {platform === "other" ? (
        <a
          className={cn(
            buttonVariants({ variant: "outline" }),
            "w-full sm:w-fit",
          )}
          href={sanitizeHref(secondary.href)}
          onClick={() => pageStays("download")}
        >
          <DownloadIcon />
          {t("settings.account.desktopDownloadMac")}
        </a>
      ) : (
        <a
          className="text-muted-foreground hover:text-foreground w-fit text-sm underline-offset-2 hover:underline"
          href={sanitizeHref(secondary.href)}
          onClick={() => pageStays("download")}
        >
          {platform === "mac"
            ? t("settings.account.desktopDownloadOtherMac")
            : t("settings.account.desktopDownloadWindowsArm")}
        </a>
      )}
    </div>
  );
};
