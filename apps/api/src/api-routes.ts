import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { env } from "@/api/env";
import { accountExportsRoute } from "@/api/handlers/account-exports/routes";
import {
  agentAuthConfirmRoute,
  agentAuthRoute,
} from "@/api/handlers/agent-auth/routes";
import { aiAutocompleteRoute } from "@/api/handlers/ai-autocomplete/routes";
import { aiConfigPublicRoute } from "@/api/handlers/ai-config/routes";
import { emailAIRoute } from "@/api/handlers/ai/routes";
import { apiKeysRoute } from "@/api/handlers/api-keys/routes";
import { auditLogsRoute } from "@/api/handlers/audit-logs/routes";
import {
  authCapabilitiesRoute,
  authMetadataRoute,
} from "@/api/handlers/auth/routes";
import { authUiRoute } from "@/api/handlers/auth/ui-routes";
import { bilingualTranslationsRoute } from "@/api/handlers/bilingual-translations/routes";
import { firmBillingCodesRoute } from "@/api/handlers/billing-codes/firm/routes";
import { billingCodesRoute } from "@/api/handlers/billing-codes/routes";
import { caseLawRoute } from "@/api/handlers/case-law/routes";
import { catalogueRoute } from "@/api/handlers/catalogue/routes";
import { chatMcpAppsRoute } from "@/api/handlers/chat/mcp-apps/routes";
import { chatRoute } from "@/api/handlers/chat/routes";
import {
  chatRunOutputsRoute,
  desktopRunnerAwaitedStepsRoute,
} from "@/api/handlers/chat/run-outputs/routes";
import {
  clauseCategoriesRoute,
  clausesRoute,
} from "@/api/handlers/clauses/routes";
import { clientInvoicesRoute } from "@/api/handlers/client-invoices/routes";
import { conflictChecksRoute } from "@/api/handlers/conflict-checks/routes";
import { contactsRoute } from "@/api/handlers/contacts/routes";
import { dataExportsRoute } from "@/api/handlers/data-exports/routes";
import { desktopFeatureAccessRoute } from "@/api/handlers/desktop-feature-access/routes";
import { desktopPresenceRoute } from "@/api/handlers/desktop-presence/routes";
import { desktopRegistryRoute } from "@/api/handlers/desktop-registry/routes";
import { desktopRunnerRoute } from "@/api/handlers/desktop-runner/routes";
import { desktopTimeEntriesRoute } from "@/api/handlers/desktop-time-entries/routes";
import {
  desktopDictationRoute,
  dictationRoute,
} from "@/api/handlers/dictation/routes";
import { documentReviewPassagesRoute } from "@/api/handlers/document-reviews/passages-routes";
import { documentReviewsRoute } from "@/api/handlers/document-reviews/routes";
import { documentTranslationsRoute } from "@/api/handlers/document-translations/routes";
import { documentTypesRoute } from "@/api/handlers/document-types/routes";
import { documentsRoute } from "@/api/handlers/documents/routes";
import { docxSuggestionsRoute } from "@/api/handlers/docx-suggestions/routes";
import { emailUnsubscribeRoute } from "@/api/handlers/email-unsubscribe/route";
import { desktopEditSessionsRoute } from "@/api/handlers/entities/desktop-edit-sessions-route";
import { pdfSigningSessionsRoute } from "@/api/handlers/entities/pdf-signing-sessions-route";
import { entitiesRoute } from "@/api/handlers/entities/routes";
import { entityViewsRoute } from "@/api/handlers/entity-views/routes";
import { expensesRoute } from "@/api/handlers/expenses/routes";
import { externalPreviewRoute } from "@/api/handlers/external-preview/routes";
import {
  feedbackPublicRoute,
  feedbackRoute,
} from "@/api/handlers/feedback/routes";
import { fieldsRoute } from "@/api/handlers/fields/routes";
import { fileContentRoute, filesRoute } from "@/api/handlers/files/route-table";
import { flowsRoute } from "@/api/handlers/flows/routes";
import { flowRunsRoute } from "@/api/handlers/flows/run-route";
import { folioCollabRoute } from "@/api/handlers/folio-collab/routes";
import { healthRoute } from "@/api/handlers/health/routes";
import { hostedUsageWebhookRoute } from "@/api/handlers/hosted-usage-webhook/routes";
import { inboxRoute } from "@/api/handlers/inbox/routes";
import { invoiceLinksRoute } from "@/api/handlers/invoice-links/routes";
import { invoiceReportsRoute } from "@/api/handlers/invoice-reports/routes";
import { invoicesRoute } from "@/api/handlers/invoices/routes";
import { legalReaderRoute } from "@/api/handlers/legal-reader/routes";
import { legalResolveRoute } from "@/api/handlers/legal-resolve/routes";
import { legislationCorpusRoute } from "@/api/handlers/legislation/corpus-routes";
import { publicLegislationRoute } from "@/api/handlers/legislation/public-routes";
import { legislationRoute } from "@/api/handlers/legislation/routes";
import { libraryRoute } from "@/api/handlers/library/routes";
import { listsRoute } from "@/api/handlers/lists/routes";
import { mcpAppSandboxRoute } from "@/api/handlers/mcp-app-sandbox/routes";
import { mcpConnectorsRoute } from "@/api/handlers/mcp-connectors/routes";
import { mcpRoute } from "@/api/handlers/mcp/routes";
import { meRoute } from "@/api/handlers/me/routes";
import { memoriesRoute } from "@/api/handlers/memories/routes";
import { mobileUpdatesRoute } from "@/api/handlers/mobile-updates/routes";
import { notificationsRoute } from "@/api/handlers/notifications/routes";
import { numberSeriesRoute } from "@/api/handlers/number-series/routes";
import { operatorRoute } from "@/api/handlers/operator/routes";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import { organizationsRoute } from "@/api/handlers/organizations/routes";
import { outboundActionsRoute } from "@/api/handlers/outbound-actions/routes";
import { pinSyncRoute } from "@/api/handlers/pin-sync/routes";
import { playbooksRoute } from "@/api/handlers/playbooks/routes";
import { playbookRunsRoute } from "@/api/handlers/playbooks/run-route";
import { propertiesRoute } from "@/api/handlers/properties/routes";
import { publicKnowledgeRoute } from "@/api/handlers/public-knowledge/routes";
import { rateCardsRoute } from "@/api/handlers/rates/cards/routes";
import { ratesRoute } from "@/api/handlers/rates/routes";
import { recordingTranscriptionsRoute } from "@/api/handlers/recording-transcriptions/routes";
import { reportsRoute } from "@/api/handlers/reports/routes";
import { publicSanctionsRoute } from "@/api/handlers/sanctions/public-routes";
import { savedSearchesRoute } from "@/api/handlers/saved-searches/routes";
import { savedTimeNarrativesRoute } from "@/api/handlers/saved-time-narratives/routes";
import { searchHistoryRoute } from "@/api/handlers/search-history/routes";
import { searchRoute } from "@/api/handlers/search/routes";
import { sellerProfilesRoute } from "@/api/handlers/seller-profiles/routes";
import { sharepointRoute } from "@/api/handlers/sharepoint/routes";
import { signalsRoute } from "@/api/handlers/signals/routes";
import { skillBlindTestsRoute } from "@/api/handlers/skill-blind-tests/routes";
import { skillBuildsRoute } from "@/api/handlers/skill-builds/routes";
import { skillsRoute } from "@/api/handlers/skills/routes";
import { smokeRoute } from "@/api/handlers/smoke/routes";
import { softLawRoute } from "@/api/handlers/soft-law/routes";
import { styleSetsRoute } from "@/api/handlers/style-sets/routes";
import { syntheticRoute } from "@/api/handlers/synthetic/routes";
import { myTasksRoute, tasksRoute } from "@/api/handlers/tasks/routes";
import { templatePacksRoute } from "@/api/handlers/template-packs/routes";
import { templateRecipesRoute } from "@/api/handlers/template-recipes/routes";
import {
  templateCategoriesRoute,
  templatesRoute,
} from "@/api/handlers/templates/routes";
import { timeApprovalQueueRoute } from "@/api/handlers/time-entries/approval-queue/routes";
import { internalTimeEntriesRoute } from "@/api/handlers/time-entries/internal/routes";
import { myTimeEntriesRoute } from "@/api/handlers/time-entries/me/routes";
import { memberTimeTargetsRoute } from "@/api/handlers/time-entries/members/routes";
import { timeEntryReportRoute } from "@/api/handlers/time-entries/report/routes";
import { timeEntriesRoute } from "@/api/handlers/time-entries/routes";
import { timeTimersRoute } from "@/api/handlers/time-timers/routes";
import {
  desktopDictationTranscriptAudioRoute,
  uploadsRoute,
} from "@/api/handlers/uploads/routes";
import { usageRoute } from "@/api/handlers/usage/routes";
import { userFilesRoute } from "@/api/handlers/user-files/routes";
import { vatRateRoute } from "@/api/handlers/vat-rates/routes";
import { verifyAuthRoute } from "@/api/handlers/verify/routes";
import { viewTemplatesRoute } from "@/api/handlers/view-templates/routes";
import { viewsRoute } from "@/api/handlers/views/routes";
import { visualSandboxRoute } from "@/api/handlers/visual-sandbox/routes";
import { wellKnownRoute } from "@/api/handlers/well-known/routes";
import { myWorkRoute } from "@/api/handlers/work-obligations/my-work-route";
import { workObligationsRoute } from "@/api/handlers/work-obligations/routes";
import { workspaceEventsRoute } from "@/api/handlers/workspaces/events";
import { workspacesRoute } from "@/api/handlers/workspaces/routes";
import { mount, routes, servedIfLoaded } from "@/api/http/route";
import { getAuth } from "@/api/lib/auth";
import { AUTH_API_ROUTE, AUTH_SCIM_API_ROUTE } from "@/api/lib/auth/auth-paths";
import { defineEndpoint } from "@/api/lib/endpoints";
import { API_RATE_LIMITS } from "@/api/lib/limits";
import { createPublicCorpusRateLimitComposition } from "@/api/lib/rate-limit/public-corpus-rate-limit-composition";
import { rateLimit } from "@/api/lib/rate-limit/rate-limit";
import { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";
import { isLocalDevOpen } from "@/api/runtime-mode";

// Local development routes exist only in an open runtime. The module is
// imported on demand because it loads seeding and search maintenance.
const localDevRoutes = isLocalDevOpen()
  ? await import("@/api/handlers/dev/routes")
  : undefined;

/** Better Auth owns its endpoints, their bodies and their cookies. */
const betterAuthHandler = defineEndpoint.public(
  {
    effect: "write",
    bodyMode: "none",
    aggregateMutation: {
      type: "independent",
      reason:
        "Better Auth owns its account, session and organization tables and writes them through its own adapter.",
    },
  },
  async ({ request }) => await getAuth().handler(request),
);

const agentAuthBudget = rateLimit({
  duration: API_RATE_LIMITS.agentAuth.duration,
  max: API_RATE_LIMITS.agentAuth.max,
  budget: { name: "api.agent_auth.address", keyKind: "address" },
  ...createRedisRateLimit({
    failurePolicy: "fail_open_local",
    scope: "agent-auth",
  }),
});

// The session-authed confirm endpoint sits at a fixed root path, outside the
// shared `/v1` budget, so this mutating endpoint has its own.
const agentAuthConfirmBudget = rateLimit({
  duration: API_RATE_LIMITS.api.duration,
  max: API_RATE_LIMITS.api.max,
  budget: { name: "api.agent_auth_confirm.address", keyKind: "address" },
  ...createRedisRateLimit({
    failurePolicy: "fail_open_local",
    scope: "agent-auth-confirm",
  }),
});

/**
 * Every route the API serves, in one table. Composed with `mount()` only, so
 * the group keeps every route's types for the web contract.
 */
export const apiRoutes = mount([
  mount(
    [
      authUiRoute,
      authMetadataRoute,
      mount([agentAuthRoute], { middleware: [agentAuthBudget] }),
      mount([agentAuthConfirmRoute], { middleware: [agentAuthConfirmBudget] }),
      wellKnownRoute,
      routes({
        [AUTH_API_ROUTE]: { GET: betterAuthHandler, POST: betterAuthHandler },
        // The most specific pattern answers with no fallback to the mount
        // above, so the SCIM subtree serves its reads and creates as well.
        [AUTH_SCIM_API_ROUTE]: {
          GET: betterAuthHandler,
          POST: betterAuthHandler,
          PUT: betterAuthHandler,
          PATCH: betterAuthHandler,
          DELETE: betterAuthHandler,
        },
      }),
    ],
    {
      deployment: {
        type: "always-on",
        reason:
          "Authentication, OAuth discovery, and session endpoints are available on every deployment",
      },
    },
  ),
  mount([healthRoute, hostedUsageWebhookRoute, smokeRoute], {
    deployment: {
      type: "always-on",
      reason:
        "Health probes, hosted usage ingestion, and smoke endpoints are available on every deployment",
    },
  }),
  operatorRoute,
  // The MCP transports carry their own budget; discovery and preflight are
  // unmetered.
  mount([mcpRoute, mcpAppSandboxRoute, visualSandboxRoute], {
    deployment: {
      type: "always-on",
      reason:
        "MCP transports and sandbox hosts are available on every deployment",
    },
  }),
  aiAutocompleteRoute,
  mount(
    [
      feedbackPublicRoute,
      notificationsRoute,
      feedbackRoute,
      pdfSigningSessionsRoute,
      emailUnsubscribeRoute,
    ],
    {
      deployment: {
        type: "always-on",
        reason:
          "User notifications, email unsubscribe links, feedback, and PDF signing handoffs are available on every deployment",
      },
    },
  ),
  invoiceLinksRoute,
  memoriesRoute,
  timeApprovalQueueRoute,
  internalTimeEntriesRoute,
  myTimeEntriesRoute,
  timeEntryReportRoute,
  invoiceReportsRoute,
  conflictChecksRoute,
  memberTimeTargetsRoute,
  timeTimersRoute,
  servedIfLoaded(localDevRoutes?.devPublicRoute),
  syntheticRoute,
  mount(
    [
      mount(
        [
          authCapabilitiesRoute,
          workspaceEventsRoute,
          workspacesRoute,
          playbooksRoute,
          playbookRunsRoute,
          documentReviewsRoute,
          documentReviewPassagesRoute,
          documentTranslationsRoute,
          recordingTranscriptionsRoute,
          documentsRoute,
          bilingualTranslationsRoute,
          reportsRoute,
          flowsRoute,
          inboxRoute,
          signalsRoute,
          flowRunsRoute,
          documentTypesRoute,
          propertiesRoute,
          fileContentRoute,
          filesRoute,
          folioCollabRoute,
          desktopEditSessionsRoute,
          uploadsRoute,
          entitiesRoute,
          docxSuggestionsRoute,
          fieldsRoute,
          templatesRoute,
          styleSetsRoute,
          templateCategoriesRoute,
          templateRecipesRoute,
          externalPreviewRoute,
          mcpConnectorsRoute,
          sharepointRoute,
          outboundActionsRoute,
          catalogueRoute,
          organizationSettingsRoute,
          organizationsRoute,
          apiKeysRoute,
          desktopRegistryRoute,
          aiConfigPublicRoute,
          clauseCategoriesRoute,
          clausesRoute,
          libraryRoute,
          contactsRoute,
          publicSanctionsRoute,
          mobileUpdatesRoute,
          searchRoute,
          savedSearchesRoute,
          searchHistoryRoute,
          auditLogsRoute,
          legalReaderRoute,
          chatRoute,
          chatMcpAppsRoute,
          chatRunOutputsRoute,
          desktopRunnerAwaitedStepsRoute,
          dictationRoute,
          emailAIRoute,
          userFilesRoute,
          skillsRoute,
          skillBlindTestsRoute,
          skillBuildsRoute,
          viewTemplatesRoute,
          viewsRoute,
          entityViewsRoute,
          tasksRoute,
          myTasksRoute,
          accountExportsRoute,
          dataExportsRoute,
          meRoute,
          verifyAuthRoute,
        ],
        {
          deployment: {
            type: "always-on",
            reason:
              "Core workspace, document, chat, search, template, and organization routes are available on every deployment; gated sub-routes declare their own flag",
          },
        },
      ),
      templatePacksRoute,
      timeEntriesRoute,
      billingCodesRoute,
      ratesRoute,
      expensesRoute,
      invoicesRoute,
      clientInvoicesRoute,
      sellerProfilesRoute,
      rateCardsRoute,
      firmBillingCodesRoute,
      numberSeriesRoute,
      vatRateRoute,
      legislationRoute,
      legislationCorpusRoute,
      softLawRoute,
      publicLegislationRoute,
      publicKnowledgeRoute,
      savedTimeNarrativesRoute,
      caseLawRoute,
      legalResolveRoute,
      usageRoute,
      listsRoute,
      workObligationsRoute,
      myWorkRoute,
      servedIfLoaded(localDevRoutes?.devRoute),
    ],
    {
      prefix: STELLA_API_VERSION_PREFIX,
      // The shared budget, and the public corpus classes' own buckets. A
      // route with a dedicated budget is charged there instead.
      middleware: createPublicCorpusRateLimitComposition({
        // The dev-only e2e walk measures navigation, not abuse budgets.
        skipShared: () => env.E2E_DISABLE_AUTH_RATE_LIMIT,
      }),
    },
  ),
  desktopPresenceRoute,
  pinSyncRoute,
  desktopFeatureAccessRoute,
  desktopTimeEntriesRoute,
  desktopDictationRoute,
  desktopDictationTranscriptAudioRoute,
  desktopRunnerRoute,
]);
