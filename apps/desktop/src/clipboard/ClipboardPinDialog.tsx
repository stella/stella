import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { openPinSnapshot, pinCode } from "@stll/api-contract/pin-sync";
import type { PinGroups } from "@stll/api-contract/pin-sync";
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
import { SecretInput } from "@stll/ui/secret-input";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import type { DesktopAccountSnapshot } from "../shared/rpc";
import type { ClipboardGroup } from "./clipboard-types";
import { decryptPins } from "./open-pins";

export type PinAction =
  | {
      type: "publishPins";
      groupId: string;
      groups: ClipboardGroup[];
      revision: number;
    }
  | { type: "receivePins" }
  | { type: "removePins" };

type ConnectedAccount = Extract<
  DesktopAccountSnapshot,
  { status: "connected" }
>;
type Phase =
  | { status: "checking" }
  | {
      status: "error";
      message:
        | "accountFailed"
        | "accountRequired"
        | "failed"
        | "removeFailed"
        | "unavailable"
        | "unlockFailed";
    }
  | { status: "ready" | "sending"; linked: ConnectedAccount }
  | { status: "open"; groups: PinGroups }
  | { status: "removed" };

const openedPhase = (
  opened: Awaited<ReturnType<typeof openPinSnapshot>>,
): Phase => {
  switch (opened.type) {
    case "open":
      return { status: "open", groups: opened.groups };
    case "unavailable":
      return { status: "error", message: "unavailable" };
    case "failed":
      return { status: "error", message: "unlockFailed" };
    default:
      opened satisfies never;
      return panic("Unknown pin unlock result");
  }
};

const OpenedGroups = ({ groups }: { groups: PinGroups }) => (
  <div className="space-y-4">
    {Object.entries(groups).map(([id, group]) => (
      <section key={id} className="space-y-2">
        <BidiText className="font-medium wrap-anywhere">{group.name}</BidiText>
        {Object.entries(group.pins).map(([index, pin]) => (
          <p
            key={index}
            dir="auto"
            className="bg-muted cursor-text rounded-lg p-3 wrap-anywhere whitespace-pre-wrap select-text"
          >
            {pin}
          </p>
        ))}
      </section>
    ))}
  </div>
);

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

  const receive = action.type === "receivePins";
  const [code, setCode] = useState("");
  const mounted = useRef(false);
  const active = () =>
    mounted.current && document.hasFocus() && !document.hidden;
  useMountEffect(() => {
    mounted.current = true;
    const lock = () => {
      if (receive && mounted.current) {
        mounted.current = false;
        onClose();
      }
    };
    window.addEventListener("blur", lock);
    document.addEventListener("visibilitychange", lock);
    const stop = subscribeDesktopEvent({
      event: "desktop-account-changed",
      handler: () => {
        mounted.current = false;
        onClose();
      },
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
      window.removeEventListener("blur", lock);
      document.removeEventListener("visibilitychange", lock);
      stop();
    };
  });

  const remove = action.type === "removePins";
  const sending = phase.status === "sending";
  const empty = receive
    ? !pinCode.test(code)
    : !remove && groupIds.length === 0;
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
      case "receivePins": {
        setCode("");
        const response = await Result.tryPromise(async () =>
          invoke<unknown>("clipboard_receive_pins", target),
        );
        if (!active()) {
          return;
        }
        if (response.isErr()) {
          setPhase({ status: "error", message: "unlockFailed" });
          return;
        }
        const opened = await openPinSnapshot({
          code,
          owner: linked.identity,
          response: response.value,
          decrypt: decryptPins,
        });
        if (!active()) {
          return;
        }
        setPhase(openedPhase(opened));
        return;
      }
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
  const copy = {
    receivePins: { label: t("pinSync.receive"), failure: "unlockFailed" },
    removePins: { label: t("pinSync.remove"), failure: "removeFailed" },
    publishPins: { label: t("pinSync.publish"), failure: "failed" },
  } as const satisfies Record<
    PinAction["type"],
    { label: string; failure: string }
  >;
  const { label, failure } = copy[action.type];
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
          {phase.status === "open" ? (
            <OpenedGroups groups={phase.groups} />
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
              {action.type === "receivePins" ? (
                <Label className="grid gap-2">
                  {t("pinSync.code")}
                  <SecretInput
                    showValueLabel={t("pinSync.showCode")}
                    hideValueLabel={t("pinSync.hideCode")}
                    dir="ltr"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={64}
                    value={code}
                    disabled={sending}
                    onChange={(event) => setCode(event.currentTarget.value)}
                  />
                </Label>
              ) : null}
              {action.type === "removePins" ? (
                <p>{t("pinSync.removeDescription")}</p>
              ) : null}
              {action.type === "publishPins" ? (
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
              ) : null}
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
              disabledReason={receive ? t("pinSync.code") : t("pinSync.choose")}
              loading={sending}
              onClick={() => {
                void confirm().catch(() => {
                  setPhase({
                    status: "error",
                    message: failure,
                  });
                });
              }}
              variant={remove ? "destructive" : "default"}
            >
              {receive ? t("pinSync.unlock") : label}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
