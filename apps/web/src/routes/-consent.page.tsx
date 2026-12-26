import { useState } from "react";
import type { ComponentProps } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useLocation } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { Button } from "@stll/ui/button";

import {
  ConsentClientOrigin,
  ConsentClientTitle,
} from "@/components/oauth-consent/client-identity";
import { resolveConsentClientIdentity } from "@/components/oauth-consent/client-identity.logic";
import {
  ConsentDecision,
  ConsentLine,
  ConsentOrganizationSelect,
} from "@/components/oauth-consent/consent-controls";
import { ConsentPermissions } from "@/components/oauth-consent/consent-permissions";
import {
  consentClientPending,
  consentTitlePending,
} from "@/components/oauth-consent/consent-step.pending";
import { useOAuthAccountSwitch } from "@/components/oauth-consent/oauth-account";
import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import type { SettledWork } from "@/hooks/settle-open-work";
import { changeActiveOrganization } from "@/lib/account/session-change";
import { authClient, submitOAuthConsent } from "@/lib/auth-client";
import { refreshAuthQueries, roleOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { transformUnknownError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import {
  getOauthRedirectUrl,
  getSignedOauthQueryFromHash,
  oauthConsentInfoSchema,
} from "@/lib/oauth-provider";
import { keptOAuthScopes } from "@/lib/oauth-scopes";
import type { SwitchableOAuthScopeGroup } from "@/lib/oauth-scopes";
import { organizationListOptions } from "@/lib/organization/queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { optionalOrganizationSettingsOptions } from "@/queries/organization-settings";
import {
  consentCompletion,
  isConsentAiClientRefused,
  isConsentAllowDisabled,
} from "@/routes/-consent-completion.logic";
import { ConsentSuccess } from "@/routes/-consent-success";

import { ConsentStepShell } from "./-consent.pending";

const routeApi = getRouteApi("/consent");

/** Tells a member their organization must allow them before they connect. */
const ConsentAiClientRefusal = ({ refused }: { refused: boolean }) => {
  const t = useTranslations();
  if (!refused) {
    return null;
  }
  return (
    <p
      role="alert"
      className="border-border bg-muted/50 text-foreground rounded-md border p-3 text-sm text-pretty"
    >
      {t("consent.aiClientNotAllowed")}
    </p>
  );
};

const ConsentLoadError = ({ onRetry }: { onRetry?: () => void }) => {
  const t = useTranslations();
  return (
    <div role="alert" className="flex flex-col items-start gap-2">
      <p className="text-destructive text-sm">{t("consent.error")}</p>
      {onRetry !== undefined && (
        <Button onClick={onRetry} size="sm" variant="outline">
          {t("common.tryAgain")}
        </Button>
      )}
    </div>
  );
};

/** Asks whoever can to finish the organization's setup, in a tab of its own. */
const ConsentJurisdictionsNotice = ({
  organizationId,
  userId,
}: {
  organizationId: string | null;
  userId: string;
}) => {
  const t = useTranslations();
  const roleView = queryView(
    useQuery({
      ...roleOptions,
      enabled: organizationId !== null,
      staleTime: Number.POSITIVE_INFINITY,
    }),
  );
  useQueryViewError(roleView, "ConsentPage:query-3");
  const canManageOrganization =
    roleView.type === "items" &&
    roleView.refetchError === undefined &&
    hasOrganizationManagementAccess(roleView.items);
  const jurisdictionsView = queryView(
    useQuery({
      ...optionalOrganizationSettingsOptions({ organizationId, userId }),
      enabled: organizationId !== null && canManageOrganization,
      select: (settings) => settings.practiceJurisdictions,
    }),
  );
  useQueryViewError(jurisdictionsView, "ConsentPage:query-4");
  if (!canManageOrganization || jurisdictionsView.type !== "empty") {
    return null;
  }
  return (
    <div className="border-border bg-muted/50 flex flex-col gap-2 rounded-md border p-3">
      <p className="text-foreground text-sm">
        {t("consent.missingJurisdictions")}
      </p>
      <Link
        className="text-primary text-sm font-medium hover:underline"
        to="/settings/organization/members"
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("consent.completeSetup")}
      </Link>
    </div>
  );
};

/** The groups the person left out, everything on at the start. */
const useSwitchedOffGroups = () => {
  const [switchedOff, setSwitchedOff] = useState<
    ReadonlySet<SwitchableOAuthScopeGroup>
  >(new Set());
  const onSwitch = (group: SwitchableOAuthScopeGroup, on: boolean) => {
    setSwitchedOff((current) => {
      const next = new Set(current);
      if (on) {
        next.delete(group);
      } else {
        next.add(group);
      }
      return next;
    });
  };
  return { onSwitch, switchedOff };
};

/** One request, one answer: a next request starts with everything on again. */
export function ConsentPage() {
  const bridgedQuery = useLocation({
    select: (location) => getSignedOauthQueryFromHash(location.hash),
  });
  return <ConsentRequest bridgedQuery={bridgedQuery} key={bridgedQuery} />;
}

const ConsentRequest = ({
  bridgedQuery,
}: {
  bridgedQuery: ReturnType<typeof getSignedOauthQueryFromHash>;
}) => {
  const t = useTranslations();
  const bridgedParams = bridgedQuery ? new URLSearchParams(bridgedQuery) : null;
  const clientId = bridgedParams?.get("client_id") ?? null;
  const scope = bridgedParams?.get("scope") ?? undefined;
  const routeActiveOrganizationId = routeApi.useRouteContext({
    select: (ctx) => ctx.session?.activeOrganizationId ?? null,
  });
  // The session query follows an organization switch on this page; the route
  // context only knows the organization the page loaded with.
  const sessionView = queryView(useQuery(sessionOptions));
  useQueryViewError(sessionView, "ConsentPage:query");
  const activeOrganizationId =
    (sessionView.type === "items"
      ? sessionView.items?.session.activeOrganizationId
      : null) ?? routeActiveOrganizationId;
  const userId = routeApi.useRouteContext({ select: (ctx) => ctx.userId });
  const email = routeApi.useRouteContext({ select: (ctx) => ctx.user?.email });
  const queryClient = useQueryClient();
  const switchAccount = useOAuthAccountSwitch();
  const [submission, setSubmission] = useState<ConsentSubmission>({
    status: "idle",
  });
  const { onSwitch, switchedOff } = useSwitchedOffGroups();
  const isPending = submission.status === "pending";
  const hasError = submission.status === "error";
  const organizationsView = queryView(
    useQuery(organizationListOptions(userId)),
  );
  useQueryViewError(organizationsView, "ConsentPage:query-2");
  const organizations =
    organizationsView.type === "items" ? organizationsView.items : undefined;

  const clientQuery = useResourceQuery({
    enabled: clientId !== null,
    // The organization's AI assistant policy is part of the answer, so an
    // organization switch on this page reads it again.
    queryKey: ["oauth-consent-info", clientId, activeOrganizationId],
    resourceReads: { type: "independent" },
    queryFn: async ({ signal }) => {
      if (!clientId) {
        return null;
      }

      const result = await authClient.$fetch("/oauth2/consent-info", {
        query: { client_id: clientId },
        signal,
      });

      if (result.error) {
        return readQueryResult(Result.err(toAuthClientError(result.error)));
      }

      return v.parse(oauthConsentInfoSchema, result.data);
    },
  });

  const aiClientRefused = isConsentAiClientRefused(clientQuery.data);
  const scopes = scope ? scope.split(" ").filter(Boolean) : [];
  const identity = resolveConsentClientIdentity(
    clientQuery.data,
    t("consent.defaultClientName"),
  );
  const organizationName =
    organizations?.find(
      (organization) => organization.id === activeOrganizationId,
    )?.name ?? null;

  const switchOrganization = async (
    left: SettledWork,
    organizationId: string,
  ) => {
    // The grant binds to the session's active organization when consent is
    // given, so switching here is what decides where the app will work.
    const selected = await Result.tryPromise({
      try: async () => await changeActiveOrganization(left, organizationId),
      catch: transformUnknownError,
    });
    // A failed request may still have committed. Always confirm the session.
    const refreshed = await Result.tryPromise({
      try: async () => await refreshAuthQueries(queryClient),
      catch: transformUnknownError,
    });
    return refreshed.andThen(() =>
      selected.andThen(({ error }) =>
        error ? Result.err(toAuthClientError(error)) : Result.ok(undefined),
      ),
    );
  };

  const handleOrganizationSwitch = async (organizationId: string) => {
    setSubmission({ status: "pending" });
    const outcome = await settleBeforeSessionChange(
      async (left) => await switchOrganization(left, organizationId),
    );
    if (outcome.type === "ran" && outcome.result.isErr()) {
      setSubmission({ status: "error" });
      notifyUserError(outcome.result.error, t("consent.error"));
      return;
    }
    setSubmission({ status: "idle" });
  };

  const handleAccountSwitch = async () => {
    setSubmission({ status: "pending" });
    const outcome = await switchAccount();
    if (outcome.type === "stayed") {
      setSubmission({ status: "idle" });
      return;
    }
    if (outcome.result.isErr()) {
      setSubmission({ status: "error" });
      notifyUserError(outcome.result.error, t("consent.error"));
    }
  };

  const handleConsent = async (accept: boolean) => {
    const keptScopes = keptOAuthScopes(scopes, switchedOff);
    const approved = { identity, organizationName, scopes: keptScopes };
    setSubmission({ status: "pending" });

    const outcome = await Result.tryPromise(
      async () =>
        await submitOAuthConsent({
          accept,
          keptScopes:
            accept && keptScopes.length < scopes.length ? keptScopes : null,
          oauthQuery: bridgedQuery,
        }),
    );
    if (outcome.isErr()) {
      setSubmission({ status: "error" });
      notifyUserError(outcome.error, t("consent.error"));
      return;
    }
    const result = outcome.value;
    if (result.error) {
      setSubmission({ status: "error" });
      notifyUserError(toAuthClientError(result.error), t("consent.error"));
      return;
    }

    const redirectUrl = getOauthRedirectUrl(result.data);
    if (!redirectUrl) {
      setSubmission({ status: "error" });
      notifyUserProblem("consent", t("consent.error"));
      return;
    }

    const completion = consentCompletion({
      accept,
      redirectUrl,
      client: approved.identity,
      organizationName: approved.organizationName,
    });
    switch (completion.status) {
      case "redirect":
        window.location.assign(completion.redirectUrl);
        return;
      case "connected":
        setSubmission({
          status: "connected",
          receipt: { ...approved, redirectUrl: completion.redirectUrl },
        });
        return;
      default:
        completion satisfies never;
        panic("Unhandled consent completion");
    }
  };

  if (submission.status === "connected") {
    return <ConsentSuccess {...submission.receipt} surface="embedded" />;
  }

  const clientPending = clientId !== null && clientQuery.isPending;
  return (
    <ConsentStepShell
      decision={
        <ConsentDecision
          allowDisabled={isConsentAllowDisabled({
            organizationKnown:
              activeOrganizationId === null || organizationName !== null,
            clientInfoFailed: clientQuery.isError,
            clientInfoLoaded:
              clientQuery.data !== undefined && clientQuery.data !== null,
            aiClientRefused,
            session: sessionView,
          })}
          hasError={hasError}
          isPending={isPending}
          onAccountSwitch={() => {
            detached(handleAccountSwitch(), "consent.switch-account");
          }}
          onDecide={(accept) => {
            if (accept) {
              detached(handleConsent(true), "consent.allow");
              return;
            }
            detached(handleConsent(false), "consent.decline");
          }}
        />
      }
      line={
        <ConsentLine
          email={email ?? ""}
          organizationName={organizationName}
          pending={
            activeOrganizationId !== null &&
            organizationsView.type === "pending"
          }
        />
      }
      title={
        clientPending ? (
          consentTitlePending
        ) : (
          <ConsentClientTitle identity={identity} />
        )
      }
    >
      {clientPending && consentClientPending}
      {clientQuery.data ? (
        <ConsentClientOrigin
          identity={identity}
          info={clientQuery.data}
          redirectUri={bridgedParams?.get("redirect_uri") ?? null}
        />
      ) : null}
      <ConsentOrganizationSelect
        activeOrganizationId={activeOrganizationId}
        disabled={isPending}
        onOrganizationSwitch={(organizationId) => {
          detached(
            handleOrganizationSwitch(organizationId),
            "consent.switch-organization",
          );
        }}
        organizationName={organizationName}
        organizations={organizations}
      />
      <ConsentPermissions
        scopes={scopes}
        switches={{ disabled: isPending, onSwitch, switchedOff }}
      />
      <ConsentAiClientRefusal refused={aiClientRefused} />
      {organizationsView.type === "error" && (
        <ConsentLoadError
          onRetry={() => {
            detached(organizationsView.retry(), "consent.organizations");
          }}
        />
      )}
      {clientQuery.isError && <ConsentLoadError />}
      <ConsentJurisdictionsNotice
        organizationId={activeOrganizationId}
        userId={userId}
      />
    </ConsentStepShell>
  );
};

type ConsentSubmission =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "error" }
  | { status: "connected"; receipt: ComponentProps<typeof ConsentSuccess> };
