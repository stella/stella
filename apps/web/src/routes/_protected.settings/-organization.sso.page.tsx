import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { BidiText } from "@stll/ui/bidi-text";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { TruncatedText } from "@stll/ui/truncated-text";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  orgSsoSettingsOptions,
  SSO_SETTINGS_QUERY_KEY,
} from "@/features/sso/sso-api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { organizationListOptions } from "@/lib/organization/list-options";
import { queryView } from "@/lib/query-view.logic";
import {
  hasSsoProvider,
  ssoStatusKey,
} from "@/routes/_protected.settings/-components/settings-availability.logic";
import {
  AutoConnectSection,
  useAutoConnectSettingsQuery,
} from "@/routes/_protected.settings/organization/-components/sso/auto-connect-section";
import { SsoActive } from "@/routes/_protected.settings/organization/-components/sso/sso-active";
import { SsoOverview } from "@/routes/_protected.settings/organization/-components/sso/sso-overview";
import { SsoProviderPicker } from "@/routes/_protected.settings/organization/-components/sso/sso-provider-picker";
import { SsoSetupWizard } from "@/routes/_protected.settings/organization/-components/sso/sso-setup-wizard";

import {
  OrganizationSsoPageShell,
  SsoOrganizationLinePending,
} from "./-organization.sso.pending";

const ssoRoute = getRouteApi("/_protected/settings/organization/sso");

/**
 * Organization SSO: the setup checklist until a provider is connected, the
 * provider picker and a provider's step-by-step guide while one is being
 * set up (`?setup=`), and the connections with their access rules after.
 */
export const OrganizationSsoPage = () => {
  const queryClient = useQueryClient();
  const t = useTranslations();
  const search = ssoRoute.useSearch({
    select: ({ connection, setup, step }) => ({ connection, setup, step }),
  });

  const settingsQuery = useQuery(orgSsoSettingsOptions());

  // Started beside the SSO settings read rather than once they arrive, so
  // the auto-connect section costs no extra network round.
  const autoConnectQuery = useAutoConnectSettingsQuery();

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: SSO_SETTINGS_QUERY_KEY });
  };

  // The setup and the settings act on the active organization, so the page
  // names it from the member's organization list the app shell already reads.
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const organizationView = queryView(
    useQuery({
      ...organizationListOptions(userId),
      select: (organizations) =>
        organizations.find(
          (organization) => organization.id === activeOrganizationId,
        )?.name,
    }),
  );
  // Until the name is read (or if it cannot be), the line keeps its pending
  // face rather than naming no organization.
  const organizationName =
    organizationView.type === "items" ? organizationView.items : undefined;

  const view = queryView(settingsQuery);
  if (view.type !== "items") {
    return (
      <OrganizationSsoPageShell organization={<SsoOrganizationLinePending />}>
        <QueryViewFeedback view={view} />
      </OrganizationSsoPageShell>
    );
  }
  const settings = view.items;

  if (search.setup === "picker") {
    return <SsoProviderPicker organizationName={organizationName} />;
  }
  if (search.setup !== undefined) {
    return (
      <SsoSetupWizard
        connectionId={search.connection}
        kind={search.setup}
        onChanged={invalidate}
        organizationName={organizationName}
        requestedStep={
          search.step === undefined
            ? undefined
            : parseIntegerToken(search.step, { sign: "unsigned" }).unwrapOr(
                undefined,
              )
        }
        settings={settings}
      />
    );
  }

  const status = t(ssoStatusKey(settings));
  return (
    <OrganizationSsoPageShell
      organization={
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          {organizationName === undefined ? (
            <SsoOrganizationLinePending />
          ) : (
            <DottedDetail
              title={<BidiText>{organizationName}</BidiText>}
              detail={t("settings.organization.sso.intro")}
            >
              {/* The card's title is the whole name, so the cut needs no hint. */}
              <TruncatedText
                className="block"
                hint={false}
                render={<BidiText />}
              >
                {organizationName}
              </TruncatedText>
            </DottedDetail>
          )}
          <span className="text-muted-foreground">{status}</span>
        </div>
      }
    >
      {hasSsoProvider(settings) ? (
        <SsoActive onChanged={invalidate} settings={settings} />
      ) : (
        <SsoOverview
          domains={settings.domains}
          domainsTruncated={settings.truncatedLists.includes("domains")}
          onChanged={invalidate}
        />
      )}
      <AutoConnectSection settingsQuery={autoConnectQuery} />
    </OrganizationSsoPageShell>
  );
};
