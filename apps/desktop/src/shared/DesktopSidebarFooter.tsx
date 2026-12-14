import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Avatar, AvatarFallback, AvatarImage } from "@stll/ui/avatar";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { getInitials } from "@stll/ui/initials";
import { ListItemStatus } from "@stll/ui/list";
import type { StatusTone } from "@stll/ui/list";
import { StellaMark } from "@stll/ui/stella-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import { accountAvatar } from "../mainview/account-presentation";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { subscribeDesktopEvent } from "./desktop-events";
import { DesktopAppearanceMenuButton } from "./DesktopAppearanceMenu";

const ACCOUNT_CHANGED_EVENT = "desktop-account-changed";

export type DisplayIdentity =
  | {
      status: "connected";
      /** The member's name, or their email when they have none. */
      name: string;
      avatar: string | null;
    }
  | { status: "reconnectRequired" }
  | { status: "expired" }
  | { status: "disconnected" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isDisplayIdentity = (value: unknown): value is DisplayIdentity => {
  if (!isRecord(value) || typeof value["status"] !== "string") {
    return false;
  }
  switch (value["status"]) {
    case "connected":
      return (
        typeof value["name"] === "string" &&
        (value["avatar"] === null || typeof value["avatar"] === "string")
      );
    case "reconnectRequired":
    case "expired":
    case "disconnected":
      return true;
    default:
      return false;
  }
};

/** Loads the read-only display identity for non-settings windows and keeps it
 *  in sync with `desktop-account-changed`. */
export const useDisplayIdentity = (): DisplayIdentity | null => {
  const [identity, setIdentity] = useState<DisplayIdentity | null>(null);

  useExternalSyncEffect(() => {
    let active = true;
    // Read once listening, so no change between the read and the
    // subscription is missed; each read answers in order of asking.
    let asked = 0;
    const read = async () => {
      asked += 1;
      const ask = asked;
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("account_get_display_identity"),
      );
      if (!active || ask !== asked) {
        return;
      }
      if (Result.isError(result)) {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          ...rejectionReason(result.error.cause),
          window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
        });
        return;
      }
      if (isDisplayIdentity(result.value)) {
        setIdentity(result.value);
      }
    };
    const stop = subscribeDesktopEvent<unknown>({
      event: ACCOUNT_CHANGED_EVENT,
      handler: () => {
        void read();
      },
      onSubscribed: () => {
        void read();
      },
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
        });
      },
    });
    return () => {
      active = false;
      stop();
    };
  }, []);

  return identity;
};

type FooterStatusKey =
  "accountLinked" | "connectionExpired" | "reconnectNeeded" | "notConnected";

const STATUS_META = {
  connected: { key: "accountLinked", tone: "success" },
  disconnected: { key: "notConnected", tone: "neutral" },
  expired: { key: "connectionExpired", tone: "warning" },
  reconnectRequired: { key: "reconnectNeeded", tone: "warning" },
} as const satisfies Record<
  DisplayIdentity["status"],
  { key: FooterStatusKey; tone: StatusTone }
>;

/** What the footer shows of the linked account: a name, a picture and one
 *  status word. Settings and Transcribe each say it from what they read. */
export type SidebarAccount = {
  /** `null` names the app instead: nothing is linked. */
  name: string | null;
  avatar: string | null;
  /** `null` while there is nothing to say yet. */
  status: { tone: StatusTone; label: string } | null;
};

/** The Transcribe window's account, from its read-only identity. */
export const useIdentityAccount = (
  identity: DisplayIdentity | null,
): SidebarAccount => {
  const t = useTranslations("settings");
  if (identity === null) {
    return { avatar: null, name: null, status: null };
  }
  const meta = STATUS_META[identity.status];
  const connected = identity.status === "connected" ? identity : null;
  return {
    avatar: connected === null ? null : accountAvatar(connected.avatar),
    name: connected?.name ?? null,
    status: { label: t(meta.key), tone: meta.tone },
  };
};

/**
 * The sidebar's foot in every desktop window that has one: who this computer
 * is linked as (opening where the account is managed) and the appearance.
 * The status is one word with its dot, so it reads whole in the narrowest
 * sidebar; the host is on General.
 */
export const DesktopSidebarFooter = ({
  account,
  onOpenAccount,
}: {
  account: SidebarAccount;
  onOpenAccount: () => void;
}) => {
  const t = useTranslations("settings");
  const [appearanceError, setAppearanceError] = useState<string | null>(null);
  const name = account.name ?? t("stellaDesktop");
  return (
    <div
      className="border-sidebar-border flex shrink-0 flex-col gap-0.5 border-t pt-2"
      data-slot="sidebar-footer"
    >
      <Button
        className="h-auto w-full min-w-0 justify-start gap-2 px-2 py-1.5 text-start font-normal sm:h-auto"
        data-sidebar-account=""
        onClick={onOpenAccount}
        variant="ghost"
      >
        <Avatar className="size-7 border">
          {account.avatar === null ? null : (
            <AvatarImage alt="" src={account.avatar} />
          )}
          <AvatarFallback className="text-2xs">
            {account.name === null ? (
              <StellaMark className="size-3.5" />
            ) : (
              getInitials(account.name)
            )}
          </AvatarFallback>
        </Avatar>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <TruncatedText className="block text-xs font-semibold">
            {name}
          </TruncatedText>
          {account.status === null ? null : (
            // The status word is never cut: a long one wraps under its dot.
            <ListItemStatus
              className="items-start text-xs text-pretty whitespace-normal [&>span:first-child]:mt-1.5"
              data-slot="sidebar-account-status"
              tone={account.status.tone}
            >
              <span className="min-w-0">{account.status.label}</span>
            </ListItemStatus>
          )}
        </span>
      </Button>
      <DesktopAppearanceMenuButton labelled onError={setAppearanceError} />
      {appearanceError === null ? null : (
        <p className="text-destructive-foreground px-2 text-xs" role="alert">
          {appearanceError}
        </p>
      )}
    </div>
  );
};
