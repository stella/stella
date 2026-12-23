import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import { ConfirmDialog } from "./ConfirmDialog";
import { disconnectStepAfter } from "./disconnect-step";
import type { DisconnectStep } from "./disconnect-step";

type FilesLeftDialogProps = {
  onClose: () => void;
};

const FilesLeftDialog = ({ onClose }: FilesLeftDialogProps) => {
  const t = useTranslations("settings");
  const [retry, setRetry] = useState<"none" | "running" | "failed">("none");
  // An answer that comes after this dialog closed must not close the next.
  const shown = useRef(false);
  useMountEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  });
  const eraseLeftFiles = async () => {
    if (retry === "running") {
      return;
    }
    setRetry("running");
    const files = await Result.tryPromise(async () =>
      invoke<unknown>("account_erase_left_files"),
    );
    if (!shown.current) {
      return;
    }
    if (Result.isOk(files) && disconnectStepAfter(files.value) === "idle") {
      onClose();
      return;
    }
    setRetry("failed");
  };
  return (
    <ConfirmDialog
      confirmLabel={t("tryAgain")}
      description={retry === "failed" ? t("filesStillLeft") : t("filesLeft")}
      onClose={onClose}
      onConfirm={() => {
        void eraseLeftFiles();
      }}
      title={t("filesLeftTitle")}
    />
  );
};

type DisconnectDialogProps = {
  step: DisconnectStep;
  onChange: (step: DisconnectStep) => void;
  onDisconnect: () => void;
};

/** Asks before this computer leaves the account, and says when some of the
 *  account's files could not be deleted from it. */
export const DisconnectDialog = ({
  step,
  onChange,
  onDisconnect,
}: DisconnectDialogProps) => {
  const t = useTranslations("settings");
  const close = () => onChange("idle");
  switch (step) {
    case "idle":
      return null;
    case "asking":
      return (
        <ConfirmDialog
          confirmLabel={t("disconnect")}
          description={t("disconnectConfirmation")}
          onClose={close}
          onConfirm={onDisconnect}
          title={t("disconnectTitle")}
        />
      );
    case "filesLeft":
      return <FilesLeftDialog onClose={close} />;
    default:
      step satisfies never;
      return panic("Unhandled disconnect step");
  }
};
