import { useState } from "react";
import type { ComponentType, ReactNode } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import type {
  AccountSsoIdentity,
  AccountSsoSignInResponse,
} from "@stll/api-contract/sso";
import { AUTH_SOCIAL_PROVIDER_IDS } from "@stll/auth-model";
import { Button } from "@stll/ui/button";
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
import { BuildingIcon, KeyRoundIcon, MailIcon } from "@stll/ui/icons";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@stll/ui/input-otp";
import { ListItemMedia } from "@stll/ui/list";
import { SettingsPanel, SettingsRow } from "@stll/ui/settings";

import {
  type SocialProvider,
  socialProviderName,
  socialProviderSchema,
} from "@/components/auth/access-reset.logic";
import {
  GoogleIcon,
  MicrosoftIcon,
} from "@/components/auth/sign-in-brand-marks";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import {
  accountSsoSignInOptions,
  linkedAccountsOptions,
} from "@/lib/account/queries";
import { useAnalytics } from "@/lib/analytics/provider";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { authClient } from "@/lib/auth-client";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { toAuthClientError } from "@/lib/errors/auth";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useSignInMethodName } from "@/routes/_protected.settings/-components/account/sign-in-method-name";
import {
  SIGN_IN_METHODS_SECTION_ID,
  SignInMethodsGroup,
  SignInMethodsRowsPending,
} from "@/routes/_protected.settings/-components/account/sign-in-methods.pending";
import { SsoBrandMark } from "@/routes/_protected.settings/organization/-components/sso/sso-shared";

type SelectedAccount = { id: string; provider: string };
const CONFIRMATION_CODE_LENGTH = 6;

export const SignInMethods = () => {
  const t = useTranslations();
  const { id } = useAuthenticatedUser();
  const methodName = useSignInMethodName();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const accountsQuery = useQuery(linkedAccountsOptions(id));
  const capabilitiesQuery = useQuery(authCapabilitiesOptions);
  const ssoQuery = useQuery(accountSsoSignInOptions(id));
  const accountsView = queryView(accountsQuery, { isEmpty: () => false });
  const capabilitiesView = queryView(capabilitiesQuery);
  const ssoView = queryView(ssoQuery, { isEmpty: () => false });
  const [selected, setSelected] = useState<SelectedAccount | null>(null);
  const [code, setCode] = useState("");
  const [confirmation, setConfirmation] = useState<"request" | "code">(
    "request",
  );
  const onError = (error: unknown) => {
    analytics.captureError(error, {
      fingerprintKey: "SignInMethods:mutation",
      scope: { type: "handler", handlerId: "SignInMethods:mutation" },
    });
    notifyUserError(error, t("errors.actionFailed"));
  };
  const connect = useMutation({
    mutationFn: async (provider: (typeof AUTH_SOCIAL_PROVIDER_IDS)[number]) => {
      const result = await authClient.linkSocial({
        provider,
        callbackURL: new URL(
          `/settings/account/security#${SIGN_IN_METHODS_SECTION_ID}`,
          window.location.origin,
        ).toString(),
        errorCallbackURL: new URL(
          "/auth/error",
          window.location.origin,
        ).toString(),
      });
      readQueryResult(
        result.error
          ? Result.err(toAuthClientError(result.error))
          : Result.ok(undefined),
      );
    },
    onError,
  });
  const send = useMutation({
    mutationFn: async () => {
      const result = await authClient.$fetch("/sign-in-methods/send-otp", {
        method: "POST",
      });
      readQueryResult(
        result.error
          ? Result.err(toAuthClientError(result.error))
          : Result.ok(undefined),
      );
    },
    onSuccess: () => setConfirmation("code"),
    onError,
  });
  const unlink = useMutation({
    mutationFn: async (accountId: string) => {
      // The confirmation field is handled by the server's before hook.
      const result = await authClient.$fetch("/unlink-account", {
        method: "POST",
        body: { accountId, otp: code },
      });
      readQueryResult(
        result.error
          ? Result.err(toAuthClientError(result.error))
          : Result.ok(undefined),
      );
    },
    onSuccess: async (_result, accountId) => {
      setSelected(null);
      setCode("");
      setConfirmation("request");
      queryClient.setQueryData(linkedAccountsOptions(id).queryKey, (accounts) =>
        accounts?.filter((account) => account.id !== accountId),
      );
      const refreshed = await Result.tryPromise(
        async () =>
          await queryClient.invalidateQueries(linkedAccountsOptions(id)),
      );
      if (Result.isError(refreshed)) {
        analytics.captureError(refreshed.error, {
          fingerprintKey: "SignInMethods:refresh",
          scope: { type: "handler", handlerId: "SignInMethods:refresh" },
        });
        notifyUserError(refreshed.error, t("common.somethingWentWrong"));
      }
    },
    onError: (error) => {
      setCode("");
      setConfirmation("request");
      onError(error);
    },
  });
  const pending = connect.isPending || send.isPending || unlink.isPending;
  const pendingReason = t(
    pendingSignInReasonKey({
      connecting: connect.isPending,
      sending: send.isPending,
    }),
  );
  const dataReady =
    accountsView.type === "items" &&
    accountsView.refetchError === undefined &&
    capabilitiesView.type === "items" &&
    capabilitiesView.refetchError === undefined &&
    ssoView.type === "items" &&
    ssoView.refetchError === undefined;

  const loading =
    accountsView.type === "pending" ||
    capabilitiesView.type === "pending" ||
    ssoView.type === "pending";

  return (
    <SignInMethodsGroup>
      {/* While either read loads, the rows' placeholders hold their place.
          A failed read offers its retry on its own, whatever the other read
          is doing; neither prints a loading line. */}
      {(readFailed(accountsView) ||
        readFailed(capabilitiesView) ||
        readFailed(ssoView)) && (
        <SettingsPanel>
          <QueryViewFeedback view={accountsView} />
          <QueryViewFeedback view={capabilitiesView} />
          <QueryViewFeedback view={ssoView} />
        </SettingsPanel>
      )}
      {loading && <SignInMethodsRowsPending />}
      {dataReady && (
        <>
          {capabilitiesView.items.emailOtp && (
            <EmailCodeTile
              requiredOrganizations={ssoView.items.requiredOrganizations}
            />
          )}
          {accountsView.items.map((account) => {
            const identity = ssoView.items.identities.find(
              (entry) => entry.accountId === account.id,
            );
            const name = methodName(account, ssoView.items.identities);
            if (identity !== undefined) {
              return (
                <SsoIdentityTile
                  identity={identity}
                  key={account.id}
                  name={name}
                />
              );
            }
            const provider = v.safeParse(
              socialProviderSchema,
              account.providerId,
            );
            let note: string | undefined;
            if (accountsView.items.length <= 1) {
              note = t("settings.account.signInMethods.lastMethod");
            } else if (!capabilitiesView.items.transactionalEmail) {
              note = t("settings.account.signInMethods.unavailable");
            }
            const resolveDisconnectDisabledReason = () => {
              if (pending) {
                return pendingReason;
              }
              if (accountsView.items.length <= 1) {
                return t("settings.account.signInMethods.lastMethod");
              }
              return t("settings.account.signInMethods.unavailable");
            };

            return (
              <SignInMethodTile
                key={account.id}
                mark={
                  provider.success ? (
                    <ProviderMark provider={provider.output} />
                  ) : (
                    <KeyRoundIcon aria-hidden="true" className="size-4" />
                  )
                }
                name={name}
                note={note}
                status={t("common.connected")}
              >
                <Button
                  disabled={
                    pending ||
                    accountsView.items.length <= 1 ||
                    !capabilitiesView.items.transactionalEmail
                  }
                  disabledReason={resolveDisconnectDisabledReason()}
                  onClick={() => {
                    setSelected({ id: account.id, provider: name });
                    setCode("");
                    setConfirmation("request");
                  }}
                  size="sm"
                  variant="outline"
                >
                  {t("common.disconnect")}
                </Button>
              </SignInMethodTile>
            );
          })}
          {AUTH_SOCIAL_PROVIDER_IDS.filter(
            (provider) =>
              capabilitiesView.items.social[provider] &&
              !accountsView.items.some(
                (account) => account.providerId === provider,
              ),
          ).map((provider) => (
            <SignInMethodTile
              key={provider}
              mark={<ProviderMark provider={provider} />}
              name={socialProviderName(provider)}
              status={t("common.notConnected")}
            >
              <Button
                disabled={pending}
                disabledReason={pendingReason}
                onClick={() => connect.mutate(provider)}
                size="sm"
                variant="outline"
              >
                {t("common.connect")}
              </Button>
            </SignInMethodTile>
          ))}
        </>
      )}
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open && !pending) {
            setSelected(null);
            setCode("");
            setConfirmation("request");
          }
        }}
      >
        <DialogPopup>
          <DialogFormState dirty={code !== ""} />
          <DialogHeader>
            <DialogTitle>
              {t("settings.account.signInMethods.confirmTitle", {
                provider: selected?.provider ?? "",
              })}
            </DialogTitle>
            <DialogDescription>
              {t("settings.account.signInMethods.confirmDescription")}
            </DialogDescription>
          </DialogHeader>
          {confirmation === "code" && (
            <div className="px-6 pb-6">
              <InputOTP
                aria-label={t("settings.account.enterOtp")}
                autoFocus
                maxLength={CONFIRMATION_CODE_LENGTH}
                value={code}
                onChange={setCode}
                disabled={pending}
              >
                <InputOTPGroup>
                  {Array.from(
                    { length: CONFIRMATION_CODE_LENGTH },
                    (_, index) => (
                      <InputOTPSlot key={index} index={index} />
                    ),
                  )}
                </InputOTPGroup>
              </InputOTP>
            </div>
          )}
          <DisconnectDialogFooter
            codeComplete={code.length === CONFIRMATION_CODE_LENGTH}
            confirmation={confirmation}
            dataReady={dataReady}
            loading={loading}
            onConfirm={() => {
              if (selected) {
                unlink.mutate(selected.id);
              }
            }}
            onRequest={() => send.mutate()}
            pending={pending}
            pendingReason={pendingReason}
          />
        </DialogPopup>
      </Dialog>
    </SignInMethodsGroup>
  );
};

const pendingSignInReasonKey = ({
  connecting,
  sending,
}: {
  connecting: boolean;
  sending: boolean;
}) => {
  if (connecting) {
    return "common.connecting";
  }
  return sending ? "common.sending" : "common.disconnecting";
};

type DisconnectDialogFooterProps = {
  codeComplete: boolean;
  confirmation: "request" | "code";
  dataReady: boolean;
  loading: boolean;
  onConfirm: () => void;
  onRequest: () => void;
  pending: boolean;
  pendingReason: string;
};

const DisconnectDialogFooter = ({
  codeComplete,
  confirmation,
  dataReady,
  loading,
  onConfirm,
  onRequest,
  pending,
  pendingReason,
}: DisconnectDialogFooterProps) => {
  const t = useTranslations();
  const resolveConfirmDisabledReason = () => {
    if (pending) {
      return pendingReason;
    }
    if (loading) {
      return t("common.loading");
    }
    if (!dataReady) {
      return t("common.loadFailed");
    }
    return t("common.enterVerificationCode");
  };
  return (
    <DialogFooter>
      <DialogClose
        render={
          <Button
            variant="ghost"
            disabled={pending}
            disabledReason={pendingReason}
          />
        }
      >
        {t("common.cancel")}
      </DialogClose>
      {confirmation === "request" ? (
        <Button
          disabled={pending}
          disabledReason={pendingReason}
          onClick={onRequest}
        >
          {t("settings.account.sendOtpCode")}
        </Button>
      ) : (
        <Button
          variant="destructive"
          disabled={pending || !codeComplete || !dataReady}
          disabledReason={resolveConfirmDisabledReason()}
          onClick={onConfirm}
        >
          {t("common.disconnect")}
        </Button>
      )}
    </DialogFooter>
  );
};

/** A read that failed outright or on its refetch, which offers a retry. */
const readFailed = <TData, TError>(view: QueryView<TData, TError>) =>
  view.type === "error" ||
  (view.type === "items" && view.refetchError !== undefined);

type SignInMethodTileProps = {
  /** The provider's own mark, or a glyph for the email code. */
  mark: ReactNode;
  name: string;
  status: string;
  /** Why the row's action is unavailable, in words. */
  note?: string | undefined;
  children?: ReactNode;
};

/** One method: its mark's tile, its name and state, then its action. */
const SignInMethodTile = ({
  mark,
  name,
  status,
  note,
  children,
}: SignInMethodTileProps) => (
  <SettingsRow
    description={
      <>
        {status}
        {note !== undefined && (
          <>
            <span aria-hidden="true"> · </span>
            <span>{note}</span>
          </>
        )}
      </>
    }
    media={<ListItemMedia>{mark}</ListItemMedia>}
    title={<bdi>{name}</bdi>}
  >
    {children}
  </SettingsRow>
);

/**
 * The email code: always a fallback for the account, refused by any
 * organization that admits only its own SSO sign-in.
 */
const EmailCodeTile = ({
  requiredOrganizations,
}: {
  requiredOrganizations: AccountSsoSignInResponse["requiredOrganizations"];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <SignInMethodTile
      mark={<MailIcon aria-hidden="true" className="size-4" />}
      name={t("settings.account.signInMethods.emailCode")}
      note={
        requiredOrganizations.length === 0
          ? undefined
          : t("settings.account.signInMethods.emailCodeSsoRequired", {
              count: requiredOrganizations.length,
              organizations: format.list(
                requiredOrganizations.map((organization) => organization.name),
              ),
            })
      }
      status={t("settings.account.signInMethods.emailCodeFallback")}
    />
  );
};

/**
 * A sign-in through an organization's SSO provider: its name and real logo
 * (none for a provider stella ships no logo for). The organization manages
 * it, so it offers no disconnect.
 */
const SsoIdentityTile = ({
  identity,
  name,
}: {
  identity: AccountSsoIdentity;
  name: string;
}) => {
  const t = useTranslations();
  return (
    <SignInMethodTile
      mark={
        identity.brand === null ? (
          <BuildingIcon aria-hidden="true" className="size-4" />
        ) : (
          <SsoBrandMark brand={identity.brand} />
        )
      }
      name={name}
      note={t("settings.account.signInMethods.ssoManaged")}
      status={t("common.connected")}
    />
  );
};

const PROVIDER_MARKS = {
  apple: undefined,
  google: GoogleIcon,
  microsoft: MicrosoftIcon,
} as const satisfies Record<SocialProvider, ComponentType | undefined>;

const ProviderMark = ({ provider }: { provider: SocialProvider }) => {
  const Mark = PROVIDER_MARKS[provider];
  return Mark === undefined ? (
    <KeyRoundIcon aria-hidden="true" className="size-4" />
  ) : (
    <Mark />
  );
};
