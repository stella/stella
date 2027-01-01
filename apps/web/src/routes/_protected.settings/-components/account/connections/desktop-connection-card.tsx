import { type ReactNode, useSyncExternalStore } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { useMountEffect } from "@stll/ui/effects";
import { DownloadIcon, LinkIcon, MonitorIcon } from "@stll/ui/icons";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import { ItemRow, type RowAction, type RowState } from "@stll/ui/rows";
import { SettingsSection } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { env } from "@/env";
import {
  desktopCardState,
  offersDesktopSetup,
} from "@/features/desktop/desktop-connection-card.logic";
import type { DesktopCardState } from "@/features/desktop/desktop-connection-card.logic";
import type { DesktopLinkApproval } from "@/features/desktop/desktop-connection-store.logic";
import { DESKTOP_LINK_REFUSAL_MESSAGE } from "@/features/desktop/desktop-link-refusal";
import { desktopPresenceOptions } from "@/features/desktop/desktop-presence";
import { useDesktopAccountConnection } from "@/features/desktop/use-desktop-account-connection";
import { useHydrationSafeDesktopPlatform } from "@/hooks/use-hydration-safe-desktop-platform";
import { pageStays } from "@/lib/account/page-stays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  captureDesktopAccountLink,
  hasDesktopAccountChallenge,
  openDesktopUrl,
} from "@/lib/desktop-bridge";
import { DESKTOP_INSTALLERS } from "@/lib/desktop-downloads";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";

const noopSubscribe = () => () => undefined;
const serverHost = () => window.location.host;
const noServerHost = () => "";

// The bridge holds the challenge the desktop app left for this tab; the card
// re-reads it whenever a capture or a connect attempt may have changed it.
const CHALLENGE_CHANGED_EVENT = "stella:desktop-account-challenge-changed";
const subscribeToChallenge = (onChange: () => void) => {
  window.addEventListener(CHALLENGE_CHANGED_EVENT, onChange);
  return () => {
    window.removeEventListener(CHALLENGE_CHANGED_EVENT, onChange);
  };
};
const notifyChallengeChanged = () => {
  window.dispatchEvent(new Event(CHALLENGE_CHANGED_EVENT));
};
const noChallengeOnServer = () => false;

/**
 * The one place a person links stella desktop, a row of Settings →
 * Connections: it says what was found on this computer, which account and
 * server a link would use, and offers the action that moves it forward (and
 * the download while nothing is set up here).
 */
export const DesktopConnectionGroup = ({
  children,
}: {
  children?: ReactNode;
}) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const platform = useHydrationSafeDesktopPlatform();
  const {
    connect,
    state: connection,
    switchAccount,
  } = useDesktopAccountConnection();
  const presenceQuery = useQuery(
    desktopPresenceOptions({
      userId: user.id,
      organizationId: user.activeOrganizationId,
    }),
  );
  const presenceView = queryView(presenceQuery);
  // An unreadable record never claims a link; the card falls back to what it
  // can see on this computer.
  const presence =
    presenceView.type === "items" ? presenceView.items : undefined;
  const challengeWaiting = useSyncExternalStore(
    subscribeToChallenge,
    hasDesktopAccountChallenge,
    noChallengeOnServer,
  );
  const host = useSyncExternalStore(noopSubscribe, serverHost, noServerHost);

  const handleConnect = async (approval: DesktopLinkApproval) => {
    const outcome = await connect(approval);
    // A failed or unproven approval keeps a challenge that is still valid;
    // an expired or consumed one falls back to the install-or-connect offer.
    notifyChallengeChanged();
    // A refusal names its own next step in the status below the card.
    if (
      outcome.status === "started" ||
      outcome.status === "approval-required" ||
      outcome.status === "update-required" ||
      outcome.status === "refused"
    ) {
      return;
    }
    if (outcome.status === "connected") {
      stellaToast.add({ title: t("common.done"), type: "success" });
      detached(
        presenceQuery.refetch(),
        "settings-account-desktop.refresh-presence",
      );
      return;
    }
    // The connection store owns the cause of this failure.
    notifyUserProblem("reported", t("errors.actionFailed"));
  };
  const startConnect = (approval: DesktopLinkApproval) => {
    detached(
      handleConnect(approval),
      "settings-account-desktop.connect-desktop",
    );
  };

  // Capture the native challenge and remove its secret from browser history.
  // The page answers it on its own only when the app on this computer proves
  // the challenge is its own; otherwise the approve button stays.
  useMountEffect(() => {
    captureDesktopAccountLink();
    notifyChallengeChanged();
    if (hasDesktopAccountChallenge()) {
      startConnect("local-proof");
    }
  });

  const card = desktopCardState({ challengeWaiting, connection, presence });

  const onConnect = () => {
    startConnect("explicit");
  };

  const copy = cardCopy(card);
  const identity =
    user.preferredName?.trim() || user.name?.trim() || user.email;

  const setup = offersDesktopSetup(card);
  const action = (): RowAction | undefined => {
    switch (card.type) {
      case "verifying":
      case "opening":
        return {
          kind: "button",
          icon: LeavesAppMark,
          label: t("settings.account.desktopOpenApp"),
          onPress: () => {
            if (card.type === "opening") {
              openDesktopUrl(card.desktopUrl);
            }
          },
        };
      case "approve":
        return {
          kind: "button",
          icon: LinkIcon,
          label: t("common.approve"),
          onPress: onConnect,
          primary: true,
        };
      case "missing":
      case "connected":
      case "outdated":
        return setup
          ? {
              kind: "button",
              label: t("settings.account.desktopConnectInstalled"),
              onPress: onConnect,
            }
          : undefined;
      default:
        card satisfies never;
        return panic("Unhandled desktop action");
    }
  };

  const rowState = (): RowState => {
    switch (connection.status) {
      case "connecting":
        return { type: "pending" };
      case "refused":
        return {
          type: "error",
          message: t(DESKTOP_LINK_REFUSAL_MESSAGE[connection.reason]),
          recovery:
            connection.reason === "account_conflict"
              ? {
                  label: t("settings.account.desktopSwitchAccount"),
                  onRecover: switchAccount,
                }
              : undefined,
        };
      case "error":
        return {
          type: "error",
          message: t("settings.account.desktopConnectFailed"),
          recovery: { label: t("common.retry"), onRecover: onConnect },
        };
      case "update-required":
        return {
          type: "error",
          message: t("workspaces.files.desktopEdit.updateRequiredTitle"),
        };
      case "idle":
      case "opening":
      case "connected":
        return { type: "ready" };
      default:
        connection satisfies never;
        return panic("Unhandled desktop connection state");
    }
  };

  const device =
    (card.type === "connected" || card.type === "outdated") &&
    card.deviceName !== null
      ? t.markup("settings.account.desktopCardDevice", {
          bdi: (chunks) => chunks,
          device: isolatedText(card.deviceName),
        })
      : undefined;
  const detail = t.markup(copy.detailKey, {
    bdi: (chunks) => `\u2066${chunks}\u2069`,
    host,
    identity,
    version:
      card.type === "connected" || card.type === "outdated" ? card.version : "",
  });
  const control = action();
  const [primary, secondary] = DESKTOP_INSTALLERS[platform];
  const setupLabel =
    card.type === "missing" ? t("common.download") : t("common.connect");
  const localLink = card.type === "connected" && card.onThisComputer;
  const content = () => (
    <>
      <ItemRow
        title={t(copy.titleKey)}
        description={[
          device,
          detail,
          requiresAttention
            ? t("settings.account.desktopPrivacyDescription")
            : undefined,
          env.VITE_SELFHOST
            ? t("settings.account.desktopSelfHostDescription")
            : undefined,
        ]
          .filter(Boolean)
          .join("\n")}
        actions={control ? [control] : undefined}
        state={rowState()}
      />
      {setup || connection.status === "update-required" ? (
        <ItemRow
          title={t("common.download")}
          actions={[
            {
              kind: "link",
              icon: DownloadIcon,
              onClick: () => pageStays("download"),
              ...primary,
            },
            {
              kind: "link",
              icon: DownloadIcon,
              onClick: () => pageStays("download"),
              ...secondary,
            },
          ]}
        />
      ) : null}
    </>
  );
  // A challenge or recovery action must be in sight immediately. A record
  // from a different computer never takes away this computer's installers.
  const requiresAttention =
    card.type === "outdated" ||
    card.type === "approve" ||
    card.type === "opening" ||
    card.type === "verifying" ||
    connection.status === "refused" ||
    connection.status === "error" ||
    connection.status === "update-required";
  return (
    <SettingsSection title={t("settings.connections.computer")}>
      {requiresAttention ? (
        content()
      ) : (
        <SettingsFold
          label={t("settings.account.security.desktopApp")}
          icon={MonitorIcon}
          status={localLink ? t("common.connected") : setupLabel}
        >
          <ul>{content()}</ul>
          {localLink && (
            <p className="text-muted-foreground text-sm">
              {t("settings.connections.desktopDisconnect")}
            </p>
          )}
          <p className="text-muted-foreground text-sm">
            {t("settings.account.desktopPrivacyDescription")}
          </p>
        </SettingsFold>
      )}
      {children}
    </SettingsSection>
  );
};

const cardCopy = (card: DesktopCardState) => {
  switch (card.type) {
    case "connected":
      return {
        titleKey: "settings.account.desktopCardConnectedTitle",
        detailKey: card.version
          ? "settings.account.desktopCardConnectedDetail"
          : "settings.account.desktopCardConnectedDetailNoVersion",
      } as const;
    case "outdated":
      return {
        titleKey: "settings.account.desktopCardOutdatedTitle",
        detailKey: "settings.account.desktopCardOutdatedDetail",
      } as const;
    case "approve":
      return {
        titleKey: "settings.account.desktopCardApproveTitle",
        detailKey: "settings.account.desktopCardApproveDetail",
      } as const;
    case "verifying":
    case "opening":
      return {
        titleKey: "settings.account.desktopCardOpeningTitle",
        detailKey: "settings.account.desktopCardOpeningDetail",
      } as const;
    case "missing":
      return {
        titleKey: "settings.account.desktopCardMissingTitle",
        detailKey: "settings.account.desktopCardMissingDetail",
      } as const;
    default:
      card satisfies never;
      return panic("Unhandled desktop card state");
  }
};
