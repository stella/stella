import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { IconRow } from "@stll/ui/icon-row";
import {
  AccessibilityIcon,
  BellIcon,
  DictateIcon,
  PowerIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import {
  ListItemDescription,
  ListItemMedia,
  ListItemStatus,
} from "@stll/ui/list";
import { Switch } from "@stll/ui/switch";

import type { Permission, PermissionRow as Row } from "../shared/permissions";

const PERMISSION_COPY = {
  accessibility: {
    description: "permissionAccessibilityDescription",
    label: "permissionAccessibility",
  },
  microphone: {
    description: "permissionMicrophoneDescription",
    label: "permissionMicrophone",
  },
  notifications: {
    description: "permissionNotificationsDescription",
    label: "notifications",
  },
  openAtLogin: {
    description: "startOnLoginDescription",
    label: "startOnLogin",
  },
} as const satisfies Record<Permission, { description: string; label: string }>;

const PERMISSION_ICONS = {
  accessibility: AccessibilityIcon,
  microphone: DictateIcon,
  notifications: BellIcon,
  openAtLogin: PowerIcon,
} as const satisfies Record<Permission, LucideIcon>;

/** Why the permission is asked is read whole: long languages need the room. */
const PURPOSE_LINES = 4;

/** What a row leads with: the icon the system shows for its permission, the
 *  app's own symbol in a list whose other rows have one, or nothing among
 *  settings that have none. */
export type PermissionRowMedia = "none" | "symbol" | "system";

type PermissionRowProps = {
  /** Replaces the usual purpose where one feature asks for the permission. */
  description?: string | undefined;
  onOpenSettings: () => void;
  onRequest: () => void;
  onTurnOff: () => void;
  media: PermissionRowMedia;
  row: Row;
};

/**
 * One permission: an icon tile, what it unlocks, its live status as a dot
 * and a label, and the one action that asks the OS or opens its settings.
 * Open at login is the app's own choice, so it is a switch until macOS says
 * it needs approval in Login Items.
 */
export const PermissionRow = ({
  description,
  media,
  onOpenSettings,
  onRequest,
  onTurnOff,
  row,
}: PermissionRowProps) => {
  const t = useTranslations("settings");
  const copy = PERMISSION_COPY[row.permission];
  const labelId = `permission-${row.permission}-label`;
  const descriptionId = `permission-${row.permission}-description`;
  const usesSwitch =
    row.permission === "openAtLogin" &&
    (row.status === "granted" || row.status === "notDetermined");

  return (
    <PermissionRowFrame
      actions={
        usesSwitch ? (
          <Switch
            aria-describedby={descriptionId}
            aria-labelledby={labelId}
            checked={row.status === "granted"}
            onCheckedChange={(checked) => {
              if (checked) {
                onRequest();
                return;
              }
              onTurnOff();
            }}
          />
        ) : (
          permissionControl({
            labels: {
              allow: t("permissionAllow"),
              allowed: t("permissionAllowed"),
              managed: t("permissionManaged"),
              openSettings: t("permissionOpenSettings"),
              turnedOff: t("permissionTurnedOff"),
            },
            onOpenSettings,
            onRequest,
            row,
          })
        )
      }
      labelId={labelId}
      media={media}
      row={row}
    >
      <ListItemDescription
        id={descriptionId}
        lines={PURPOSE_LINES}
        variant="paragraph"
      >
        {description ?? t(copy.description)}
      </ListItemDescription>
    </PermissionRowFrame>
  );
};

type PermissionRowFrameProps = {
  /** What stands at the row's end. */
  actions: ReactNode;
  /** The lines under the permission's name. */
  children: ReactNode;
  labelId: string;
  media: PermissionRowMedia;
  row: Row;
};

/** A permission's row: its icon and name, the lines under the name, and what
 *  stands at its end. */
export const PermissionRowFrame = ({
  actions,
  children,
  labelId,
  media,
  row,
}: PermissionRowFrameProps) => {
  const t = useTranslations("settings");
  return (
    <IconRow
      actions={actions}
      data-permission={row.permission}
      media={permissionMedia(media, row)}
      title={t(PERMISSION_COPY[row.permission].label)}
      titleId={labelId}
    >
      {children}
    </IconRow>
  );
};

/** The icon System Settings shows for the permission, or the design system's
 *  where the OS has none. */
const permissionMedia = (
  media: PermissionRowMedia,
  { icon, permission }: Row,
) => {
  if (media === "none") {
    return null;
  }
  if (media === "system" && icon !== null) {
    return (
      <img alt="" className="size-8 shrink-0" draggable={false} src={icon} />
    );
  }
  const Icon = PERMISSION_ICONS[permission];
  return (
    <ListItemMedia>
      <Icon />
    </ListItemMedia>
  );
};

type PermissionControlOptions = {
  labels: {
    allow: string;
    allowed: string;
    managed: string;
    openSettings: string;
    turnedOff: string;
  };
  onOpenSettings: () => void;
  onRequest: () => void;
  row: Row;
};

function permissionControl({
  labels,
  onOpenSettings,
  onRequest,
  row,
}: PermissionControlOptions): ReactNode {
  switch (row.status) {
    case "granted":
      return <ListItemStatus tone="success">{labels.allowed}</ListItemStatus>;
    case "notDetermined":
      return (
        <Button onClick={onRequest} variant="outline">
          {labels.allow}
        </Button>
      );
    case "denied":
      return (
        <>
          <ListItemStatus tone="warning">{labels.turnedOff}</ListItemStatus>
          <Button onClick={onOpenSettings} variant="outline">
            {labels.openSettings}
          </Button>
        </>
      );
    case "managed":
      return <ListItemStatus>{labels.managed}</ListItemStatus>;
    case "notApplicable":
      return null;
    default:
      row.status satisfies never;
      return panic("Unknown permission status.");
  }
}
