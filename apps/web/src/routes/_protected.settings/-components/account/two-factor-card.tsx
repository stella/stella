import { useState } from "react";
import type { ReactNode } from "react";

import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { renderSVG } from "uqr";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { ShieldCheckIcon } from "@stll/ui/icons";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@stll/ui/input-otp";
import { ItemRow } from "@stll/ui/rows";
import { stellaToast } from "@stll/ui/toast";

import { CopyControl } from "@/components/copy-control";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SecretInput } from "@/components/secret-input";
import { linkedAccountsOptions } from "@/lib/account/queries";
import { twoFactorRequirementKeys } from "@/lib/account/two-factor-requirement";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { authClient, isTwoFactorEnabledUser } from "@/lib/auth-client";
import { sessionOptions } from "@/lib/auth-query-options";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { APIError, HTTP_TOO_MANY_REQUESTS, toAPIError } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { downloadFile } from "@/lib/utils";

const ERROR_CAPTURE = {
  enable: {
    fingerprintKey: "EnableTwoFactorDialog:failure",
    scope: { type: "handler", handlerId: "EnableTwoFactorDialog:failure" },
  },
  verify: {
    fingerprintKey: "EnableTwoFactorDialog:failure-2",
    scope: { type: "handler", handlerId: "EnableTwoFactorDialog:failure-2" },
  },
  backup: {
    fingerprintKey: "EnableTwoFactorDialog:failure-3",
    scope: { type: "handler", handlerId: "EnableTwoFactorDialog:failure-3" },
  },
} as const;

const TOTP_LENGTH = 6;
const HTTP_BAD_REQUEST = 400;
const BACKUP_CODES_FILE_NAME = "stella-backup-codes.txt";

export const TwoFactorCard = () => {
  const t = useTranslations();
  const { id: userId } = useAuthenticatedUser();
  const { data: session } = useSuspenseQuery(sessionOptions);
  const enabled = isTwoFactorEnabledUser(session?.user);
  const [isEnableOpen, setIsEnableOpen] = useState(false);
  const [isDisableOpen, setIsDisableOpen] = useState(false);
  const [isRegenerateOpen, setIsRegenerateOpen] = useState(false);

  // Better Auth still requires the account password on 2FA enable/disable/
  // backup-code management for users who have a credential (password) account
  // — `allowPasswordless` only waives it for users with no password. In this
  // app that is the self-host bootstrap admin; passwordless email-OTP users
  // have no credential account and need no password. Detect it per-user so the
  // dialogs below collect the password only when the plugin will demand it,
  // while keeping the fresh-email-OTP step-up as the gate.
  const isAnyDialogOpen = isEnableOpen || isDisableOpen || isRegenerateOpen;
  const accountsQuery = useQuery({
    ...linkedAccountsOptions(userId),
    // Account-type detection is only needed once a management dialog opens;
    // fetching lazily keeps the settings routes' network manifest unchanged.
    enabled: isAnyDialogOpen,
  });
  // `undefined` while the lazily-fetched account list is still unresolved (a
  // dialog was just opened). The three dialogs below must treat "unknown"
  // as distinct from "no password needed": starting a password-gated action
  // before the account type is known could otherwise fire the plugin call
  // without a password for a credential account.
  const accountsView = queryView(accountsQuery, { isEmpty: () => false });
  const requiresPassword =
    accountsView.type === "items" && accountsView.refetchError === undefined
      ? accountsView.items.some(
          (account) => account.providerId === "credential",
        )
      : undefined;

  // Transactional email is optional, and a deployment without it cannot send
  // the emailed confirmation step. A credential account can use its password
  // instead; the API refuses passwordless enrollment because the active session
  // alone is not an independent step-up. `undefined` while unresolved, like
  // `requiresPassword`.
  const capabilitiesQuery = useQuery({
    ...authCapabilitiesOptions,
    enabled: isAnyDialogOpen,
  });
  const capabilitiesView = queryView(capabilitiesQuery);
  const canEmailConfirmationCode =
    capabilitiesView.type === "items" &&
    capabilitiesView.refetchError === undefined
      ? capabilitiesView.items.transactionalEmail
      : undefined;

  return (
    <>
      <ItemRow
        media={{ type: "icon", icon: ShieldCheckIcon }}
        title={t("settings.account.twoFactor.authenticatorApp")}
        description={t("settings.account.twoFactor.description")}
        status={
          enabled
            ? { tone: "ok", label: t("knowledge.mcp.on") }
            : { tone: "inactive", label: t("knowledge.mcp.off") }
        }
        actions={
          enabled
            ? [
                {
                  kind: "button",
                  label: t("settings.account.twoFactor.regenerateBackupCodes"),
                  onPress: () => setIsRegenerateOpen(true),
                },
                {
                  kind: "destructive-dialog",
                  label: t("settings.account.twoFactor.disable"),
                  onOpen: () => setIsDisableOpen(true),
                },
              ]
            : [
                {
                  kind: "button",
                  primary: true,
                  label: t("common.turnOn"),
                  onPress: () => setIsEnableOpen(true),
                },
              ]
        }
      />
      <EnableTwoFactorDialog
        queryFeedback={
          <>
            {" "}
            <QueryViewFeedback view={accountsView} />{" "}
            <QueryViewFeedback view={capabilitiesView} />{" "}
          </>
        }
        canEmailConfirmationCode={canEmailConfirmationCode}
        onOpenChange={setIsEnableOpen}
        open={isEnableOpen}
        requiresPassword={requiresPassword}
      />
      <DisableTwoFactorDialog
        queryFeedback={<QueryViewFeedback view={accountsView} />}
        onOpenChange={setIsDisableOpen}
        open={isDisableOpen}
        requiresPassword={requiresPassword}
      />
      <RegenerateBackupCodesDialog
        queryFeedback={<QueryViewFeedback view={accountsView} />}
        onOpenChange={setIsRegenerateOpen}
        open={isRegenerateOpen}
        requiresPassword={requiresPassword}
      />
    </>
  );
};

/**
 * Structural narrowing for the untyped `$fetch` response of
 * `/two-factor/generate-backup-codes` (see the call site for why the typed
 * client method cannot be used). better-auth always returns
 * `{ backupCodes: string[] }` on 200; anything else is exceptional.
 */
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const extractBackupCodes = (data: unknown): string[] => {
  const backupCodes =
    typeof data === "object" && data !== null && "backupCodes" in data
      ? data.backupCodes
      : null;
  if (!isStringArray(backupCodes)) {
    panic("Unexpected response from backup code regeneration");
  }
  return backupCodes;
};

/**
 * Structural narrowing for the untyped `$fetch` response of
 * `/two-factor/enable` (see the call site for why the typed client method
 * cannot be used). better-auth always returns `{ totpURI, backupCodes }` for
 * a `method: "totp"` enrollment; anything else is exceptional.
 */
const extractTotpEnrollment = (
  data: unknown,
): { totpURI: string; backupCodes: string[] } => {
  const totpURI =
    typeof data === "object" && data !== null && "totpURI" in data
      ? data.totpURI
      : null;
  const backupCodes =
    typeof data === "object" && data !== null && "backupCodes" in data
      ? data.backupCodes
      : null;
  if (typeof totpURI !== "string" || !isStringArray(backupCodes)) {
    panic("Unexpected response from TOTP enrollment");
  }
  return { totpURI, backupCodes };
};

/**
 * Toasts the right message for a failed 2FA management call. Only a rejected
 * OTP (the gate's `400`) reads as "invalid code"; rate limits are already
 * surfaced by the auth client's shared `429` handler, and any other failure
 * (e.g. a `500`) shows its converted message instead of a misleading
 * invalid-code toast.
 *
 * Takes the already-resolved `invalidCodeMessage` string rather than the
 * `useTranslations` function: typing a `t` parameter as
 * `ReturnType<typeof useTranslations>` forces the full translation-key union to
 * instantiate at every call site here, which trips TS2590 (union too complex).
 */
const showManagementMutationError = (
  error: Parameters<typeof toAuthClientError>[0],
  invalidCodeMessage: string,
): void => {
  if (error.status === HTTP_TOO_MANY_REQUESTS) {
    return;
  }
  if (error.status === HTTP_BAD_REQUEST) {
    notifyUserProblem("expected", invalidCodeMessage);
    return;
  }
  const authError = toAuthClientError(error);
  notifyUserError(authError, authError.message);
};

const getTotpSecret = (totpURI: string): string | null => {
  try {
    return new URL(totpURI).searchParams.get("secret");
  } catch {
    return null;
  }
};

const downloadBackupCodes = (codes: readonly string[]) => {
  downloadFile(
    new Blob([codes.join("\n")], { type: "text/plain" }),
    BACKUP_CODES_FILE_NAME,
    "non-word",
  );
};

const BackupCodesList = ({ codes }: { codes: readonly string[] }) => {
  const t = useTranslations();

  return (
    <div className="flex flex-col gap-3">
      <div
        className="bg-muted grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-md p-3 font-mono text-sm tabular-nums"
        dir="ltr"
      >
        {codes.map((code) => (
          <span key={code}>{code}</span>
        ))}
      </div>
      <div className="flex gap-2">
        <CopyControl
          label={t("settings.account.twoFactor.copyAllCodes")}
          size="sm"
          text={codes.join("\n")}
          variant="outline"
        />
        <Button
          onClick={() => downloadBackupCodes(codes)}
          size="sm"
          variant="outline"
        >
          {t("settings.account.twoFactor.downloadCodes")}
        </Button>
      </div>
    </div>
  );
};

type EnableStep = "confirm" | "code" | "setup" | "verify" | "codes";

type TotpEnrollment = { totpURI: string; backupCodes: string[] };

const EnableTwoFactorDialog = ({
  canEmailConfirmationCode,
  onOpenChange,
  open,
  requiresPassword,
  queryFeedback,
}: {
  queryFeedback: ReactNode;
  // `undefined` until the capability lookup resolves; see the parent's comment
  // on `canEmailConfirmationCode`.
  canEmailConfirmationCode: boolean | undefined;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  // `undefined` until the account-type lookup resolves; see the parent's
  // comment on `requiresPassword`.
  requiresPassword: boolean | undefined;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { email } = useAuthenticatedUser();
  const [step, setStep] = useState<EnableStep>("confirm");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [enrollment, setEnrollment] = useState<TotpEnrollment | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setStep("confirm");
      setCode("");
      setPassword("");
      setEnrollment(null);
    }
  };

  const sendEnableOtpMutation = useMutation({
    mutationFn: async () => {
      const res = await api.me["two-factor"]["send-otp"].post({
        action: "enable",
      });
      if (res.error) {
        throw toAPIError(res.error);
      }
    },
    onSuccess: () => {
      setStep("code");
      stellaToast.add({
        title: t("settings.account.otpSentSuccess"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(
        error,
        APIError.is(error) ? error.message : t("errors.actionFailed"),
      );
      analytics.captureError(error, ERROR_CAPTURE.enable);
    },
  });

  const enableMutation = useMutation({
    mutationFn: async ({
      code: submittedCode,
      password: submittedPassword,
    }: {
      code: string;
      password: string;
    }) => {
      // `authClient.twoFactor.enable`'s typed body has no `otp` field (the
      // server's `before` hook validates it separately from the plugin's own
      // schema — see `requireTwoFactorManageOtp` in apps/api/src/lib/auth.ts),
      // so this calls the underlying `$fetch` directly with the raw path,
      // mirroring the disable and regenerate dialogs. Better Auth's own
      // `enable` endpoint additionally requires the account password for
      // credential accounts; omit it for passwordless users. `otp` is absent
      // on a deployment that cannot email one; only credential accounts can
      // use that fallback because the plugin independently verifies password.
      const { data, error } = await authClient.$fetch("/two-factor/enable", {
        method: "POST",
        body: {
          method: "totp",
          ...(submittedCode === "" ? {} : { otp: submittedCode }),
          ...(requiresPassword ? { password: submittedPassword } : {}),
        },
      });

      if (error) {
        showManagementMutationError(error, t("auth.twoFactor.invalidCode"));
        throw toAuthClientError(error);
      }

      return extractTotpEnrollment(data);
    },
    onSuccess: (data) => {
      setCode("");
      setEnrollment(data);
      setStep("setup");
    },
    onError: (error) => {
      // The confirmation code is single-use and is spent by the attempt that
      // failed, so the entered one can never work again. Return to the first
      // step, where the same button requests a fresh code (and where a
      // rejected password can be retyped).
      setCode("");
      setStep("confirm");
      analytics.captureError(error, ERROR_CAPTURE.verify);
    },
  });

  const verifyMutation = useMutation({
    mutationFn: async (submittedCode: string) => {
      const { error } = await authClient.twoFactor.verifyTotp({
        code: submittedCode,
      });

      if (error) {
        setCode("");
        notifyUserError(
          error,
          error.code === "INVALID_CODE"
            ? t("auth.twoFactor.invalidCode")
            : t("errors.actionFailed"),
        );
        throw toAuthClientError(error);
      }
    },
    onSuccess: async () => {
      setStep("codes");
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: sessionOptions.queryKey,
        }),
        // An organization that required it admits the account from now on.
        queryClient.invalidateQueries({
          queryKey: twoFactorRequirementKeys.all(),
        }),
      ]);
      stellaToast.add({
        title: t("settings.account.twoFactor.enabledSuccess"),
        type: "success",
      });
    },
    onError: (error) => {
      analytics.captureError(error, ERROR_CAPTURE.backup);
    },
  });

  const totpURI = enrollment?.totpURI ?? null;
  const backupCodes = enrollment?.backupCodes ?? null;
  const secret = totpURI ? getTotpSecret(totpURI) : null;
  const qrSvg = totpURI ? renderSVG(totpURI, { pixelSize: 6 }) : null;
  const qrImageSrc = qrSvg
    ? `data:image/svg+xml,${encodeURIComponent(qrSvg)}`
    : null;

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogPopup>
        {queryFeedback}
        <DialogFormState
          dirty={
            step === "setup" ||
            step === "verify" ||
            step === "codes" ||
            code !== "" ||
            password !== ""
          }
        />
        <DialogHeader>
          <DialogTitle>{t("session.twoFactor.setUp")}</DialogTitle>
          {step === "confirm" && canEmailConfirmationCode && (
            <DialogDescription>
              {t.rich("settings.account.twoFactor.enableOtpIntro", {
                emailAddress: email,
                email: (chunks) => <bdi className="break-all">{chunks}</bdi>,
              })}
            </DialogDescription>
          )}
          {step === "code" && (
            <DialogDescription>
              {t("settings.account.twoFactor.enableOtpDescription")}
            </DialogDescription>
          )}
          {step === "setup" && (
            <DialogDescription>
              {t("settings.account.twoFactor.scanQrDescription")}
            </DialogDescription>
          )}
          {step === "verify" && (
            <DialogDescription>
              {t("settings.account.twoFactor.enterCodeToConfirm")}
            </DialogDescription>
          )}
        </DialogHeader>
        {step === "confirm" && requiresPassword === true && (
          <div className="flex flex-col gap-2 px-6 pb-2">
            <SecretInput
              aria-label={t("auth.password")}
              autoComplete="current-password"
              autoFocus
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("auth.password")}
              value={password}
            />
          </div>
        )}
        <div className="flex flex-col gap-4 px-6 pb-6">
          {step === "code" && (
            <div className="mx-auto flex w-fit flex-col items-stretch gap-2">
              <InputOTP
                aria-label={t("settings.account.enterOtp")}
                autoFocus
                maxLength={TOTP_LENGTH}
                onChange={setCode}
                onComplete={(nextCode: string) => {
                  setCode(nextCode);
                  enableMutation.mutate({ code: nextCode, password });
                }}
                value={code}
              >
                <InputOTPGroup>
                  <InputOTPSlot index={0} />
                  <InputOTPSlot index={1} />
                  <InputOTPSlot index={2} />
                  <InputOTPSlot index={3} />
                  <InputOTPSlot index={4} />
                  <InputOTPSlot index={5} />
                </InputOTPGroup>
              </InputOTP>
            </div>
          )}
          {step === "setup" && qrImageSrc && (
            <div className="flex flex-col items-center gap-3">
              <img
                alt={t("settings.account.twoFactor.scanQrDescription")}
                className="size-48 rounded-md p-3"
                src={qrImageSrc}
              />
              {secret && (
                <div className="flex flex-col items-center gap-1">
                  <span className="text-muted-foreground text-xs">
                    {t("settings.account.twoFactor.manualSetupKey")}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <code
                      className="bg-muted rounded-sm px-2 py-1 font-mono text-sm"
                      dir="ltr"
                    >
                      {secret}
                    </code>
                    <CopyControl size="xs" text={secret} variant="ghost" />
                  </div>
                </div>
              )}
            </div>
          )}
          {step === "verify" && (
            <div className="mx-auto flex w-fit flex-col items-stretch gap-2">
              <InputOTP
                aria-label={t("settings.account.enterOtp")}
                autoFocus
                maxLength={TOTP_LENGTH}
                onChange={setCode}
                onComplete={(nextCode: string) => {
                  setCode(nextCode);
                  verifyMutation.mutate(nextCode);
                }}
                value={code}
              >
                <InputOTPGroup>
                  <InputOTPSlot index={0} />
                  <InputOTPSlot index={1} />
                  <InputOTPSlot index={2} />
                  <InputOTPSlot index={3} />
                  <InputOTPSlot index={4} />
                  <InputOTPSlot index={5} />
                </InputOTPGroup>
              </InputOTP>
            </div>
          )}
          {step === "codes" && backupCodes && (
            <div className="flex flex-col gap-3">
              <p className="text-sm font-medium">
                {t("settings.account.twoFactor.backupCodesTitle")}
              </p>
              <p className="text-muted-foreground text-sm">
                {t("settings.account.twoFactor.backupCodesDescription")}
              </p>
              <BackupCodesList codes={backupCodes} />
            </div>
          )}
        </div>
        <DialogFooter>
          {step === "codes" ? (
            <DecisionBar
              footer
              main={
                <Button
                  onClick={() => handleOpenChange(false)}
                  variant="default"
                >
                  {t("settings.account.twoFactor.backupCodesSavedConfirm")}
                </Button>
              }
            />
          ) : (
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                (step === "confirm" ? (
                  <Button
                    key="confirm"
                    disabled={
                      requiresPassword === undefined ||
                      canEmailConfirmationCode === undefined ||
                      (requiresPassword && password.length === 0)
                    }
                    disabledReason={
                      requiresPassword === undefined ||
                      canEmailConfirmationCode === undefined
                        ? t("common.loading")
                        : t("common.enterPassword")
                    }
                    loading={
                      sendEnableOtpMutation.isPending ||
                      enableMutation.isPending
                    }
                    onClick={() => {
                      if (canEmailConfirmationCode) {
                        sendEnableOtpMutation.mutate();
                        return;
                      }
                      enableMutation.mutate({ code: "", password });
                    }}
                    variant="default"
                  >
                    {canEmailConfirmationCode
                      ? t("settings.account.sendOtpCode")
                      : t("settings.account.twoFactor.enable")}
                  </Button>
                ) : null) ??
                (step === "code" ? (
                  <Button
                    key="code"
                    disabled={
                      code.length !== TOTP_LENGTH || enableMutation.isPending
                    }
                    disabledReason={
                      enableMutation.isPending
                        ? t("common.verifying")
                        : t("common.enterVerificationCode")
                    }
                    loading={enableMutation.isPending}
                    onClick={() => enableMutation.mutate({ code, password })}
                    variant="default"
                  >
                    {t("common.verify")}
                  </Button>
                ) : null) ??
                (step === "setup" ? (
                  <Button
                    key="setup"
                    disabled={!qrSvg}
                    disabledReason={t("common.loading")}
                    onClick={() => setStep("verify")}
                    variant="default"
                  >
                    {t("common.next")}
                  </Button>
                ) : null) ??
                (step === "verify" ? (
                  <Button
                    key="verify"
                    disabled={
                      code.length !== TOTP_LENGTH || verifyMutation.isPending
                    }
                    disabledReason={
                      verifyMutation.isPending
                        ? t("common.verifying")
                        : t("common.enterVerificationCode")
                    }
                    loading={verifyMutation.isPending}
                    onClick={() => verifyMutation.mutate(code)}
                  >
                    {t("common.verify")}
                  </Button>
                ) : null)
              }
            />
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type DisableStep = "confirm" | "code";

const DisableTwoFactorDialog = ({
  onOpenChange,
  open,
  requiresPassword,
  queryFeedback,
}: {
  queryFeedback: ReactNode;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  // `undefined` until the account-type lookup resolves; see the parent's
  // comment on `requiresPassword`.
  requiresPassword: boolean | undefined;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<DisableStep>("confirm");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setStep("confirm");
      setCode("");
      setPassword("");
    }
  };

  const sendDisableOtpMutation = useMutation({
    mutationFn: async () => {
      const res = await api.me["two-factor"]["send-otp"].post({
        action: "disable",
      });
      if (res.error) {
        throw toAPIError(res.error);
      }
    },
    onSuccess: () => {
      setStep("code");
      stellaToast.add({
        title: t("settings.account.otpSentSuccess"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(
        error,
        APIError.is(error) ? error.message : t("errors.actionFailed"),
      );
      analytics.captureError(error, {
        fingerprintKey: "DisableTwoFactorDialog:failure",
        scope: { type: "handler", handlerId: "DisableTwoFactorDialog:failure" },
      });
    },
  });

  const disableMutation = useMutation({
    mutationFn: async ({
      code: submittedCode,
      password: submittedPassword,
    }: {
      code: string;
      password: string;
    }) => {
      // `authClient.twoFactor.disable`'s typed body has no `otp` field (the
      // server's `before` hook validates it separately from the plugin's own
      // schema — see `requireTwoFactorManageOtp` in apps/api/src/lib/auth.ts),
      // so this calls the underlying `$fetch` directly with the raw path.
      // Better Auth's own `disable` endpoint additionally requires the
      // account password for credential accounts (see `shouldRequirePassword`
      // in node_modules/better-auth/dist/utils/password.mjs); omit it for
      // passwordless users, mirroring the enable dialog.
      const { error } = await authClient.$fetch("/two-factor/disable", {
        method: "POST",
        body: requiresPassword
          ? { otp: submittedCode, password: submittedPassword }
          : { otp: submittedCode },
      });

      if (error) {
        showManagementMutationError(error, t("auth.twoFactor.invalidCode"));
        throw toAuthClientError(error);
      }
    },
    onSuccess: async () => {
      handleOpenChange(false);
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
      stellaToast.add({
        title: t("settings.account.twoFactor.disabledSuccess"),
        type: "success",
      });
    },
    onError: (error) => {
      // Single-use code, spent by the failed attempt: go back to the step that
      // requests a fresh one instead of leaving an input nothing can satisfy.
      setCode("");
      setStep("confirm");
      analytics.captureError(error, {
        fingerprintKey: "DisableTwoFactorDialog:failure-2",
        scope: {
          type: "handler",
          handlerId: "DisableTwoFactorDialog:failure-2",
        },
      });
    },
  });

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogPopup>
        {queryFeedback}
        <DialogFormState
          dirty={code !== "" || password !== ""}
          onDiscard={() => {
            setCode("");
            setPassword("");
          }}
        />
        <DialogHeader>
          <DialogTitle>
            {t("settings.account.twoFactor.disableConfirmTitle")}
          </DialogTitle>
          <DialogDescription>
            {step === "confirm"
              ? t("settings.account.twoFactor.disableConfirmDescription")
              : t("settings.account.twoFactor.disableOtpDescription")}
          </DialogDescription>
        </DialogHeader>
        {step === "confirm" && requiresPassword === true && (
          <div className="flex flex-col gap-2 px-6 pb-2">
            <SecretInput
              aria-label={t("auth.password")}
              autoComplete="current-password"
              autoFocus
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("auth.password")}
              value={password}
            />
          </div>
        )}
        {step === "code" && (
          <div className="mx-auto flex w-fit flex-col items-stretch gap-2 px-6 pb-2">
            <InputOTP
              aria-label={t("settings.account.enterOtp")}
              autoFocus
              maxLength={TOTP_LENGTH}
              onChange={setCode}
              onComplete={(nextCode: string) => {
                setCode(nextCode);
                disableMutation.mutate({ code: nextCode, password });
              }}
              value={code}
            >
              <InputOTPGroup>
                <InputOTPSlot index={0} />
                <InputOTPSlot index={1} />
                <InputOTPSlot index={2} />
                <InputOTPSlot index={3} />
                <InputOTPSlot index={4} />
                <InputOTPSlot index={5} />
              </InputOTPGroup>
            </InputOTP>
          </div>
        )}
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              (step === "confirm" ? (
                <Button
                  key="confirm"
                  disabled={
                    requiresPassword === undefined ||
                    (requiresPassword && password.length === 0)
                  }
                  disabledReason={
                    requiresPassword === undefined
                      ? t("common.loading")
                      : t("common.enterPassword")
                  }
                  loading={sendDisableOtpMutation.isPending}
                  onClick={() => sendDisableOtpMutation.mutate()}
                  variant="destructive"
                >
                  {t("settings.account.twoFactor.disable")}
                </Button>
              ) : null) ??
              (step === "code" ? (
                <Button
                  key="code"
                  disabled={
                    code.length !== TOTP_LENGTH || disableMutation.isPending
                  }
                  disabledReason={
                    disableMutation.isPending
                      ? t("common.verifying")
                      : t("common.enterVerificationCode")
                  }
                  loading={disableMutation.isPending}
                  onClick={() => disableMutation.mutate({ code, password })}
                  variant="destructive"
                >
                  {t("common.verify")}
                </Button>
              ) : null)
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type RegenerateStep = "confirm" | "code" | "codes";

const RegenerateBackupCodesDialog = ({
  onOpenChange,
  open,
  requiresPassword,
  queryFeedback,
}: {
  queryFeedback: ReactNode;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  // `undefined` until the account-type lookup resolves; see the parent's
  // comment on `requiresPassword`.
  requiresPassword: boolean | undefined;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const [step, setStep] = useState<RegenerateStep>("confirm");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setStep("confirm");
      setCode("");
      setPassword("");
      setCodes(null);
    }
  };

  const sendOtpMutation = useMutation({
    mutationFn: async () => {
      const res = await api.me["two-factor"]["send-otp"].post({
        action: "generate-backup-codes",
      });
      if (res.error) {
        throw toAPIError(res.error);
      }
    },
    onSuccess: () => {
      setStep("code");
      stellaToast.add({
        title: t("settings.account.otpSentSuccess"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(
        error,
        APIError.is(error) ? error.message : t("errors.actionFailed"),
      );
      analytics.captureError(error, {
        fingerprintKey: "RegenerateBackupCodesDialog:failure",
        scope: {
          type: "handler",
          handlerId: "RegenerateBackupCodesDialog:failure",
        },
      });
    },
  });

  const regenerateMutation = useMutation({
    mutationFn: async ({
      code: submittedCode,
      password: submittedPassword,
    }: {
      code: string;
      password: string;
    }) => {
      // `authClient.twoFactor.generateBackupCodes`'s typed body has no `otp`
      // field (the server's `before` hook validates it separately from the
      // plugin's own schema — see `requireTwoFactorManageOtp` in
      // apps/api/src/lib/auth.ts), so this calls the underlying `$fetch`
      // directly with the raw path and narrows the response structurally.
      // Better Auth's own `generate-backup-codes` endpoint additionally
      // requires the account password for credential accounts (see
      // `shouldRequirePassword` in
      // node_modules/better-auth/dist/utils/password.mjs); omit it for
      // passwordless users, mirroring the enable and disable dialogs.
      const { data, error } = await authClient.$fetch(
        "/two-factor/generate-backup-codes",
        {
          method: "POST",
          body: requiresPassword
            ? { otp: submittedCode, password: submittedPassword }
            : { otp: submittedCode },
        },
      );

      if (error) {
        showManagementMutationError(error, t("auth.twoFactor.invalidCode"));
        throw toAuthClientError(error);
      }

      return extractBackupCodes(data);
    },
    onSuccess: (backupCodes) => {
      setStep("codes");
      setCodes(backupCodes);
      stellaToast.add({
        title: t("settings.account.twoFactor.backupCodesRegenerated"),
        type: "success",
      });
    },
    onError: (error) => {
      // Single-use code, spent by the failed attempt: go back to the step that
      // requests a fresh one instead of leaving an input nothing can satisfy.
      setCode("");
      setStep("confirm");
      analytics.captureError(error, {
        fingerprintKey: "RegenerateBackupCodesDialog:failure-2",
        scope: {
          type: "handler",
          handlerId: "RegenerateBackupCodesDialog:failure-2",
        },
      });
    },
  });

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogPopup>
        {queryFeedback}
        <DialogFormState
          dirty={code !== "" || password !== ""}
          onDiscard={() => {
            setCode("");
            setPassword("");
          }}
        />
        <DialogHeader>
          <DialogTitle>
            {t("settings.account.twoFactor.regenerateConfirmTitle")}
          </DialogTitle>
          {step !== "codes" && (
            <DialogDescription>
              {step === "confirm"
                ? t("settings.account.twoFactor.regenerateConfirmDescription")
                : t("settings.account.twoFactor.regenerateOtpDescription")}
            </DialogDescription>
          )}
        </DialogHeader>
        {step === "confirm" && requiresPassword === true && (
          <div className="flex flex-col gap-2 px-6 pb-2">
            <SecretInput
              aria-label={t("auth.password")}
              autoComplete="current-password"
              autoFocus
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("auth.password")}
              value={password}
            />
          </div>
        )}
        {step === "code" && (
          <div className="mx-auto flex w-fit flex-col items-stretch gap-2 px-6 pb-2">
            <InputOTP
              aria-label={t("settings.account.enterOtp")}
              autoFocus
              maxLength={TOTP_LENGTH}
              onChange={setCode}
              onComplete={(nextCode: string) => {
                setCode(nextCode);
                regenerateMutation.mutate({ code: nextCode, password });
              }}
              value={code}
            >
              <InputOTPGroup>
                <InputOTPSlot index={0} />
                <InputOTPSlot index={1} />
                <InputOTPSlot index={2} />
                <InputOTPSlot index={3} />
                <InputOTPSlot index={4} />
                <InputOTPSlot index={5} />
              </InputOTPGroup>
            </InputOTP>
          </div>
        )}
        {step === "codes" && codes && (
          <div className="flex flex-col gap-3 px-6 pb-6">
            <BackupCodesList codes={codes} />
          </div>
        )}
        <DialogFooter>
          {step === "codes" ? (
            <DecisionBar
              footer
              main={
                <Button onClick={() => handleOpenChange(false)}>
                  {t("common.done")}
                </Button>
              }
            />
          ) : (
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                (step === "confirm" ? (
                  <Button
                    key="confirm"
                    disabled={
                      requiresPassword === undefined ||
                      (requiresPassword && password.length === 0)
                    }
                    disabledReason={
                      requiresPassword === undefined
                        ? t("common.loading")
                        : t("common.enterPassword")
                    }
                    loading={sendOtpMutation.isPending}
                    onClick={() => sendOtpMutation.mutate()}
                    variant="destructive"
                  >
                    {t("settings.account.twoFactor.regenerateBackupCodes")}
                  </Button>
                ) : null) ??
                (step === "code" ? (
                  <Button
                    key="code"
                    disabled={
                      code.length !== TOTP_LENGTH ||
                      regenerateMutation.isPending
                    }
                    disabledReason={
                      regenerateMutation.isPending
                        ? t("common.verifying")
                        : t("common.enterVerificationCode")
                    }
                    loading={regenerateMutation.isPending}
                    onClick={() =>
                      regenerateMutation.mutate({ code, password })
                    }
                    variant="destructive"
                  >
                    {t("common.verify")}
                  </Button>
                ) : null)
              }
            />
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
