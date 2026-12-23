import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";

import { disconnectStepAfter } from "./disconnect-step";
import type { DisconnectStep } from "./disconnect-step";

type FilesLeftDialogProps = {
  onClose: () => void;
};

const FilesLeftDialog = ({ onClose }: FilesLeftDialogProps) => {
  const t = useTranslations("settings");
  const tDialog = useTranslations("dialog");
  const eraseLeftFiles = async (): Promise<DestructiveConfirmOutcome> => {
    const files = await Result.tryPromise(async () =>
      invoke<unknown>("account_erase_left_files"),
    );
    return Result.isOk(files) && disconnectStepAfter(files.value) === "idle"
      ? "done"
      : { type: "failed", message: t("filesStillLeft") };
  };
  return (
    <DestructiveConfirm
      cancelLabel={tDialog("cancel")}
      confirmLabel={t("tryAgain")}
      description={t("filesLeft")}
      describeFailure={() => t("filesStillLeft")}
      onConfirm={eraseLeftFiles}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      title={t("filesLeftTitle")}
    />
  );
};

type DisconnectDialogProps = {
  step: DisconnectStep;
  onChange: (step: DisconnectStep) => void;
  /** Moves `step` on itself once the account is disconnected. */
  onDisconnect: () => Promise<DestructiveConfirmOutcome>;
};

/** Asks before this computer leaves the account, and says when some of the
 *  account's files could not be deleted from it. */
export const DisconnectDialog = ({
  step,
  onChange,
  onDisconnect,
}: DisconnectDialogProps) => {
  const t = useTranslations("settings");
  const tDialog = useTranslations("dialog");
  const close = () => onChange("idle");
  switch (step) {
    case "idle":
      return null;
    case "asking":
      return (
        <DestructiveConfirm
          cancelLabel={tDialog("cancel")}
          confirmLabel={t("disconnect")}
          description={t("disconnectConfirmation")}
          describeFailure={() => t("errorDisconnectAccount")}
          onConfirm={onDisconnect}
          onOpenChange={(open) => {
            if (!open) {
              close();
            }
          }}
          open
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
