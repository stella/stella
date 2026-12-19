import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import {
  Dialog,
  DIALOG_MOBILE_LAYOUT,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useMountEffect } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import type { DesktopAccountSnapshot } from "../shared/rpc";
import type { ClipboardGroup } from "./clipboard-types";

export type PinAction =
  | {
      type: "publishPins";
      groupId: string;
      groups: ClipboardGroup[];
      revision: number;
    }
  | { type: "removePins" };

type ConnectedAccount = Extract<
  DesktopAccountSnapshot,
  { status: "connected" }
>;
type Phase =
  | { status: "checking" }
  | {
      status: "error";
      message: "accountFailed" | "accountRequired" | "failed" | "removeFailed";
    }
  | { status: "ready" | "sending"; linked: ConnectedAccount }
  | { status: "removed" };

export const ClipboardPinDialog = ({
  action,
  onClose,
}: {
  action: PinAction;
  onClose: () => void;
}) => {
  const t = useTranslations("clipboard");
  const dialog = useTranslations("dialog");
  const [phase, setPhase] = useState<Phase>({ status: "checking" });
  const [groupIds, setGroupIds] = useState(() =>
    action.type === "publishPins" ? [action.groupId] : [],
  );

  const mounted = useRef(false);
  useMountEffect(() => {
    mounted.current = true;
    const stop = subscribeDesktopEvent({
      event: "desktop-account-changed",
      handler: onClose,
      onError: () => {
        if (mounted.current) {
          setPhase({ status: "error", message: "accountFailed" });
        }
      },
      onSubscribed: () => {
        void Result.tryPromise(async () =>
          invoke<DesktopAccountSnapshot>("account_get_state"),
        ).then((result) => {
          if (!mounted.current) {
            return undefined;
          }
          if (Result.isError(result)) {
            setPhase({ status: "error", message: "accountFailed" });
          } else if (result.value.status === "connected") {
            setPhase({ status: "ready", linked: result.value });
          } else {
            setPhase({ status: "error", message: "accountRequired" });
          }
          return undefined;
        });
      },
    });
    return () => {
      mounted.current = false;
      stop();
    };
  });

  const remove = action.type === "removePins";
  const sending = phase.status === "sending";
  const empty = !remove && groupIds.length === 0;
  const confirm = async () => {
    if (phase.status !== "ready" || empty) {
      return;
    }
    const { linked } = phase;
    setPhase({ status: "sending", linked });
    const target = {
      expectedIdentity: linked.identity,
      expectedServer: linked.server,
    };
    switch (action.type) {
      case "removePins": {
        const result = await Result.tryPromise(async () =>
          invoke("clipboard_remove_pins", target),
        );
        setPhase(
          Result.isOk(result)
            ? { status: "removed" }
            : { status: "error", message: "removeFailed" },
        );
        return;
      }
      case "publishPins": {
        const result = await Result.tryPromise(async () =>
          invoke("clipboard_publish_pins", {
            ...target,
            groupIds,
            revision: action.revision,
          }),
        );
        if (!mounted.current) {
          return;
        }
        if (Result.isError(result)) {
          setPhase({ status: "error", message: "failed" });
          return;
        }
        onClose();
        return;
      }
    }
  };

  const reviewing = phase.status === "ready" || sending;
  const label = remove ? t("pinSync.remove") : t("pinSync.publish");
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
        className="max-w-xl"
        mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
        showCloseButton={false}
      >
        {action.type === "publishPins" ? (
          <DialogFormState
            dirty={
              phase.status === "ready" &&
              (groupIds.length !== 1 || groupIds[0] !== action.groupId)
            }
            onDiscard={() => setGroupIds([action.groupId])}
          />
        ) : null}
        <DialogHeader className="p-5 pb-0">
          <DialogTitle>{label}</DialogTitle>
        </DialogHeader>
        <DialogPanel className="space-y-3 p-5 pt-3 text-sm">
          {phase.status === "checking" ? (
            <p role="status">{t("pinSync.checking")}</p>
          ) : null}
          {phase.status === "error" ? (
            <p className="text-destructive-foreground" role="alert">
              {t(`pinSync.${phase.message}`)}
            </p>
          ) : null}
          {phase.status === "removed" ? (
            <p role="status">{t("pinSync.removed")}</p>
          ) : null}
          {reviewing ? (
            <>
              <p className="font-medium wrap-anywhere">
                <BidiText as="span" direction="ltr">
                  {phase.linked.account.email}
                </BidiText>
                {" · "}
                <BidiText as="span" direction="ltr">
                  {phase.linked.server}
                </BidiText>
              </p>
              <p>
                {dialog("organizationName")} ·{" "}
                <BidiText as="span" direction="ltr">
                  {phase.linked.identity.organizationId}
                </BidiText>
              </p>
              {action.type === "removePins" ? (
                <p>{t("pinSync.removeDescription")}</p>
              ) : (
                <>
                  <p>
                    {t("pinSync.scope")} {t("pinSync.snapshot")}
                  </p>
                  <fieldset disabled={sending}>
                    <legend className="sr-only">{t("groups")}</legend>
                    <div className="grid grid-cols-1 gap-1">
                      {action.groups.map((group) => (
                        <Label
                          className="hover:bg-muted min-h-11 cursor-pointer gap-2 rounded-lg px-2"
                          key={group.id}
                        >
                          <Checkbox
                            checked={groupIds.includes(group.id)}
                            disabled={sending}
                            onCheckedChange={(checked) => {
                              setGroupIds((current) =>
                                checked
                                  ? [...current, group.id]
                                  : current.filter((id) => id !== group.id),
                              );
                            }}
                          />
                          <BidiText as="span" className="min-w-0 wrap-anywhere">
                            {group.name}
                          </BidiText>
                        </Label>
                      ))}
                    </div>
                  </fieldset>
                </>
              )}
            </>
          ) : null}
        </DialogPanel>
        <DialogFooter className="px-5 pb-5" variant="bare">
          <DialogClose render={<Button type="button" variant="ghost" />}>
            {reviewing && !sending ? t("cancel") : t("close")}
          </DialogClose>
          {reviewing ? (
            <Button
              disabled={empty}
              disabledReason={t("pinSync.choose")}
              loading={sending}
              onClick={() => {
                void confirm().catch(() => {
                  setPhase({
                    status: "error",
                    message: remove ? "removeFailed" : "failed",
                  });
                });
              }}
              variant={remove ? "destructive" : "default"}
            >
              {label}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
