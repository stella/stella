import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { TruncatedText } from "@stll/ui/truncated-text";

import { StellaAppIcon } from "../shared/StellaAppIcon";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { isConnectedAccount } from "./onboarding-types";
import type { ConnectedAccount } from "./onboarding-types";
import { ConnectScene } from "./SetupScenes";
import type { ConnectionState } from "./SetupScenes";
import type { StepProps } from "./step-props";
import { StepFooter } from "./StepFooter";

type AccountState =
  | { status: "loading" }
  | { status: "failed" }
  | { account: ConnectedAccount; status: "ready" };

const LOADING = { status: "loading" } as const satisfies AccountState;

/** Reads the connected account, again whenever asked to. */
const useConnectedAccount = () => {
  const [state, setState] = useState<AccountState>(LOADING);
  const [attempt, setAttempt] = useState(0);

  useExternalSyncEffect(() => {
    let disposed = false;
    void Result.tryPromise(async () =>
      invoke<unknown>("onboarding_get_account"),
    ).then((result) => {
      if (disposed) {
        return undefined;
      }
      if (Result.isError(result) || !isConnectedAccount(result.value)) {
        reportDesktopError({
          code: Result.isError(result)
            ? DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed
            : DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          window: DESKTOP_TELEMETRY_WINDOWS.onboarding,
        });
        setState({ status: "failed" });
        return undefined;
      }
      setState({ account: result.value, status: "ready" });
      return undefined;
    });
    return () => {
      disposed = true;
    };
  }, [attempt]);

  const retry = () => {
    setState(LOADING);
    setAttempt((current) => current + 1);
  };
  return { retry, state };
};

export const ConnectStep = ({ onBack, onContinue, snapshot }: StepProps) => {
  const t = useTranslations("onboarding");
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);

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
      <Heading level={1} variant="display">
        {t("connectTitle")}
      </Heading>
      <p className="text-muted-foreground mt-2 max-w-md text-sm leading-relaxed">
        {t("connectWhy")}
      </p>
      <div className="bg-card mt-5 flex items-center gap-3 rounded-xl border px-4 py-3">
        <StellaAppIcon className="size-9 rounded-lg" />
        {snapshot.linked ? (
          <ConnectedRow />
        ) : (
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t("connectNotConnected")}</p>
            <p className="text-muted-foreground text-sm text-pretty">
              {waiting ? t("connectWaiting") : t("connectBody")}
            </p>
          </div>
        )}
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

/** Lives as long as the connection, so what it read of one account is gone
 *  before another is connected. */
const ConnectedRow = () => {
  const t = useTranslations("onboarding");
  const { retry, state } = useConnectedAccount();
  switch (state.status) {
    case "loading":
      return (
        <p className="min-w-0 flex-1 text-sm font-medium">
          {t("connectConnected")}
        </p>
      );
    case "failed":
      return (
        <>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t("connectConnected")}</p>
            <p
              className="text-destructive-foreground text-sm text-pretty"
              role="alert"
            >
              {t("connectAccountUnread")}
            </p>
          </div>
          <Button className="shrink-0" onClick={retry} variant="outline">
            {t("tryAgain")}
          </Button>
        </>
      );
    case "ready":
      return (
        <>
          <div className="min-w-0 flex-1">
            <TruncatedText
              className="text-sm font-medium"
              render={<BidiText as="p" />}
            >
              {state.account.name}
            </TruncatedText>
            <TruncatedText
              className="text-muted-foreground text-sm"
              render={<BidiText as="p" />}
            >
              {state.account.organization}
            </TruncatedText>
          </div>
          <span className="text-success-foreground text-sm font-medium">
            {t("connectConnected")}
          </span>
        </>
      );
    default:
      state satisfies never;
      return panic("Unknown account state");
  }
};
