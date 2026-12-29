import type { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { downloadPercent } from "./harness-install-status";
import type {
  HarnessInstallFailure,
  HarnessInstallState,
} from "./harness-install-status";

/**
 * One managed agent CLI's install: its progress, the installed version, or
 * what failed, and the action that moves it on.
 */
export const harnessInstallLine = ({
  t,
  secondary,
  signingIn,
  disabledReason,
  name,
  state,
  onInstall,
  onCancel,
}: {
  secondary: boolean;
  signingIn: boolean;
  t: ReturnType<typeof useTranslations<"agentSubscriptions">>;
  /** Why nothing can be installed yet; the install buttons are off with it. */
  disabledReason?: string | undefined;
  /** The CLI's product name, never translated. */
  name: string;
  state: HarnessInstallState;
  onInstall: () => void;
  onCancel: (operationId: string) => void;
}) => {
  if (state.state === "ready") {
    return { detail: t("install.ready", { name, version: state.active }) };
  }
  if (state.state === "downloading" || state.state === "verifying") {
    const operationId = state.operationId;
    return {
      separate: signingIn,
      message: (
        <span role="status" className="tabular-nums">
          {state.state === "downloading"
            ? t("install.downloading", {
                name,
                version: state.version,
                percent: downloadPercent(state),
              })
            : t("install.verifying", { name, version: state.version })}
        </span>
      ),
      action: (
        <Button
          onClick={() => {
            onCancel(operationId);
          }}
          variant="outline"
        >
          {signingIn ? t("install.cancel") : t("cancel")}
        </Button>
      ),
    };
  }
  const failed = state.state === "failed";
  return {
    message: failed ? (
      <span role="alert" className="text-destructive-foreground">
        {t(FAILURE_MESSAGES[state.reason], { name })}
        {state.active === null
          ? null
          : ` ${t("install.activeStays", { version: state.active })}`}
      </span>
    ) : (
      t("install.notInstalled", { name })
    ),
    action: (
      <Button
        disabled={disabledReason !== undefined}
        disabledReason={disabledReason}
        onClick={onInstall}
        variant={failed || secondary ? "outline" : "default"}
      >
        {failed ? t("install.retry") : t("install.install")}
      </Button>
    ),
  };
};
export type InstallLine = ReturnType<typeof harnessInstallLine> | null;

const FAILURE_MESSAGES = {
  download_failed: "install.failure.download",
  oversize: "install.failure.verification",
  incomplete: "install.failure.download",
  digest_mismatch: "install.failure.verification",
  archive_rejected: "install.failure.verification",
  probe_failed: "install.failure.verification",
  storage: "install.failure.storage",
  corrupt_install: "install.failure.storage",
} as const satisfies Record<HarnessInstallFailure, `install.failure.${string}`>;
