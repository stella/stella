import * as React from "react";
import { useRef } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  getRouteApi,
  Navigate,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import type { Organization } from "better-auth/plugins/organization";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Avatar, AvatarFallback, AvatarImage } from "@stll/ui/avatar";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { getInitials } from "@stll/ui/initials";
import { Input } from "@stll/ui/input";
import {
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";

import {
  SIGN_IN_CREDENTIAL_INPUT_SIZE,
  SignInChoices,
  SignInHeading,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";
import {
  SignedInAs,
  UseAnotherAccount,
  useOAuthAccountSwitch,
} from "@/components/oauth-consent/oauth-account";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import { useHydrated } from "@/hooks/use-hydrated";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { changeActiveOrganization } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { transformUnknownError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import {
  isOrganizationSignInRequired,
  openAnotherSignIn,
} from "@/lib/errors/session-expired";
import {
  notifyAuthClientError,
  notifyUserError,
} from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import {
  getOauthRedirectUrl,
  getSignedOauthQuery,
  hasOauthPrompt,
} from "@/lib/oauth-provider";
import { organizationListOptions } from "@/lib/organization/list-options";
import { organizationLogoSrc } from "@/lib/organization/logo";
import { getOrganizationSchema } from "@/lib/organization/utils";
import { queryView } from "@/lib/query-view.logic";
import {
  destinationNavigation,
  onboardingNavigation,
  requestedOrganization,
} from "@/lib/redirect";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

import { organizationListDetail } from "./-organization-list.logic";
import {
  OrganizationPageShell,
  OrganizationPending,
  OrganizationPendingBody,
  OrganizationPickerShell,
} from "./-organization.pending";

const routeApi = getRouteApi("/auth/organization");

const DevQuickStartContinuation = import.meta.env.DEV
  ? React.lazy(async () => {
      const module =
        await import("@/routes/auth/-components/dev-quick-start-button");
      return { default: module.DevQuickStartContinuation };
    })
  : null;

export function OrganizationPage() {
  const hydrated = useHydrated();
  const { devQuickStart, redirectTo } = routeApi.useSearch({
    select: (search) => ({
      devQuickStart: search.devQuickStart,
      redirectTo: search.redirectTo ?? "/",
    }),
  });

  if (import.meta.env.DEV && devQuickStart && hydrated) {
    if (DevQuickStartContinuation === null) {
      return null;
    }
    return (
      <React.Suspense fallback={<OrganizationPending />}>
        <DevQuickStartContinuation redirectTo={redirectTo} />
      </React.Suspense>
    );
  }

  if (!hydrated && import.meta.env.DEV && devQuickStart) {
    return <OrganizationPending />;
  }

  return <OrganizationFlow hydrated={hydrated} />;
}

const OrganizationFlow = ({ hydrated }: { hydrated: boolean }) => {
  const t = useTranslations();
  const userId = routeApi.useRouteContext({ select: (ctx) => ctx.userId });
  const organizationView = queryView(useQuery(organizationListOptions(userId)));
  const redirectTo = routeApi.useSearch({
    select: (search) => search.redirectTo,
  });
  // Read from the router, never from `window.location` during render: this
  // page stays mounted when a navigation only changes its query or fragment,
  // and a value read outside React's inputs keeps its first answer.
  const signedOauthQuery = useLocation({
    select: ({ hash, searchStr }) => getSignedOauthQuery({ hash, searchStr }),
  });
  const isOauthPostLogin = signedOauthQuery !== null;
  // A client asking for account selection gets this step even for a single
  // membership, so the account can still be switched before consent.
  const isAccountSelection = hasOauthPrompt(signedOauthQuery, "select_account");

  if (hydrated && organizationView.type === "empty" && !isOauthPostLogin) {
    return <Navigate {...onboardingNavigation(redirectTo)} />;
  }

  if (!hydrated || organizationView.type === "pending") {
    return <OrganizationPending />;
  }
  if (
    organizationView.type === "error" &&
    isOrganizationSignInRequired(organizationView.error)
  ) {
    return (
      <OrganizationPageShell>
        <p>{t("session.sso.accessLost")}</p>
        <Button
          onClick={() => openAnotherSignIn(redirectTo ?? "/", signedOauthQuery)}
        >
          {t("auth.sso.signInAnotherWay")}
        </Button>
      </OrganizationPageShell>
    );
  }

  if (
    organizationView.type === "error" ||
    (organizationView.type === "items" && organizationView.items.length === 0)
  ) {
    return (
      <OrganizationPageShell>
        <QueryViewFeedback view={organizationView} />
      </OrganizationPageShell>
    );
  }

  return (
    <OrganizationPageShell>
      <QueryViewFeedback view={organizationView} />
      {organizationView.type === "items" ? (
        <OrganizationList
          isAccountSelection={isAccountSelection}
          isOauthPostLogin={isOauthPostLogin}
          organizations={organizationView.items}
        />
      ) : (
        <CreateOrganizationForm isOauthPostLogin={isOauthPostLogin} />
      )}
    </OrganizationPageShell>
  );
};

/** Whose organizations this step is about. */
const SignedInAccount = () => {
  const email = routeApi.useRouteContext({ select: (ctx) => ctx.user?.email });
  return email ? <SignedInAs email={email} /> : null;
};

/**
 * The same switch the consent step offers: signing in as someone else resumes
 * the same authorization request.
 */
const SwitchAccount = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslations();
  const switchAccount = useOAuthAccountSwitch();
  const { isPending, mutate } = useMutation({
    mutationFn: switchAccount,
    onSuccess: (outcome) => {
      if (outcome.type === "ran" && outcome.result.isErr()) {
        notifyUserError(outcome.result.error, t("errors.actionFailed"));
      }
    },
  });
  return (
    <UseAnotherAccount
      disabled={disabled || isPending}
      onAccountSwitch={() => {
        mutate();
      }}
    />
  );
};

type OrganizationListProps = {
  isAccountSelection: boolean;
  isOauthPostLogin: boolean;
  organizations: Pick<Organization, "id" | "logo" | "name" | "slug">[];
};

const completeOrganizationFlow = async ({
  isOauthPostLogin,
  navigate,
  queryClient,
  redirectTo,
  status,
}: {
  isOauthPostLogin: boolean;
  navigate: ReturnType<typeof useNavigate>;
  queryClient: QueryClient;
  redirectTo: string;
  status: "created" | "selected";
}) => {
  const completion = await Result.tryPromise({
    try: async () => {
      // Refresh the auth caches without invalidating this route, which exits
      // when the session exposes an active organization.
      await refreshAuthQueries(queryClient);
      if (!isOauthPostLogin) {
        await navigate(destinationNavigation(redirectTo));
        return Result.ok(undefined);
      }

      const result = await authClient.oauth2.continue({
        ...(status === "created" ? { created: true } : { selected: true }),
        postLogin: true,
      });
      if (result.error) {
        return Result.err(toAuthClientError(result.error));
      }

      const redirectUrl = getOauthRedirectUrl(result.data);
      if (!redirectUrl) {
        panic("Missing OAuth continuation redirect URL");
      }

      window.location.href = redirectUrl;
      return Result.ok(undefined);
    },
    catch: transformUnknownError,
  });
  return completion.isErr() ? completion : completion.value;
};

const OrganizationList = ({
  isAccountSelection,
  isOauthPostLogin,
  organizations,
}: OrganizationListProps) => {
  const t = useTranslations();
  const redirectTo = routeApi.useSearch({ select: (s) => s.redirectTo ?? "/" });
  const requested = requestedOrganization(redirectTo);
  const created = organizations.find((org) => org.id === requested);
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { isPending: isSelectPending, mutate: selectOrg } = useMutation({
    mutationFn: async (organizationId: string) =>
      await settleBeforeSessionChange(async (left) => {
        const { error } = await changeActiveOrganization(left, organizationId);

        if (error) {
          const authError = toAuthClientError(error);
          notifyUserError(authError, t("errors.actionFailed"));
          return readQueryResult(Result.err(authError));
        }

        const refreshed = await completeOrganizationFlow({
          isOauthPostLogin,
          navigate,
          queryClient,
          redirectTo: requested ? "/" : redirectTo,
          status: "selected",
        });
        if (refreshed.isErr()) {
          notifyUserError(refreshed.error, t("errors.actionFailed"));
        }
        return readQueryResult(refreshed);
      }),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "OrganizationList:failure",
        scope: { type: "handler", handlerId: "OrganizationList:failure" },
      });
    },
  });

  // Auto-select when there is only one organization, unless the client asked
  // for account selection.
  const singleOrg =
    organizations.length === 1 && !isAccountSelection && !requested
      ? organizations[0]
      : null;
  const autoSelected = useRef(false);
  useExternalSyncEffect(() => {
    if (singleOrg && !autoSelected.current && !isSelectPending) {
      autoSelected.current = true;
      selectOrg(singleOrg.id);
    }
  }, [singleOrg, isSelectPending, selectOrg]);

  // Show skeleton while auto-selecting the single org
  // oxlint-disable-next-line react/refs -- one-time guard ref read during render only gates the initial skeleton (before the auto-select effect fires) and the error path; the re-render is driven by singleOrg/isSelectPending
  if (singleOrg && (isSelectPending || !autoSelected.current)) {
    return <OrganizationPendingBody rowCount={1} />;
  }

  return (
    <OrganizationPickerShell
      account={<SignedInAccount />}
      switchAccount={<SwitchAccount disabled={isSelectPending} />}
    >
      {/* A link may suggest a membership. Only the member can switch to it. */}
      {(created ? [created] : organizations).map((org) => {
        const logo = organizationLogoSrc(org.logo);
        const detail = organizationListDetail(org, organizations);
        const surface = created ? "chosen" : "plain";
        return (
          <ListItem
            key={org.id}
            render={
              <Button
                disabled={isSelectPending}
                disabledReason={t("common.switchingOrganization")}
                onClick={() => selectOrg(org.id)}
                variant="plain"
              />
            }
            surface={isSelectPending ? "unavailable" : surface}
          >
            <Avatar aria-hidden="true" className="size-8">
              {logo ? <AvatarImage alt="" src={logo} /> : null}
              <AvatarFallback>{getInitials(org.name)}</AvatarFallback>
            </Avatar>
            <ListItemContent>
              <ListItemTitle>{org.name}</ListItemTitle>
              {detail !== null && (
                <ListItemDescription>{detail}</ListItemDescription>
              )}
            </ListItemContent>
          </ListItem>
        );
      })}
    </OrganizationPickerShell>
  );
};

const CreateOrganizationForm = ({
  isOauthPostLogin,
}: {
  isOauthPostLogin: boolean;
}) => {
  const t = useTranslations();
  const redirectTo = routeApi.useSearch({ select: (s) => s.redirectTo ?? "/" });
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const createIntent = useIdempotentSubmit();
  const creationFlight = useSingleFlight();

  const form = useForm(
    schemaFormOptions({
      schema: getOrganizationSchema(),
      defaultValues: { name: "" },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        // Asked before anything is created: what is made here is opened at once.
        await settleBeforeSessionChange(async (left) => {
          const createResult = await Result.tryPromise({
            try: async () =>
              await invokeCapability("organizations.create", async (request) =>
                unwrapApiResponse(
                  await api.organizations.post(
                    { name: value.name },
                    {
                      ...request,
                      headers: {
                        "Idempotency-Key": createIntent.prepare({
                          body: value,
                          operation: "organizations.create",
                        }).headers["Idempotency-Key"],
                        ...request.headers,
                      },
                    },
                  ),
                ),
              ),
            catch: (error) => error,
          });

          if (Result.isError(createResult)) {
            analytics.captureError(createResult.error, {
              fingerprintKey: "CreateOrganizationForm.onSubmit:failure-2",
              scope: {
                type: "handler",
                handlerId: "CreateOrganizationForm.onSubmit:failure-2",
              },
            });
            notifyUserError(createResult.error, t("errors.actionFailed"));
            return;
          }
          const data = createResult.value;

          const { error: setActiveError } = await changeActiveOrganization(
            left,
            data.organizationId,
          );

          if (setActiveError) {
            analytics.captureError(toAuthClientError(setActiveError), {
              fingerprintKey: "CreateOrganizationForm.onSubmit:failure-3",
              scope: {
                type: "handler",
                handlerId: "CreateOrganizationForm.onSubmit:failure-3",
              },
            });
            notifyAuthClientError(setActiveError, t("errors.actionFailed"));
            return;
          }

          const completion = await completeOrganizationFlow({
            isOauthPostLogin,
            navigate,
            queryClient,
            redirectTo,
            status: "created",
          });
          if (completion.isErr()) {
            analytics.captureError(completion.error, {
              fingerprintKey: "CreateOrganizationForm.onSubmit:failure-4",
              scope: {
                type: "handler",
                handlerId: "CreateOrganizationForm.onSubmit:failure-4",
              },
            });
            notifyUserError(completion.error, t("errors.actionFailed"));
          }
        });
      },
    }),
  );

  const formErrors = useSelector(form.store, (s) => toFormErrors(s.fieldMeta));

  return (
    <Form
      className="w-full"
      errors={formErrors}
      onSubmit={(event) => {
        event.preventDefault();
        detached(
          creationFlight.run(async () => await form.handleSubmit()),
          "auth-organization.submit",
        );
      }}
    >
      <SignInStepShell
        heading={
          <SignInHeading
            line={<SignedInAccount />}
            title={t("auth.createOrganization")}
          />
        }
      >
        <form.Field name="name">
          {(field) => (
            <Field name={field.name}>
              <FieldLabel>{t("common.organizationName")}</FieldLabel>
              <Input
                autoFocus
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
                placeholder={t("auth.organizationNamePlaceholder")}
                required
                size={SIGN_IN_CREDENTIAL_INPUT_SIZE}
                value={field.state.value}
              />
              <FieldError />
            </Field>
          )}
        </form.Field>
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(isSubmitting) => (
            <Button
              className="w-full"
              loading={isSubmitting}
              size="lg"
              type="submit"
            >
              {t("auth.createOrganizationButton")}
            </Button>
          )}
        </form.Subscribe>
        <SignInChoices>
          <SwitchAccount disabled={false} />
        </SignInChoices>
      </SignInStepShell>
    </Form>
  );
};
