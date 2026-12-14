import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Avatar, AvatarFallback, AvatarImage } from "@stll/ui/avatar";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { MonitorIcon, MoonIcon, SunIcon } from "@stll/ui/icons";
import { ListItemStatus } from "@stll/ui/list";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";
import { StellaMark } from "@stll/ui/stella-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DESKTOP_APPEARANCES, isDesktopAppearance } from "./desktop-appearance";
import type { DesktopAppearance } from "./desktop-appearance";
import { subscribeDesktopEvent } from "./desktop-events";
import { useDesktopAppearance } from "./use-desktop-appearance";

const ACCOUNT_CHANGED_EVENT = "desktop-account-changed";

export type DisplayIdentity =
  | {
      status: "connected";
      name: string | null;
      email: string;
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
        typeof value["email"] === "string" &&
        (value["name"] === null || typeof value["name"] === "string") &&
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

const initialsOf = (name: string | null, email: string): string | null => {
  const source = (name ?? email).trim();
  if (source === "") {
    return null;
  }
  const parts = source.split(/\s+/u).filter((part) => part !== "");
  const first = parts.at(0)?.slice(0, 1) ?? "";
  const second = parts.length > 1 ? (parts.at(-1)?.slice(0, 1) ?? "") : "";
  return `${first}${second}`.toUpperCase() || null;
};

/** Loads the read-only display identity for non-settings windows and keeps it
 *  in sync with `desktop-account-changed`. */
export const useDisplayIdentity = (): DisplayIdentity | null => {
  const [identity, setIdentity] = useState<DisplayIdentity | null>(null);

  useExternalSyncEffect(() => {
    let active = true;
    const refresh = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("account_get_display_identity"),
      );
      if (active && Result.isOk(result) && isDisplayIdentity(result.value)) {
        setIdentity(result.value);
      }
    };
    void refresh();
    const stop = subscribeDesktopEvent<unknown>({
      event: ACCOUNT_CHANGED_EVENT,
      handler: () => {
        void refresh();
      },
      onError: () => undefined,
    });
    return () => {
      active = false;
      stop();
    };
  }, []);

  return identity;
};

const APPEARANCE_ICONS = {
  dark: MoonIcon,
  light: SunIcon,
  system: MonitorIcon,
} as const satisfies Record<DesktopAppearance, typeof MonitorIcon>;

const AppearanceIcon = ({ appearance }: { appearance: DesktopAppearance }) => {
  const Icon = APPEARANCE_ICONS[appearance];
  return <Icon aria-hidden="true" className="size-3.5" />;
};

const failureMessage = (cause: unknown, fallback: string): string => {
  if (cause instanceof Error && cause.message.trim() !== "") {
    return cause.message;
  }
  if (typeof cause === "string" && cause.trim() !== "") {
    return cause;
  }
  return fallback;
};

/** Compact 3-way appearance switcher (`Match system` / `Light` / `Dark`) synced
 *  across all desktop windows via `set_desktop_appearance`. */
export const DesktopAppearanceMenuButton = ({
  onError,
  labelled = false,
}: {
  onError?: (message: string | null) => void;
  /** Names the choice beside the icon, for a row of its own. */
  labelled?: boolean;
}) => {
  const t = useTranslations("settings");
  const { appearance, adopt } = useDesktopAppearance();

  const choose = async (next: DesktopAppearance) => {
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("set_desktop_appearance", { appearance: next }),
    );
    if (Result.isError(result)) {
      onError?.(failureMessage(result.error.cause, t("errorUpdateAppearance")));
      return;
    }
    if (!isDesktopAppearance(result.value)) {
      onError?.(t("errorUpdateAppearance"));
      return;
    }
    adopt(result.value);
    onError?.(null);
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          labelled ? (
            <Button
              className="text-muted-foreground w-full justify-start gap-2 px-2 font-normal"
              size="xs"
              variant="ghost"
            />
          ) : (
            <Button
              aria-label={t("appearance.title")}
              className="shrink-0"
              size="icon-xs"
              variant="ghost"
            />
          )
        }
      >
        <AppearanceIcon appearance={appearance} />
        {labelled ? t("appearance.title") : null}
      </MenuTrigger>
      <MenuPopup align="end" className="w-44" side="top">
        <MenuGroup>
          <MenuGroupLabel>{t("appearance.title")}</MenuGroupLabel>
          <MenuRadioGroup
            onValueChange={(value) => {
              if (isDesktopAppearance(value) && value !== appearance) {
                void choose(value);
              }
            }}
            value={appearance}
          >
            {DESKTOP_APPEARANCES.map((choice) => (
              <MenuRadioItem closeOnClick key={choice} value={choice}>
                {t(`appearance.choices.${choice}`)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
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
  { key: FooterStatusKey; tone: "success" | "warning" | "neutral" }
>;

const statusMeta = (identity: DisplayIdentity) => STATUS_META[identity.status];

/** Shared sidebar footer for desktop windows: signed-in identity on the left
 *  (opens Settings when clicked) and a quick appearance toggle on the right. */
export const DesktopSidebarFooter = ({
  identity,
  onOpenSettings,
}: {
  identity: DisplayIdentity | null;
  onOpenSettings: () => void;
}) => {
  const t = useTranslations("settings");
  const [appearanceError, setAppearanceError] = useState<string | null>(null);
  const connected = identity?.status === "connected" ? identity : null;
  const label = connected
    ? connected.name?.trim() || connected.email
    : t("stellaDesktop");
  const initials = connected
    ? initialsOf(connected.name, connected.email)
    : null;
  const meta = identity === null ? null : statusMeta(identity);

  return (
    <div className="border-sidebar-border mt-auto flex shrink-0 flex-col gap-1 border-t px-2.5 py-2">
      <div className="flex items-center gap-1">
        <Button
          className="h-auto min-w-0 flex-1 justify-start gap-2 px-1.5 py-1 text-start font-normal sm:h-auto"
          data-sidebar-account=""
          onClick={onOpenSettings}
          variant="ghost"
        >
          <Avatar className="size-7 border">
            {connected?.avatar ? (
              <AvatarImage alt="" src={connected.avatar} />
            ) : null}
            <AvatarFallback className="text-2xs">
              {initials ?? <StellaMark className="size-3.5" />}
            </AvatarFallback>
          </Avatar>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <TruncatedText className="block text-xs font-semibold">
              {label}
            </TruncatedText>
            {meta === null ? null : (
              <ListItemStatus
                className="text-2xs flex w-full min-w-0"
                data-slot="sidebar-account-status"
                tone={meta.tone}
              >
                <TruncatedText>{t(meta.key)}</TruncatedText>
              </ListItemStatus>
            )}
          </span>
        </Button>
        <DesktopAppearanceMenuButton onError={setAppearanceError} />
      </div>
      {appearanceError === null ? null : (
        <p className="text-destructive-foreground px-1.5 text-xs" role="alert">
          {appearanceError}
        </p>
      )}
    </div>
  );
};
