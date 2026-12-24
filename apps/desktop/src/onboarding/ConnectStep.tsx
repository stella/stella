import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { TruncatedText } from "@stll/ui/truncated-text";

import { StellaAppIcon } from "../shared/StellaAppIcon";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { ConnectScene } from "./SetupScenes";
import type { ConnectionState } from "./SetupScenes";
import type { StepProps } from "./step-props";
import { StepFooter } from "./StepFooter";

type LinkedAccount = { email: string; name: string | null };

export const ConnectStep = ({ onBack, onContinue, snapshot }: StepProps) => {
  const t = useTranslations("onboarding");
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [account, setAccount] = useState<LinkedAccount | null>(null);

  useExternalSyncEffect(() => {
    if (!snapshot.linked) {
      return undefined;
    }
    let disposed = false;
    void Result.tryPromise(async () =>
      invoke<unknown>("account_get_state"),
    ).then((result) => {
      if (!disposed && Result.isOk(result)) {
        setAccount(linkedAccount(result.value));
      }
      return undefined;
    });
    return () => {
      disposed = true;
    };
  }, [snapshot.linked]);

  const signIn = async () => {
    setFailed(false);
    setWaiting(false);
    const result = await Result.tryPromise(async () =>
      invoke("open_stella_account"),
    );
    if (Result.isError(result)) {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
        window: DESKTOP_TELEMETRY_WINDOWS.onboarding,
      });
      setFailed(true);
      return;
    }
    setWaiting(true);
  };

  let connection: ConnectionState = waiting ? "waiting" : "apart";
  if (snapshot.linked) {
    connection = "joined";
  }

  return (
    <>
      <ConnectScene connection={connection} />
      <h1 className="text-3xl font-light tracking-tight">
        {t("connectTitle")}
      </h1>
      <p className="text-muted-foreground mt-2 max-w-md text-sm leading-relaxed">
        {t("connectWhy")}
      </p>
      <div className="bg-card mt-5 flex items-center gap-3 rounded-xl border px-4 py-3">
        <StellaAppIcon className="size-9 rounded-lg" />
        <div className="min-w-0 flex-1">
          {snapshot.linked && account ? (
            <TruncatedText
              className="text-sm font-medium"
              render={<BidiText as="p" />}
            >
              {account.name ?? account.email}
            </TruncatedText>
          ) : (
            <TruncatedText className="text-sm font-medium" render={<p />}>
              {snapshot.linked
                ? t("connectConnected")
                : t("connectNotConnected")}
            </TruncatedText>
          )}
          {snapshot.linked ? null : (
            <p className="text-muted-foreground text-sm text-pretty">
              {waiting ? t("connectWaiting") : t("connectBody")}
            </p>
          )}
          {snapshot.linked && account?.name ? (
            <TruncatedText
              className="text-muted-foreground text-sm"
              render={<BidiText as="p" direction="ltr" />}
            >
              {account.email}
            </TruncatedText>
          ) : null}
        </div>
        {/* Without a name to stand beside, the row's title says it. */}
        {snapshot.linked && account ? (
          <span className="text-success-foreground text-sm font-medium">
            {t("connectConnected")}
          </span>
        ) : null}
      </div>
      {failed ? (
        <p className="text-destructive-foreground mt-3 text-sm" role="alert">
          {t("connectFailed")}
        </p>
      ) : null}
      <StepFooter
        onBack={onBack}
        // One main action, always here: signing in, then going on.
        primary={
          snapshot.linked
            ? { label: t("continue"), onAct: onContinue }
            : {
                label: t("connectSignIn"),
                onAct: () => {
                  void signIn();
                },
              }
        }
        secondary={
          snapshot.linked ? null : { label: t("skip"), onAct: onContinue }
        }
      />
    </>
  );
};

function linkedAccount(value: unknown): LinkedAccount | null {
  if (
    typeof value !== "object" ||
    value === null ||
    !("status" in value) ||
    value.status !== "connected" ||
    !("account" in value) ||
    typeof value.account !== "object" ||
    value.account === null ||
    !("email" in value.account) ||
    typeof value.account.email !== "string"
  ) {
    return null;
  }
  const name =
    "name" in value.account && typeof value.account.name === "string"
      ? value.account.name
      : null;
  return { email: value.account.email, name };
}
