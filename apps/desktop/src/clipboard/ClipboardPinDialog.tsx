import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Checkbox } from "@stll/ui/checkbox";
import {
  Dialog,
  DIALOG_MOBILE_LAYOUT,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useMountEffect } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";
import { Switch } from "@stll/ui/switch";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import type { DesktopAccountSnapshot } from "../shared/rpc";
import type { ClipboardGroup } from "./clipboard-types";

export const ClipboardPinDialog = ({
  groups,
  phase,
  onClose,
}: {
  groups: readonly ClipboardGroup[];
  phase: PinSyncPhase;
  onClose: () => void;
}) => {
  const t = useTranslations("clipboard");
  const ready = phase.status === "ready";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogPopup
        className="max-w-md"
        mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
      >
        <DialogHeader className="p-5">
          <DialogTitle>{t("pinSync.title")}</DialogTitle>
          <DialogDescription>{t("pinSync.description")}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3 p-5 pt-0 text-sm">
          {phase.status === "checking" ? (
            <p role="status">{t("pinSync.checking")}</p>
          ) : null}
          {phase.status === "error" ? (
            <p role="alert">{t(`pinSync.${phase.message}`)}</p>
          ) : null}
          {ready ? (
            <>
              <Label className="flex min-h-11 cursor-pointer justify-between gap-3">
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium">
                    {t("pinSync.device")}
                  </span>
                  <BidiText
                    as="span"
                    direction="ltr"
                    className="text-muted-foreground block wrap-anywhere"
                  >
                    {phase.email}
                  </BidiText>
                </span>
                <Switch
                  aria-label={t("pinSync.device")}
                  checked={phase.sync.enabled}
                  disabled={phase.saving}
                  onCheckedChange={(enabled) =>
                    phase.save({ enabled, groupIds: phase.sync.groupIds })
                  }
                />
              </Label>
              {phase.sync.enabled && phase.sync.status === "failed" ? (
                <p className="text-destructive" role="alert">
                  {t("pinSync.retrying")}
                </p>
              ) : null}
              {phase.sync.enabled && phase.sync.status === "pending" ? (
                <p role="status">{t("pinSync.pending")}</p>
              ) : null}
              <p className="text-muted-foreground text-pretty">
                {t("pinSync.scope")}
              </p>
              {groups.length > 0 ? (
                <fieldset disabled={!phase.sync.enabled || phase.saving}>
                  <legend className="sr-only">{t("groups")}</legend>
                  {groups.map((group) => (
                    <Label key={group.id} variant="choice">
                      <Checkbox
                        checked={phase.sync.groupIds.includes(group.id)}
                        disabled={!phase.sync.enabled || phase.saving}
                        onCheckedChange={(checked) => {
                          const { groupIds } = phase.sync;
                          phase.save({
                            enabled: true,
                            groupIds: checked
                              ? [...groupIds, group.id]
                              : groupIds.filter((id) => id !== group.id),
                          });
                        }}
                      />
                      <BidiText as="span" className="min-w-0 wrap-anywhere">
                        {group.name}
                      </BidiText>
                    </Label>
                  ))}
                </fieldset>
              ) : null}
            </>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};

type PinSettings = { enabled: boolean; groupIds: string[] };
type PinSync = PinSettings & { status: "pending" | "synced" | "failed" };
export type PinSyncPhase =
  | { status: "checking" }
  | {
      status: "error";
      message: "accountFailed" | "accountRequired" | "settingsFailed";
    }
  | {
      status: "ready";
      email: string;
      sync: PinSync;
      saving: boolean;
      save: (settings: PinSettings) => void;
    };

export const usePinSync = (onAccountChange: () => void) => {
  const reconnect = useRef<() => void>(null);
  const [phase, setPhase] = useState<PinSyncPhase>({ status: "checking" });
  useMountEffect(() => {
    let connection = 0;
    let stopSync: (() => void) | undefined;
    const connect = async () => {
      const session = ++connection;
      stopSync?.();
      stopSync = undefined;
      const isActive = () => session === connection;
      const fail = (
        message: Extract<PinSyncPhase, { status: "error" }>["message"],
      ) => {
        if (isActive()) {
          connection += 1;
          setPhase({ status: "error", message });
        }
      };
      const account = await Result.tryPromise(async () => {
        const snapshot =
          await invoke<DesktopAccountSnapshot>("account_get_state");
        return snapshot.status === "connected" ? snapshot : null;
      });
      if (!isActive()) {
        return;
      }
      if (Result.isError(account)) {
        fail("accountFailed");
        return;
      }
      if (account.value === null) {
        fail("accountRequired");
        return;
      }
      const {
        identity,
        server,
        account: { email },
      } = account.value;
      const target = { expectedIdentity: identity, expectedServer: server };
      let generation = 0;
      let saving = false;
      let refreshAfterSave = false;
      // A native event may arrive before the write returns. Read again after
      // the write and ignore any earlier reads still crossing the bridge.
      const update = async (
        settings?: PinSettings & { previousGroupIds: string[] },
      ) => {
        if (!isActive() || saving) {
          return;
        }
        const request = ++generation;
        if (settings) {
          saving = true;
          setPhase((current) =>
            current.status === "ready" ? { ...current, saving: true } : current,
          );
        }
        const result = await Result.tryPromise(async () =>
          settings
            ? invoke<PinSync>("clipboard_set_pin_sync", {
                ...target,
                ...settings,
              })
            : invoke<PinSync>("clipboard_pin_sync_status", target),
        );
        if (!isActive() || generation !== request) {
          return;
        }
        saving = false;
        if (Result.isError(result)) {
          fail("settingsFailed");
          return;
        }
        setPhase({
          status: "ready",
          email,
          sync: result.value,
          saving: false,
          save: (next) => {
            void update({ ...next, previousGroupIds: result.value.groupIds });
          },
        });
        if (refreshAfterSave) {
          refreshAfterSave = false;
          void update();
        }
      };
      stopSync = subscribeDesktopEvent({
        event: "clipboard-pin-sync-changed",
        handler: () => {
          if (saving) {
            refreshAfterSave = true;
          } else {
            void update();
          }
        },
        onSubscribed: () => {
          void update();
        },
        onError: () => fail("settingsFailed"),
      });
    };
    const restart = () => {
      setPhase({ status: "checking" });
      void connect();
    };
    reconnect.current = restart;
    const stopAccount = subscribeDesktopEvent({
      event: "desktop-account-changed",
      handler: () => {
        onAccountChange();
        restart();
      },
      onSubscribed: () => {
        void connect();
      },
      onError: () => {
        if (reconnect.current) {
          connection += 1;
          setPhase({ status: "error", message: "accountFailed" });
        }
      },
    });
    return () => {
      connection += 1;
      reconnect.current = null;
      stopAccount();
      stopSync?.();
    };
  });
  return { phase, retry: () => reconnect.current?.() };
};
