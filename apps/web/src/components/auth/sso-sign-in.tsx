import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { SSO_PROVIDER_START_REFUSED_CODE } from "@stll/api-contract/sso";
import type { PublicSsoProviderOption } from "@stll/api-contract/sso";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Building2Icon, ChevronLeftIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";

import {
  ssoEmailProvidersQueryOptions,
  startSsoSignIn,
} from "@/features/sso/sso-sign-in";
import { ssoLookupEmail } from "@/features/sso/sso-sign-in.logic";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";

import { SignInOptionButton } from "./sign-in-option-button";
import {
  SIGN_IN_CREDENTIAL_INPUT_SIZE,
  SignInMethodSwitch,
} from "./sign-in-panel-face.pending";
import {
  SSO_CONTINUE_LABEL,
  ssoProviderLook,
  SsoProviderMark,
} from "./sso-provider-mark";

type SsoLaunchOptions = {
  provider: PublicSsoProviderOption;
  loginHint?: string | undefined;
  /**
   * The page starts the sign-in on its own because the identity provider
   * started it. The API admits that only in the browser its assertion
   * consumer sent here; anywhere else the provider's button stays, silently.
   */
  providerStart?: boolean | undefined;
};

/**
 * Starts a provider's sign-in and leaves the page for it. While the browser
 * navigates away the launched provider stays pending, so its button keeps
 * its spinner instead of inviting a second press.
 */
export const useSsoLaunch = (redirectTo: string) => {
  const t = useTranslations();
  const [pendingProviderId, setPendingProviderId] = useState<string | null>(
    null,
  );
  const launch = async ({
    provider,
    loginHint,
    providerStart,
  }: SsoLaunchOptions) => {
    setPendingProviderId(provider.providerId);
    const url = await startSsoSignIn({
      provider,
      redirectTo,
      loginHint,
      providerStart,
    });
    if (url.isErr()) {
      setPendingProviderId(null);
      if (
        providerStart !== true ||
        url.error.code !== SSO_PROVIDER_START_REFUSED_CODE
      ) {
        notifyUserError(url.error, t("auth.sso.launchFailed"));
      }
      return;
    }
    window.location.assign(url.value);
  };
  return { launch, pendingProviderId };
};

type SsoProviderButtonProps = {
  provider: PublicSsoProviderOption;
  /** Several providers for one organization are told apart by their names. */
  labelled: "provider" | "connection";
  pending: boolean;
  disabled: boolean;
  onLaunch: () => void;
};

/** The one primary action that continues at the organization's provider. */
const SsoProviderButton = ({
  provider,
  labelled,
  pending,
  disabled,
  onLaunch,
}: SsoProviderButtonProps) => {
  const t = useTranslations();
  const label =
    labelled === "connection" && provider.displayName !== null
      ? provider.displayName
      : t(SSO_CONTINUE_LABEL[ssoProviderLook(provider)]);
  return (
    <SignInOptionButton
      disabled={disabled}
      disabledReason={t("auth.confirmingHandoff")}
      icon={<SsoProviderMark look={ssoProviderLook(provider)} />}
      label={label}
      loading={pending}
      onClick={onLaunch}
    />
  );
};

type SsoLauncher = ReturnType<typeof useSsoLaunch>;

type SsoProviderChoiceProps = {
  providers: readonly PublicSsoProviderOption[];
  launcher: SsoLauncher;
  loginHint?: string | undefined;
};

/** One button per provider the organization signs in with. */
export const SsoProviderChoice = ({
  providers,
  launcher: { launch, pendingProviderId },
  loginHint,
}: SsoProviderChoiceProps) => (
  <div className="flex flex-col gap-2">
    {providers.map((provider) => (
      <SsoProviderButton
        disabled={pendingProviderId !== null}
        key={provider.providerId}
        labelled={providers.length > 1 ? "connection" : "provider"}
        onLaunch={() => {
          detached(launch({ provider, loginHint }), "sso-sign-in.launch");
        }}
        pending={pendingProviderId === provider.providerId}
        provider={provider}
      />
    ))}
  </div>
);

/** "<Organization> uses single sign-on.", or the same about "your organization". */
export const SsoOrganizationNotice = ({
  providers,
}: {
  providers: readonly PublicSsoProviderOption[];
}) => {
  const t = useTranslations();
  const organization = providers.find(
    (provider) => provider.organizationName !== null,
  )?.organizationName;
  return (
    <p className="text-foreground text-sm">
      {organization === undefined || organization === null
        ? t("auth.sso.yourOrganizationUsesSso")
        : t("auth.sso.organizationUsesSso", { organization })}
    </p>
  );
};

type EntryLookup =
  | { status: "idle" }
  | { status: "searching" }
  | { status: "none" }
  | { status: "found"; email: string; providers: PublicSsoProviderOption[] };

/**
 * The first sign-in option. It opens the work email step in place of the
 * whole list; coming back from that step focuses it again.
 */
export const SsoSignInButton = ({
  autoFocus,
  onOpen,
}: {
  autoFocus: boolean;
  onOpen: () => void;
}) => {
  const t = useTranslations();
  return (
    <SignInOptionButton
      autoFocus={autoFocus}
      icon={<Building2Icon aria-hidden="true" />}
      label={t("auth.sso.continueWithSso")}
      onClick={onOpen}
      variant="outline"
    />
  );
};

/**
 * The single sign-on step: a work email whose organization is looked up and
 * its provider opened. An address without single sign-on gets one line
 * pointing back at the other options. It is the only task on screen; its one
 * back link returns to the full list.
 */
export const SsoWorkEmailStep = ({
  redirectTo,
  onBack,
}: {
  redirectTo: string;
  onBack: () => void;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const launcher = useSsoLaunch(redirectTo);
  const { launch, pendingProviderId } = launcher;
  const [email, setEmail] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [lookup, setLookup] = useState<EntryLookup>({ status: "idle" });

  const handleSubmit = async () => {
    const lookupEmail = ssoLookupEmail(email);
    if (lookupEmail === null) {
      setInvalid(true);
      return;
    }
    setLookup({ status: "searching" });
    const providers = await Result.tryPromise(
      async () =>
        await queryClient.query(ssoEmailProvidersQueryOptions(lookupEmail)),
    );
    if (providers.isErr()) {
      setLookup({ status: "idle" });
      notifyUserError(providers.error, t("auth.sso.launchFailed"));
      return;
    }
    const [only, ...others] = providers.value;
    if (only === undefined) {
      setLookup({ status: "none" });
      return;
    }
    setLookup({
      status: "found",
      email: lookupEmail,
      providers: providers.value,
    });
    if (others.length === 0) {
      await launch({ provider: only, loginHint: email.trim() });
    }
  };

  const busy = lookup.status === "searching" || pendingProviderId !== null;
  return (
    <div className="flex flex-col gap-3">
      <Form
        className="flex flex-col gap-3"
        dirty={email !== ""}
        onDiscard={() => {
          setEmail("");
          setInvalid(false);
          setLookup({ status: "idle" });
        }}
        onSubmit={(event) => {
          event.preventDefault();
          detached(handleSubmit(), "sso-sign-in.entry-submit");
        }}
      >
        <Field invalid={invalid}>
          <FieldLabel>{t("auth.sso.workEmail")}</FieldLabel>
          {/* Read-only while a lookup or launch runs, so its result always
              belongs to the address on screen. */}
          <Input
            aria-required="true"
            autoComplete="email"
            autoFocus
            onChange={(event) => {
              setEmail(event.target.value);
              setInvalid(false);
              setLookup({ status: "idle" });
            }}
            placeholder={t("auth.emailPlaceholder")}
            readOnly={busy}
            size={SIGN_IN_CREDENTIAL_INPUT_SIZE}
            type="email"
            value={email}
          />
        </Field>
        {lookup.status === "found" && lookup.providers.length > 1 ? null : (
          <Button
            className="w-full"
            disabled={busy}
            disabledReason={t("auth.confirmingHandoff")}
            loading={busy}
            size="lg"
            type="submit"
          >
            {t("auth.continueWithEmail")}
          </Button>
        )}
      </Form>
      <div aria-live="polite" className="empty:hidden">
        {invalid && (
          <p className="text-destructive-foreground text-sm">
            {t("validation.invalidEmail")}
          </p>
        )}
        {lookup.status === "none" && (
          <p className="text-muted-foreground text-sm">
            {t("auth.sso.noProviderForDomain")}
          </p>
        )}
        {lookup.status === "found" && lookup.providers.length > 1 && (
          <div className="flex flex-col gap-3">
            <SsoOrganizationNotice providers={lookup.providers} />
            <SsoProviderChoice
              launcher={launcher}
              loginHint={email.trim()}
              providers={lookup.providers}
            />
          </div>
        )}
      </div>
      <SignInMethodSwitch>
        <Button onClick={onBack} size="sm" type="button" variant="link">
          <DirectionalIcon icon={ChevronLeftIcon} />
          {t("auth.sso.allSignInOptions")}
        </Button>
      </SignInMethodSwitch>
    </div>
  );
};

/**
 * Single sign-on for the address typed into the email step, looked up once
 * it reads as a complete address. Lookup failures leave the email step as it
 * is: the code path still works, and the server still enforces an
 * organization's SSO requirement.
 */
export const useSsoEmailDetection = (debouncedEmail: string) => {
  const lookupEmail = ssoLookupEmail(debouncedEmail);
  const query = useQuery({
    ...ssoEmailProvidersQueryOptions(lookupEmail ?? ""),
    enabled: lookupEmail !== null,
  });
  const view = queryView(query);
  const providers =
    lookupEmail !== null && view.type === "items" ? view.items : [];
  return { lookupEmail, providers };
};
