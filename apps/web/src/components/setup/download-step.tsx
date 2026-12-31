import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { desktopAgentSettingsUrl } from "@stll/api-contract/desktop-account-link";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { IconRow } from "@stll/ui/icon-row";
import { GlobeIcon, MonitorIcon } from "@stll/ui/icons";
import { ListItemDescription, ListItemMedia } from "@stll/ui/list";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";

import { CopyControl } from "@/components/copy-control";
import type { OnboardingApp } from "@/components/setup/onboarding-scenes";
import { useBrowserExtensionStoreUrl } from "@/features/chat/browser-control/use-browser-extension-store-url";
import { desktopCardState } from "@/features/desktop/desktop-connection-card.logic";
import { desktopPresenceOptions } from "@/features/desktop/desktop-presence";
import { useDesktopAccountConnection } from "@/features/desktop/use-desktop-account-connection";
import { useHydrationSafeDesktopPlatform } from "@/hooks/use-hydration-safe-desktop-platform";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { pageStays } from "@/lib/account/page-stays";
import { getAnalytics } from "@/lib/analytics/provider";
import { openDesktopUrl } from "@/lib/desktop-bridge";
import { DESKTOP_INSTALLERS } from "@/lib/desktop-downloads";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";

type SetupMember = { organizationId: string; userId: string };

type DownloadStepProps = {
  /** Shown under the title, such as what the firm has already set up. */
  children?: ReactNode;
  /** Who is being set up, once the screen knows. */
  member: SetupMember | undefined;
  onNext: () => void;
  /** The app pointed at, which the picture follows. */
  onPoint: (app: OnboardingApp) => void;
};

/**
 * The end of setup. The desktop app leads wherever stella has an installer
 * for the computer: the main action downloads it, and opens it once it is
 * linked. Elsewhere, such as on a phone, the main action opens stella.
 */
export const DownloadStep = ({
  children,
  member,
  onNext,
  onPoint,
}: DownloadStepProps) => {
  const t = useTranslations();
  const platform = useHydrationSafeDesktopPlatform();
  const isLinked = useDesktopLinked(member);
  const storeUrl = useBrowserExtensionStoreUrl();
  const needsComputer = platform === "other";

  return (
    <>
      <SetupHeading
        reason={t("onboarding.appsSubtitle")}
        title={t("onboarding.appsTitle")}
      />
      {children}
      {needsComputer || storeUrl !== null ? (
        <ul className="bg-card mt-6 divide-y overflow-hidden rounded-xl border">
          {needsComputer ? (
            <AppRow
              action={<DesktopLink />}
              app="desktop"
              description={t("onboarding.desktopNeedsComputer")}
              icon={<MonitorIcon />}
              onPoint={onPoint}
              title={t("common.desktopApp")}
            />
          ) : null}
          {storeUrl === null ? null : (
            <AppRow
              action={
                <Button
                  render={
                    <a
                      // The button's text, which the anchor gets from `Button`.
                      aria-label={t("common.addToChrome")}
                      href={sanitizeHref(storeUrl)}
                      rel="noreferrer"
                      target="_blank"
                    />
                  }
                  size="sm"
                  variant="outline"
                >
                  {t("common.addToChrome")}
                </Button>
              }
              app="browser"
              description={t("onboarding.browserExtensionCardDescription")}
              icon={<GlobeIcon />}
              onPoint={onPoint}
              title={t("settings.connections.browserExtensionTitle")}
            />
          )}
        </ul>
      ) : null}
      {needsComputer ? (
        <SetupFooter
          primary={{ label: t("onboarding.openApp"), onAct: onNext }}
        />
      ) : (
        <SetupFooter
          className="flex-wrap max-sm:flex-col max-sm:items-stretch"
          primary={
            isLinked
              ? {
                  label: t("settings.account.desktopOpenApp"),
                  onAct: () => {
                    openDesktopUrl(desktopAgentSettingsUrl());
                  },
                }
              : {
                  label: t("workspaces.files.desktopGate.download"),
                  onAct: () => {
                    pageStays("download");
                    window.location.assign(
                      DESKTOP_INSTALLERS[platform][0].href,
                    );
                  },
                }
          }
          secondary={{ label: t("onboarding.openInBrowser"), onAct: onNext }}
        />
      )}
    </>
  );
};

/** Whether the desktop app is linked to this person in their new team. It is
 *  read again whenever they come back to the page, so the step follows an
 *  app they have just installed. */
const useDesktopLinked = (member: SetupMember | undefined): boolean => {
  const { state: connection } = useDesktopAccountConnection();
  const presenceView = queryView(
    useQuery({
      ...desktopPresenceOptions(
        member ?? {
          organizationId: SIGNED_OUT_QUERY_OWNER,
          userId: SIGNED_OUT_QUERY_OWNER,
        },
      ),
      enabled: member !== undefined,
    }),
  );
  // An unreadable record never claims a link: the download stays on offer.
  const card = desktopCardState({
    challengeWaiting: false,
    connection,
    presence: presenceView.type === "items" ? presenceView.items : undefined,
  });
  return card.type === "connected" || card.type === "outdated";
};

const AppRow = ({
  action,
  app,
  description,
  icon,
  onPoint,
  title,
}: {
  action: ReactNode;
  app: OnboardingApp;
  description: string;
  icon: ReactNode;
  onPoint: DownloadStepProps["onPoint"];
  title: string;
}) => (
  <li>
    <IconRow
      actions={action}
      media={<ListItemMedia>{icon}</ListItemMedia>}
      onPoint={() => onPoint(app)}
      title={title}
    >
      <ListItemDescription variant="paragraph">
        {description}
      </ListItemDescription>
    </IconRow>
  </li>
);

/** The way to the desktop app from a device it does not run on: its page in
 *  stella, handed to the computer it is for. */
const DesktopLink = () => {
  const t = useTranslations();
  const router = useRouter();
  const url = new URL(
    router.buildLocation({ to: "/settings/account/connections" }).href,
    window.location.origin,
  ).href;
  if (!("share" in navigator)) {
    return (
      <CopyControl
        label={t("common.copyLink")}
        size="sm"
        text={url}
        variant="outline"
      />
    );
  }
  const share = async () => {
    const shared = await Result.tryPromise(
      async () =>
        await navigator.share({
          title: t("settings.account.security.desktopApp"),
          url,
        }),
    );
    // Closing the share sheet is an answer, not a failure.
    if (Result.isOk(shared) || isDismissed(shared.error.cause)) {
      return;
    }
    getAnalytics().captureError(shared.error, {
      fingerprintKey: "DesktopLink.share:failure",
      scope: { type: "handler", handlerId: "DesktopLink.share:failure" },
    });
    notifyUserError(shared.error, t("onboarding.shareLinkFailed"));
  };
  return (
    <Button
      onClick={() => detached(share(), "download-step.share-desktop-link")}
      size="sm"
      variant="outline"
    >
      {t("onboarding.shareLink")}
    </Button>
  );
};

const isDismissed = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "AbortError";
