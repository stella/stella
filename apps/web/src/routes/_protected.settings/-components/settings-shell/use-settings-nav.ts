import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

import { env } from "@/env";
import { browserSiteGrantsOptions } from "@/features/chat/browser-control/browser-site-grants";
import { browserSiteNotesOptions } from "@/features/chat/browser-control/browser-site-notes";
import { browserSites } from "@/features/chat/browser-control/browser-sites.logic";
import { useBrowserExtensionStoreUrl } from "@/features/chat/browser-control/use-browser-extension-store-url";
import { localRunnersOptions } from "@/features/chat/queries";
import { useStandingPermissions } from "@/features/chat/standing-permissions";
import { showsStandingPermissions } from "@/features/chat/standing-permissions.logic";
import { sharepointOffer } from "@/features/sharepoint/sharepoint-access.logic";
import { useSharepointViewer } from "@/features/sharepoint/sharepoint-hooks";
import { sharepointAccessOptions } from "@/features/sharepoint/sharepoint-queries";
import { orgSsoSettingsOptions } from "@/features/sso/sso-api";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingChromeEnabled } from "@/hooks/use-time-billing-preview";
import { authClient } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { betaFeaturesAvailable } from "@/lib/beta-features";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import { featureEnrolmentsOptions } from "@/queries/feature-enrolments";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import {
  DELETE_ORGANIZATION,
  hasSsoProvider,
  offersLocalRuns,
} from "@/routes/_protected.settings/-components/settings-availability.logic";
import { settingsNavGroups } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import { useMemberColumnsShown } from "@/routes/_protected.settings/-components/settings-shell/use-member-columns-shown";
import { useProviderSettingsKnownShown } from "@/routes/_protected.settings/organization/-components/organization/ai-provider-settings-boundary";

/** Not one attempt has come back yet; the retries go on under the menu. */
const unanswered = (query: UseQueryResult): boolean =>
  !query.isFetched && query.failureCount === 0;

/**
 * What only the search asks for: whether a page shows a setting to this
 * member. The answers are the page's own, read from what the app has already
 * loaded; the search sends no request for them and leaves a setting out until
 * its answer is known.
 */
const useKnownSettings = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const caller = { activeOrganizationId, userId };
  const previews = queryView(
    useQuery({
      ...featureEnrolmentsOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
      enabled: false,
    }),
  );
  const runners = useQuery({
    ...localRunnersOptions(activeOrganizationId),
    enabled: false,
  });
  const sso = queryView(
    useQuery({ ...orgSsoSettingsOptions(), enabled: false }),
  );
  const grants = useQuery({
    ...browserSiteGrantsOptions(caller),
    enabled: false,
  });
  const notes = useQuery({
    ...browserSiteNotesOptions(caller),
    enabled: false,
  });
  return {
    previews:
      previews.type === "items" && previews.refetchError === undefined
        ? previews.items.features.map((feature) => feature.featureId)
        : [],
    browserExtension: useBrowserExtensionStoreUrl() !== null,
    browserSites:
      browserSites({
        grants: queryView(grants),
        notes: queryView(notes),
      }).length > 0,
    alwaysAllowed: showsStandingPermissions(
      useStandingPermissions({ read: false }),
    ),
    addService: usePermissions({ organizationSettings: ["update"] }),
    deleteOrganization: usePermissions(DELETE_ORGANIZATION),
    memberColumns: useMemberColumnsShown(),
    localRuns: offersLocalRuns(queryView(runners)),
    providerSettings: useProviderSettingsKnownShown(),
    ssoProvider: sso.type === "items" && hasSsoProvider(sso.items),
  };
};

type UseSettingsNavOptions = {
  /** Whether to ask if this deployment offers SharePoint. Only a page that
   *  lists it asks; the search goes by what is already known. */
  readSharepoint: boolean;
};

/**
 * The settings the signed-in member may open, and how their role was read.
 * `reading` until everything the menu depends on has answered or failed once:
 * a menu drawn before that would grow under the pointer.
 */
export const useSettingsNav = ({ readSharepoint }: UseSettingsNavOptions) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const memoryEnabled = useCallerFeatureEnabled(CALLER_FEATURE.aiMemory);
  const citationCheck = useCallerFeatureEnabled(CALLER_FEATURE.citationCheck);
  const timeBilling = useTimeBillingChromeEnabled();
  // The same read `useTimeBillingChromeEnabled` makes and reports.
  const navigationQuery = useQuery(
    workspacesNavigationOptions({
      userId,
      organizationId: activeOrganizationId,
    }),
  );
  const roleQuery = useQuery(roleOptions);
  const roleView = queryView(roleQuery);
  useQueryViewError(roleView, "SettingsShell.role:query");
  // The same read `useCallerFeatureEnabled` makes and reports.
  const settingsQuery = useQuery(
    organizationSettingsOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const settingsView = queryView(settingsQuery);
  const known = useKnownSettings();
  const sharepointQuery = useQuery({
    ...sharepointAccessOptions(useSharepointViewer()),
    enabled: readSharepoint,
  });
  const sharepointView = queryView(sharepointQuery);
  const role =
    roleView.type === "items" && roleView.refetchError === undefined
      ? roleView.items
      : undefined;
  const groups = settingsNavGroups({
    role,
    memory:
      memoryEnabled &&
      role !== undefined &&
      authClient.organization.checkRolePermission({
        role,
        permissions: { chat: ["create"] },
      }),
    beta: betaFeaturesAvailable(),
    citationCheck,
    timeBilling,
    sharepoint: sharepointOffer(sharepointView) === "offered",
    ...known,
    usage: env.VITE_FEATURE_USAGE,
    practice:
      settingsView.type === "items"
        ? settingsView.items.practiceJurisdictions
        : undefined,
  });
  const reading =
    unanswered(roleQuery) ||
    unanswered(settingsQuery) ||
    // Time billing the browser remembers is drawn before it is read again.
    (unanswered(navigationQuery) && !timeBilling);
  return {
    groups,
    phase: reading ? ("reading" as const) : ("ready" as const),
    // A list of pages waits for SharePoint too: its section also gives the
    // section above it a name, which would push the rows down.
    sharepointPhase:
      readSharepoint && unanswered(sharepointQuery)
        ? ("reading" as const)
        : ("ready" as const),
    // The list's own read, for its row: the row never asks a second time.
    sharepointView,
    roleView,
  };
};
