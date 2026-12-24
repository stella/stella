import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { useNativeStatus } from "./AgentSubscriptionsSection";
import {
  isSigningDriverStatus,
  SIGNING_DRIVER_CHANGED_EVENT,
} from "./signing-driver-status";
import type { SigningDriverNotice } from "./signing-driver-status";

const readSigningDriver = async () => invoke<unknown>("signing_driver_get");

/**
 * The PKCS #11 module of a smart card or token whose driver stella desktop
 * does not find on its own. The module is loaded only by the separate
 * helper process that signs PDFs. It renders nothing where the native side
 * refuses the read (any platform but macOS).
 */
export const SigningDriverSection = () => {
  const t = useTranslations("signingDriver");
  const tDialog = useTranslations("dialog");
  const tShortcut = useTranslations("shortcut");
  const [driver, refresh] = useNativeStatus({
    read: readSigningDriver,
    event: SIGNING_DRIVER_CHANGED_EVENT,
    isStatus: isSigningDriverStatus,
  });
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState(false);

  if (driver === null) {
    return null;
  }

  const send = async (command: () => Promise<unknown>) => {
    setFailed(false);
    const result = await Result.tryPromise(command);
    setFailed(Result.isError(result));
    // Shown at once, without waiting for the change event.
    refresh();
  };
  const notice: SigningDriverNotice | null = failed
    ? "action_failed"
    : driver.problem;

  return (
    <SettingsSection>
      <SettingsRow
        description={
          driver.path === null ? (
            t("description")
          ) : (
            <bdi className="wrap-anywhere">{driver.path}</bdi>
          )
        }
        footer={
          notice === null ? null : (
            <p className="text-destructive-foreground text-sm" role="alert">
              {t(`notice.${notice}`)}
            </p>
          )
        }
        title={driver.path === null ? t("title") : t("chosenTitle")}
      >
        {driver.path === null ? null : (
          <Button
            onClick={() => {
              void send(async () => invoke("signing_driver_remove"));
            }}
            variant="ghost"
          >
            {t("remove")}
          </Button>
        )}
        <Button
          disabled={picking}
          disabledReason={tDialog("waitingForFolderSelection")}
          onClick={() => {
            setPicking(true);
            void send(async () => invoke("signing_driver_pick")).then(() => {
              setPicking(false);
              return undefined;
            });
          }}
          variant="outline"
        >
          {driver.path === null ? t("choose") : tShortcut("change")}
        </Button>
      </SettingsRow>
    </SettingsSection>
  );
};
