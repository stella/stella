import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import type { DesktopConnectionState } from "@/features/desktop/desktop-connection-store.logic";
import { DesktopDownloadButtons } from "@/features/desktop/desktop-download-buttons";
import { DESKTOP_LINK_REFUSAL_MESSAGE } from "@/features/desktop/desktop-link-refusal";
import { useHydrationSafeDesktopPlatform } from "@/hooks/use-hydration-safe-desktop-platform";
import { openDesktopUrl } from "@/lib/desktop-bridge";

type DesktopConnectionStatusProps = {
  /** Omitted where the surface already offers its own connect control. */
  onRetry?: () => void;
  /** Asks the app linked to another account to switch to this one. */
  onSwitchAccount: () => void;
  state: DesktopConnectionState;
};

/**
 * One status line for the desktop link, shared by onboarding and settings so
 * both surfaces describe the connection with the same words.
 */
export const DesktopConnectionStatus = ({
  onRetry,
  onSwitchAccount,
  state,
}: DesktopConnectionStatusProps) => {
  const t = useTranslations();
  const platform = useHydrationSafeDesktopPlatform();

  switch (state.status) {
    case "idle":
      return null;
    case "connecting":
      return (
        <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
      );
    case "opening":
      return (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground text-sm">
            {t("settings.account.desktopCardOpeningTitle")}
          </p>
          <Button
            onClick={() => {
              openDesktopUrl(state.desktopUrl);
            }}
            size="xs"
            type="button"
            variant="link"
          >
            {t("settings.account.desktopOpenApp")}
          </Button>
        </div>
      );
    case "connected":
      return (
        <p className="text-muted-foreground text-sm">
          {t.rich("settings.account.desktopConnectedAs", {
            bdi: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
            email: state.email,
          })}
        </p>
      );
    case "update-required":
      return (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground text-sm">
            {t("workspaces.files.desktopEdit.updateRequiredTitle")}
          </p>
          <DesktopDownloadButtons platform={platform} />
        </div>
      );
    case "refused":
      return (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted-foreground text-sm text-pretty">
            {t(DESKTOP_LINK_REFUSAL_MESSAGE[state.reason])}
          </p>
          {state.reason === "account_conflict" ? (
            <Button
              onClick={onSwitchAccount}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("settings.account.desktopSwitchAccount")}
            </Button>
          ) : null}
        </div>
      );
    case "error":
      return (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground text-sm">
            {t("settings.account.desktopConnectFailed")}
          </p>
          {onRetry && (
            <Button onClick={onRetry} size="xs" type="button" variant="link">
              {t("common.retry")}
            </Button>
          )}
        </div>
      );
    default: {
      state satisfies never;
      return panic(`Unhandled desktop connection status: ${String(state)}`);
    }
  }
};
