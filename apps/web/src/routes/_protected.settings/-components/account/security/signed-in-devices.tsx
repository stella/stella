import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { SESSION_SIGN_IN_REVIEW } from "@stll/api-contract/session-sign-ins";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  LaptopIcon,
  type LucideIcon,
  MonitorIcon,
  SmartphoneIcon,
  TabletIcon,
} from "@stll/ui/icons";
import { ItemRow, type RowAction, RowsEmpty, RowsSection } from "@stll/ui/rows";
import { stellaToast } from "@stll/ui/toast";
import { DEVICE_KIND, type DeviceKind } from "@stll/user-agent";

import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient } from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { MEDIUM_DATE_FORMAT } from "@/lib/relative-time";
import { resourceMutation } from "@/lib/workspace-realtime";
import type { SignedInDevice } from "@/routes/_protected.settings/-account.security.logic";
import { useDeviceWording } from "@/routes/_protected.settings/-components/account/security/device-wording";
import { useSignInMap } from "@/routes/_protected.settings/-components/account/security/sign-in-map";
import {
  revealSignInReview,
  SIGN_IN_REVIEW_ID,
} from "@/routes/_protected.settings/-components/account/security/sign-in-review-target";

const DEVICE_KIND_ICON = {
  [DEVICE_KIND.phone]: SmartphoneIcon,
  [DEVICE_KIND.tablet]: TabletIcon,
  [DEVICE_KIND.computer]: LaptopIcon,
  [DEVICE_KIND.desktopApp]: MonitorIcon,
  [DEVICE_KIND.unknown]: LaptopIcon,
} as const satisfies Record<DeviceKind, LucideIcon>;

type SignedInDevicesProps = {
  current: SignedInDevice | undefined;
  others: readonly SignedInDevice[];
};

/** This device, then every other signed-in device with its actions. */
export const SignedInDevices = ({ current, others }: SignedInDevicesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [isOpen, setIsOpen] = useState(false);
  const signOutOthers = useSignOutOthers(() => setIsOpen(false));
  return (
    <>
      <RowsSection
        count={format.number(others.length + (current === undefined ? 0 : 1))}
        action={
          others.length === 0
            ? undefined
            : {
                kind: "button",
                label: t("account.sessions.revokeOtherSessions"),
                onPress: () => setIsOpen(true),
                pending: signOutOthers.isPending,
              }
        }
        title={t("settings.account.security.devicesTitle")}
        footnote={
          others.some(
            ({ location }) =>
              location.type === "known" && location.coordinates !== null,
          )
            ? t("settings.account.security.devicesDescription")
            : undefined
        }
      >
        {current !== undefined && <DeviceRow device={current} current />}
        {current === undefined && others.length === 0 && (
          <RowsEmpty message={t("settings.account.security.noOtherDevices")} />
        )}
        {others.map((device) => (
          <DeviceRow device={device} key={device.id} current={false} />
        ))}
      </RowsSection>
      <Dialog onOpenChange={setIsOpen} open={isOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {t("account.sessions.revokeOtherSessions")}
            </DialogTitle>
            <DialogDescription>
              {t("account.sessions.revokeOtherSessionsConfirm")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  loading={signOutOthers.isPending}
                  onClick={() => signOutOthers.mutate()}
                  variant="destructive"
                >
                  {t("account.sessions.revokeOtherSessions")}
                </Button>
              }
            />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
};

const DeviceRow = ({
  device,
  current,
}: {
  device: SignedInDevice;
  current: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const { deviceLabel, placeLabel } = useDeviceWording();
  const navigate = useNavigate();
  const reviewing = useSearch({
    strict: false,
    select: (search) => search.review === device.id,
  });
  const signOut = useSignOutDevice();
  const [mapOpen, setMapOpen] = useState(false);
  const src = useSignInMap(device.id, mapOpen);
  const name = deviceLabel(device.name);
  const pending = device.review === SESSION_SIGN_IN_REVIEW.pending;
  const place =
    device.location.type === "known"
      ? placeLabel(device.location)
      : t("settings.account.security.unknownLocation");
  const hasMap =
    !current &&
    device.location.type === "known" &&
    device.location.coordinates !== null;
  const address =
    device.ipAddress === null ? [] : [`\u2066${device.ipAddress}\u2069`];
  const approximate = t("settings.account.security.placeApproximate", {
    place,
  });
  const activity =
    device.originClientName === null
      ? relativeTime(device.lastActiveAt)
      : t("account.sessions.signedInFrom", {
          clientName: device.originClientName,
        });
  const lastActivity = hasMap
    ? activity
    : [device.location.type === "known" ? approximate : place, activity].join(
        " · ",
      );
  const description = current
    ? [
        place,
        ...address,
        t("settings.account.security.signedInAt", {
          date: format.dateTime(device.signedInAt, MEDIUM_DATE_FORMAT),
        }),
      ].join(" · ")
    : lastActivity;
  const review = {
    kind: "button",
    label: t("settings.account.security.reviewAction"),
    onPress: () => {
      // A card already open for this device does not mount again.
      if (reviewing) {
        revealSignInReview(
          document.querySelector<HTMLElement>(`#${SIGN_IN_REVIEW_ID}`),
        );
        return;
      }
      detached(
        navigate({
          to: "/settings/account/security",
          search: { review: device.id },
          resetScroll: false,
        }),
        "security.review-device",
      );
    },
  } as const satisfies RowAction;
  const menu = {
    kind: "menu",
    ariaLabel: t("settings.account.security.deviceActions", { device: name }),
    label: t("common.actions"),
    items: [
      ...(pending ? [{ label: review.label, onSelect: review.onPress }] : []),
      {
        ariaLabel: `${t("common.signOut")}: ${name}`,
        label: t("common.signOut"),
        onSelect: () => signOut.mutate(device.id),
      },
    ],
  } as const satisfies RowAction;
  const currentStatus = current
    ? ({ tone: "ok", label: t("settings.account.security.activeNow") } as const)
    : undefined;
  const currentActions = pending ? ([review] as const) : undefined;
  return (
    <ItemRow
      title={name}
      media={{ type: "icon", icon: DEVICE_KIND_ICON[device.kind] }}
      description={description}
      help={
        hasMap
          ? {
              type: "image",
              src,
              onOpenChange: setMapOpen,
              label: place,
              title: t("settings.account.security.mapLabel", { place }),
              content: [approximate, ...address].join(" · "),
            }
          : undefined
      }
      badge={current ? t("settings.account.security.thisDevice") : undefined}
      status={
        pending
          ? {
              tone: "attention",
              label: t("settings.account.security.newBadge"),
            }
          : currentStatus
      }
      state={signOut.isPending ? { type: "pending" } : undefined}
      actions={current ? currentActions : [menu]}
    />
  );
};

/** Signs one device out; its resource contract refreshes the account's lists. */
export const useSignOutDevice = (onSignedOut?: (sessionId: string) => void) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "revokeSession",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (sessionId: string) => {
        const result = await authClient.revokeSessionById({ sessionId });
        readQueryResult(
          result.error
            ? Result.err(toAuthClientError(result.error))
            : Result.ok(undefined),
        );
        // The outcome lands before the refreshed lists drop the device.
        onSignedOut?.(sessionId);
        return sessionId;
      },
    }),
    onSuccess: () => {
      stellaToast.add({ title: t("success.sessionRevoked"), type: "success" });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SignedInDevices:signOut",
        scope: { type: "handler", handlerId: "SignedInDevices:signOut" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

const useSignOutOthers = (onSettled: () => void) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();

  return useMutation({
    mutationFn: resourceMutation({
      mutation: "revokeOtherSessions",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () => {
        const result = await authClient.revokeOtherSessions();
        return readQueryResult(
          result.error
            ? Result.err(toAuthClientError(result.error))
            : Result.ok(result.data),
        );
      },
    }),
    onSuccess: () => {
      stellaToast.add({
        title: t("success.otherSessionsRevoked"),
        type: "success",
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SignedInDevices:signOutOthers",
        scope: { type: "handler", handlerId: "SignedInDevices:signOutOthers" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
    onSettled,
  });
};
