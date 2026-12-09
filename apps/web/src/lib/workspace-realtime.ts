import {
  type DefaultError,
  type DefinedInitialDataOptions,
  type DefinedUseQueryResult,
  hashKey,
  matchQuery,
  partialMatchKey,
  type QueryClient,
  type QueryKey,
  useMutation,
  type UseMutationOptions,
  type UseMutationResult,
  useQuery,
  useQueryClient,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { revokeOtherSessions, updateUser } from "better-auth/api";
import type { OrganizationCreator } from "better-auth/plugins";
import { panic, Result } from "better-result";

import {
  parseWorkspaceRealtimeEvent,
  REALTIME_EVENT_TYPE,
  RESOURCE_CHANGE_TYPE,
  RESOURCE_TYPE,
  type ResourceChange,
  type ResourceType,
  type WorkspaceRealtimeEvent,
} from "@stll/api-contract";
import type { SESSION_SIGN_IN_REVIEW_PATH } from "@stll/api-contract/session-sign-ins";

import {
  captureSessionQueryOwner,
  hasCurrentAuthQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import type {
  REVOKE_SESSION_BY_ID_PATH,
  SessionSignInsWriteRoute,
} from "@/lib/account/session-sign-ins-client";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import {
  fileContentByFieldQueryRoot,
  fileMetadataByFieldQueryRoot,
  filesQueryRoot,
} from "@/lib/files/file-metadata-query.logic";
import {
  agentSkillsQueryRoot,
  allCorrespondenceQueryRoot,
  billingCodesQueryRoot,
  catalogueQueryRoot,
  contactsQueryRoot,
  expensesQueryRoot,
  flowRunsQueryRoot,
  invoicesQueryRoot,
  legalListsQueryRoot,
  mcpQueryRoot,
  organizationQueryRoot,
  organizationSettingsQueryRoot,
  propertiesQueryRoot,
  ratesQueryRoot,
  tasksQueryRoot,
  timeEntriesQueryRoot,
  workspaceAnonymizationAllowlistQueryRoot,
  workspaceAnonymizationTermsQueryRoot,
  workspaceContactsQueryRoot,
  workspaceMembersQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";
import {
  entitiesKeys,
  isEntityCollectionQueryKey,
} from "@/lib/workspaces/queries/entities.logic";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { viewsRootKey } from "@/lib/workspaces/queries/views.logic";
import {
  workspaceJustificationsQueryRoot,
  workspaceWorkflowQueryRoot,
} from "@/lib/workspaces/queries/workspace.logic";
import { getRealtimeRefreshScheduler } from "@/lib/workspaces/realtime-refresh";
import {
  canInvalidateResourceQuery,
  canRefreshResourceQuery,
  isIdentityOwnedResourceQuery,
  resourceRefreshIdentity,
} from "@/lib/workspaces/resource-query-identity";
import type {
  ResourceQueryOwner,
  ResourceQueryScopeIdentity,
  ResourceRefreshContext,
} from "@/lib/workspaces/resource-query-identity";

type ResourceChangeScopeIdentity =
  { type: "workspace"; workspaceId: string } | { type: "organization" };

type ResourceReads =
  | {
      resources: readonly [ResourceType, ...ResourceType[]];
      scope: ResourceQueryScopeIdentity;
      organizationReads?: {
        organizationId: string;
        resources: readonly [ResourceType, ...ResourceType[]];
      };
      /**
       * Writes of this client that update the reader's cached data in place
       * (an optimistic write the server's answer confirms), so their commit
       * does not mark it stale. Another client's write still does, through
       * the realtime event.
       */
      keptCurrentBy?: readonly [
        ResourceMutationName,
        ...ResourceMutationName[],
      ];
    }
  | { type: "independent" };

type ResourceQueryMeta = Record<string, unknown> & {
  resourceReads?: ResourceReads;
};

type AuthPluginEndpointWrite<
  TEndpoint extends keyof ReturnType<OrganizationCreator>["endpoints"],
> = {
  type: "auth-plugin-endpoint";
  plugin: "organization";
  endpoint: TEndpoint;
  method: ReturnType<OrganizationCreator>["endpoints"][TEndpoint]["options"]["method"];
  route: ReturnType<OrganizationCreator>["endpoints"][TEndpoint]["path"];
};

type AuthCoreRevokeOtherSessionsWrite = {
  type: "auth-core-endpoint";
  endpoint: "revokeOtherSessions";
  method: (typeof revokeOtherSessions)["options"]["method"];
  route: (typeof revokeOtherSessions)["path"];
};

/** A write to one of the API's own account session endpoints
 *  (`sessionSignInsClient`). */
type SessionSignInsWrite<TRoute extends SessionSignInsWriteRoute> = {
  type: "auth-plugin-endpoint";
  plugin: "session-sign-ins";
  method: "POST";
  route: TRoute;
};

type AuthCoreUserUpdateWrite = {
  type: "auth-core-endpoint";
  endpoint: "updateUser";
  method: ReturnType<typeof updateUser>["options"]["method"];
  route: ReturnType<typeof updateUser>["path"];
};

declare module "@tanstack/react-query" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- module augmentation requires an interface for declaration merging
  interface Register {
    queryMeta: ResourceQueryMeta;
  }
}

/** Declares resource dependencies or independence without changing cache identity. */
export const resourceQueryOptions = <
  TOptions extends { queryKey: QueryKey; meta?: ResourceQueryMeta },
  TReads extends ResourceReads,
>(
  options: TOptions,
  resourceReads: TReads,
) => ({
  ...options,
  meta: { ...options.meta, resourceReads },
});

/**
 * A TanStack Query hook that requires a compile-time `resourceReads`
 * declaration and attaches it via `resourceQueryOptions(...)` without
 * changing cache identity.
 */
export function useResourceQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: DefinedInitialDataOptions<TQueryFnData, TError, TData, TQueryKey> & {
    resourceReads: ResourceReads;
  },
  queryClient?: QueryClient,
): DefinedUseQueryResult<TData, TError>;
export function useResourceQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> & {
    resourceReads: ResourceReads;
  },
  queryClient?: QueryClient,
): UseQueryResult<TData, TError>;
export function useResourceQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  {
    resourceReads,
    ...options
  }: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> & {
    resourceReads: ResourceReads;
  },
  queryClient?: QueryClient,
): UseQueryResult<TData, TError> {
  return useQuery(resourceQueryOptions(options, resourceReads), queryClient);
}

export const RESOURCE_MUTATION_CONTRACTS = {
  updateUser: {
    writes: [
      {
        type: "auth-core-endpoint",
        endpoint: "updateUser",
        method: "POST",
        route: "/update-user",
      } satisfies AuthCoreUserUpdateWrite,
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  addWorkspaceMember: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/workspaces/:workspaceId/members",
      },
    ],
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  removeWorkspaceMember: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/workspaces/:workspaceId/members/:userId",
      },
    ],
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  createWorkspace: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/workspaces",
      },
    ],
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  deleteWorkspace: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/workspaces/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  createContact: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/contacts",
      },
    ],
    resources: [RESOURCE_TYPE.CONTACT],
  },
  changeSellerLogo: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/seller-profiles/:sellerProfileId/logo/uploads",
      },
      {
        type: "handler-route",
        method: "PUT",
        route: "/seller-profiles/:sellerProfileId/logo",
      },
      {
        type: "handler-route",
        method: "DELETE",
        route: "/seller-profiles/:sellerProfileId/logo",
      },
    ],
    resources: [RESOURCE_TYPE.SELLER_PROFILE],
  },
  updateWorkspace: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/workspaces/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  // Whom the owner shares one of their chats with (a named colleague, or
  // everyone in its matter) and what each may do in it.
  changeChatThreadShares: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/chat/threads/:threadId/shares",
      },
      {
        type: "handler-route",
        method: "PATCH",
        route: "/chat/threads/:threadId/shares/members/:userId",
      },
      {
        type: "handler-route",
        method: "DELETE",
        route: "/chat/threads/:threadId/shares/members/:userId",
      },
      {
        type: "handler-route",
        method: "PUT",
        route: "/chat/threads/:threadId/shares/matter",
      },
      {
        type: "handler-route",
        method: "DELETE",
        route: "/chat/threads/:threadId/shares/matter",
      },
    ],
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // A private copy of a chat, whole or up to one message.
  forkChatThread: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/chat/threads/:threadId/fork",
      },
    ],
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // A reader leaving a chat shared with them by name.
  leaveChatThread: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/chat/threads/:threadId/shares/me",
      },
    ],
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // The member's own reminder for when a chat's usage limit resets.
  changeChatLimitReminder: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/chat/threads/:threadId/limit-reminder",
      },
      {
        type: "handler-route",
        method: "DELETE",
        route: "/chat/threads/:threadId/limit-reminder",
      },
    ],
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  createInvoice: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/client-invoices/:clientId",
      },
      {
        type: "handler-route",
        method: "PUT",
        route: "/invoices/:workspaceId",
      },
      {
        type: "handler-route",
        method: "POST",
        route: "/invoices/:workspaceId/:invoiceId/transition",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  createCreditNote: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/invoices/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  createAdvanceInvoice: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/invoices/:workspaceId",
      },
      {
        type: "handler-route",
        method: "POST",
        route: "/invoices/:workspaceId/:invoiceId/lines",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  // The paid advances a draft final invoice deducts, replaced as a set.
  deductInvoiceAdvances: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/invoices/:workspaceId/:invoiceId",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  transitionInvoice: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/invoices/:workspaceId/:invoiceId/transition",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  revokeInvoiceSend: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/invoices/:workspaceId/:invoiceId/sends/:sendId/revoke",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  // A public invoice link's file: the server records the access and the
  // first view on the invoice's send, which no member session caches.
  openInvoiceLinkFile: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/public/invoice-links/download",
      },
    ],
    resources: [RESOURCE_TYPE.INVOICE],
  },
  updateTask: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/tasks/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.ENTITY],
    // Any change to a task, its status included. A task is an entity: its own
    // queries and every entity collection, the matter's tasks and its
    // overview included, refresh.
    changedEntity: "entityId",
  },
  moveEntity: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/entities/:workspaceId/move",
      },
    ],
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  importInfoSoudAgenda: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/workspaces/:workspaceId/infosoud/import-agenda",
      },
    ],
    resources: [RESOURCE_TYPE.ENTITY],
  },
  renameEntity: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/entities/:workspaceId/rename",
      },
    ],
    resources: [RESOURCE_TYPE.ENTITY],
    // One entity changes, named by this variable: its own queries and every
    // entity collection refresh, never the other cached entity details.
    changedEntity: "entityId",
  },
  installCatalogueEntry: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/catalogue/install-skill",
      },
      { type: "handler-route", method: "POST", route: "/mcp/connectors" },
      {
        type: "handler-route",
        method: "PATCH",
        route: "/mcp/native-tools/:slug",
      },
    ],
    resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.MCP_CONNECTOR],
  },
  uninstallCatalogueEntry: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/mcp/connectors/:slug",
      },
      {
        type: "handler-route",
        method: "PATCH",
        route: "/mcp/native-tools/:slug",
      },
      { type: "handler-route", method: "DELETE", route: "/skills/:skillId" },
    ],
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
      RESOURCE_TYPE.MCP_CONNECTOR,
    ],
  },
  // An owner or admin sets a member's additional billing visibility; the
  // member list and every member's permission reads refresh.
  updateMemberBillingAccess: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/organization-settings/members/:memberId/billing",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION, RESOURCE_TYPE.USER],
  },
  // The team's billing codes, offered in every matter beside its own.
  createTeamBillingCode: {
    writes: [
      { type: "handler-route", method: "PUT", route: "/firm-billing-codes" },
    ],
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  updateTeamBillingCode: {
    writes: [
      { type: "handler-route", method: "PATCH", route: "/firm-billing-codes" },
    ],
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  deleteTeamBillingCode: {
    writes: [
      { type: "handler-route", method: "DELETE", route: "/firm-billing-codes" },
    ],
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  // The team's and clients' rate cards and their rate lines.
  createRateCard: {
    writes: [{ type: "handler-route", method: "PUT", route: "/rate-cards" }],
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  updateRateCard: {
    writes: [{ type: "handler-route", method: "PATCH", route: "/rate-cards" }],
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  deleteRateCard: {
    writes: [{ type: "handler-route", method: "DELETE", route: "/rate-cards" }],
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  createRateCardEntry: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/rate-cards/:rateTableId/entries",
      },
    ],
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  deleteRateCardEntry: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/rate-cards/:rateTableId/entries",
      },
    ],
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  // An administrator decides whether AI actions may run on members'
  // computers; the organization settings read shows the switch.
  updateDesktopAIActions: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/desktop-ai-actions",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator turns the decision model on or off for verification
  // verdicts; the organization's AI configuration read shows the switch.
  saveOrganizationSsoPolicy: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/organization-settings/sso/policy",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator requires two-factor of every member or stops
  // requiring it; the organization's two-factor settings read shows it.
  saveOrganizationTwoFactorPolicy: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/organization-settings/two-factor/policy",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator removes the two-factor of a member who lost their
  // authenticator; the settings read lists who has it set up.
  resetOrganizationMemberTwoFactor: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/two-factor/members/:memberId/reset",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  registerOidcSsoProvider: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/providers",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  registerSamlSsoProvider: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/providers/saml",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  approveOrganizationSsoPendingMember: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/pending-members/:pendingId/approve",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  createOrganizationScimToken: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/scim-tokens",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  revokeOrganizationScimToken: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/organization-settings/sso/scim-tokens/:tokenId",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  rejectOrganizationSsoPendingMember: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/pending-members/:pendingId/reject",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  probeOidcSsoProvider: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/providers/test",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  importSamlSsoMetadata: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/saml/parse-metadata",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  removeOrganizationSsoProvider: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/organization-settings/sso/providers/:providerId",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  addOrganizationSsoDomain: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/domains",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  verifyOrganizationSsoDomain: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/sso/domains/:domainId/verify",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  removeOrganizationSsoDomain: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/organization-settings/sso/domains/:domainId",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updateVerificationDecisionModel: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/verification-decision-model",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // A skill drafted from a chat is stored as a new private, disabled skill;
  // the skills lists refresh. Drafting it is a read and stores nothing.
  saveSkillDraft: {
    writes: [
      { type: "handler-route", method: "POST", route: "/skills/save-draft" },
    ],
    resources: [RESOURCE_TYPE.AGENT_SKILL],
  },
  updateNativeTool: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/mcp/native-tools/:slug",
      },
    ],
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  addMcpServer: {
    writes: [
      { type: "handler-route", method: "POST", route: "/mcp/connectors" },
    ],
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  connectMcpServer: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/mcp/connectors/:slug/connect",
      },
    ],
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  saveMcpToken: {
    writes: [
      { type: "handler-route", method: "POST", route: "/mcp/connections" },
    ],
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  // The member removes research notes the agent kept about a website, one
  // by one or a whole website's; the Settings list refreshes.
  removeBrowserSiteNote: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/chat/browser-site-notes/:noteId",
      },
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  removeBrowserSiteNotesForSite: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/chat/browser-site-notes/sites",
      },
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  // The member lets chat turns work in a folder linked on their computer;
  // the computers' report, which lists the folder's approval, refreshes.
  approveLocalFolder: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/chat/local-runners/:desktopId/folders/:linkId/approval",
      },
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  // The account holder signs one of their devices out, signs out every
  // device but this one, or answers whether a sign-in was theirs; the
  // account's session and sign-in lists refresh.
  revokeSession: {
    writes: [
      {
        type: "auth-plugin-endpoint",
        plugin: "session-sign-ins",
        method: "POST",
        route: "/revoke-session-by-id",
      } satisfies SessionSignInsWrite<typeof REVOKE_SESSION_BY_ID_PATH>,
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  revokeOtherSessions: {
    writes: [
      {
        type: "auth-core-endpoint",
        endpoint: "revokeOtherSessions",
        method: "POST",
        route: "/revoke-other-sessions",
      } satisfies AuthCoreRevokeOtherSessionsWrite,
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  reviewSessionSignIn: {
    writes: [
      {
        type: "auth-plugin-endpoint",
        plugin: "session-sign-ins",
        method: "POST",
        route: "/session-sign-ins/review",
      } satisfies SessionSignInsWrite<typeof SESSION_SIGN_IN_REVIEW_PATH>,
    ],
    resources: [RESOURCE_TYPE.USER],
  },
  deleteOrganization: {
    writes: [
      {
        type: "auth-plugin-endpoint",
        plugin: "organization",
        endpoint: "deleteOrganization",
        method: "POST",
        route: "/organization/delete",
      } satisfies AuthPluginEndpointWrite<"deleteOrganization">,
      {
        type: "auth-plugin-endpoint",
        plugin: "organization",
        endpoint: "leaveOrganization",
        method: "POST",
        route: "/organization/leave",
      } satisfies AuthPluginEndpointWrite<"leaveOrganization">,
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // The organization's dictation words: one list, read by its settings page.
  addDictationVocabulary: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/organization-settings/dictation-vocabulary",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  deleteDictationVocabulary: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/organization-settings/dictation-vocabulary",
      },
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updateOrganization: {
    writes: [
      {
        type: "auth-plugin-endpoint",
        plugin: "organization",
        endpoint: "updateOrganization",
        method: "POST",
        route: "/organization/update",
      } satisfies AuthPluginEndpointWrite<"updateOrganization">,
    ],
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // A reviewer's decision on a claim changes the verification as reviewers
  // see it: the run read (kept current in place by the decision's own cache
  // write), its review history and the list's graph.
  recordClaimReview: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/claim-reviews",
      },
    ],
    resources: [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION],
  },
  createTask: {
    writes: [
      { type: "handler-route", method: "PUT", route: "/tasks/:workspaceId" },
    ],
    resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.LEGAL_LIST],
  },
  startRecordingTranscription: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/workspaces/:workspaceId/recording-transcriptions/runs",
      },
    ],
    resources: [RESOURCE_TYPE.ENTITY],
  },
  createListItemSource: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/item-sources",
      },
    ],
    resources: [RESOURCE_TYPE.LEGAL_LIST],
  },
  recheckClaim: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/claim-rechecks",
      },
    ],
    resources: [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION],
  },
  // A resumed addition executes only the writes its progress has not committed.
  addClaimFact: {
    writes: [
      { type: "handler-route", method: "PUT", route: "/tasks/:workspaceId" },
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/item-sources",
      },
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/claim-reviews",
      },
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/claim-rechecks",
      },
    ],
    resources: [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.LEGAL_LIST,
      RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
    ],
  },
  acceptRoutineClaims: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/lists/:workspaceId/claim-reviews/bulk",
      },
    ],
    resources: [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION],
  },
  createTimeEntry: {
    writes: [
      {
        type: "handler-route",
        method: "PUT",
        route: "/time-entries/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  updateTimeEntry: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/time-entries/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  deleteTimeEntry: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/time-entries/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  decideTimeSuggestion: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/time-entries/:workspaceId/suggestions/decisions",
      },
    ],
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  updateExpense: {
    writes: [
      {
        type: "handler-route",
        method: "PATCH",
        route: "/expenses/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.EXPENSE],
  },
  deleteExpense: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/expenses/:workspaceId",
      },
    ],
    resources: [RESOURCE_TYPE.EXPENSE],
  },
  updateProperty: {
    writes: [
      {
        type: "handler-route",
        method: "POST",
        route: "/properties/:workspaceId/property/:propertyId",
      },
    ],
    resources: [RESOURCE_TYPE.PROPERTY],
  },
  deleteProperty: {
    writes: [
      {
        type: "handler-route",
        method: "DELETE",
        route: "/properties/:workspaceId/property/:propertyId",
      },
    ],
    resources: [RESOURCE_TYPE.PROPERTY],
  },
} as const;

type ResourceMutationName = keyof typeof RESOURCE_MUTATION_CONTRACTS;

/**
 * Writes a public page makes with a link token instead of a member session:
 * every route they post to is a public one.
 */
type PublicTokenResourceMutationName = {
  [
    TMutation in ResourceMutationName
  ]: (typeof RESOURCE_MUTATION_CONTRACTS)[TMutation]["writes"][number] extends {
    route: `/public/${string}`;
  }
    ? TMutation
    : never;
}[ResourceMutationName];

type PrimaryResourceMutationName = Exclude<
  ResourceMutationName,
  "updateUser" | PublicTokenResourceMutationName
>;

/**
 * The variable naming the one entity a contract changes, if it names one.
 * Distributes over a union of contracts, so a write that may be any of them
 * carries every variable one of them names.
 */
type ChangedEntityVariable<TMutation extends ResourceMutationName> =
  TMutation extends ResourceMutationName
    ? (typeof RESOURCE_MUTATION_CONTRACTS)[TMutation] extends {
        changedEntity: infer TName extends string;
      }
      ? TName
      : never
    : never;

type OrganizationResourceMutationName = {
  [TMutation in PrimaryResourceMutationName]: [
    ChangedEntityVariable<TMutation>,
  ] extends [never]
    ? TMutation
    : never;
}[PrimaryResourceMutationName];

type ResourceMutationOptions<
  TMutation extends ResourceMutationName,
  TVariables,
  TData,
  TRest extends unknown[] = [],
> = {
  mutation: TMutation;
  queryClient: QueryClient;
  /** The write. Arguments after the variables (an idempotent submission's
   *  replay request) reach it unchanged. */
  mutationFn: (variables: TVariables, ...rest: TRest) => Promise<TData>;
};

type OrganizationProjectionMutationScope = {
  type: "organization-projection";
  organizationId: string | null;
  userId: string | null;
};

type PublicTokenMutationScope = { type: "public-token" };

type ResourceMutationScope =
  | { type: "organization" }
  | { type: "workspace"; workspaceId: string; changedEntityId?: string };

const invalidateAfterResourceMutation = async ({
  mutation,
  queryClient,
  scope,
  owner,
}: {
  mutation: ResourceMutationName;
  queryClient: QueryClient;
  scope: ResourceMutationScope;
  owner: ResourceQueryOwner;
}) => {
  const resources = RESOURCE_MUTATION_CONTRACTS[mutation].resources;
  const invalidations: ResourceQueryInvalidation[] =
    registeredResourceQueryActions({
      queryClient,
      resources,
      scope,
      mutation,
      owner,
    })
      .filter(
        ({ queryKey }) =>
          scope.type !== "workspace" ||
          scope.changedEntityId === undefined ||
          !isOtherEntityQueryKey(
            queryKey,
            scope.workspaceId,
            scope.changedEntityId,
          ),
      )
      .map(({ queryKey, ...context }): ResourceQueryInvalidation => ({
        queryKey,
        ...context,
        match: context.match ?? "prefix",
      }));
  if (scope.type === "workspace") {
    for (const resource of resources) {
      for (const policyScope of RESOURCE_REALTIME_QUERY_POLICY[resource]) {
        invalidations.push(
          ...(policyScope === RESOURCE_QUERY_SCOPE.ENTITIES &&
          scope.changedEntityId !== undefined
            ? getChangedEntityInvalidations(
                scope.workspaceId,
                scope.changedEntityId,
              )
            : getResourceQueryScopeKeys(policyScope, scope.workspaceId).map(
                (queryKey): ResourceQueryInvalidation => ({
                  queryKey,
                  match: "prefix",
                }),
              )),
        );
      }
    }
  }
  await invalidateResourceQueries(
    queryClient,
    deduplicateInvalidations(invalidations),
  );
};

const stringVariable = (variables: unknown, name: string): string => {
  const value: unknown =
    typeof variables === "object" && variables !== null
      ? Reflect.get(variables, name)
      : undefined;
  return typeof value === "string"
    ? value
    : panic(`A workspace-scoped resource mutation needs a ${name}`);
};

const workspaceMutationScope = (
  mutation: ResourceMutationName,
  variables: unknown,
): ResourceMutationScope => {
  const contract = RESOURCE_MUTATION_CONTRACTS[mutation];
  const workspaceId = stringVariable(variables, "workspaceId");
  return "changedEntity" in contract
    ? {
        type: "workspace",
        workspaceId,
        changedEntityId: stringVariable(variables, contract.changedEntity),
      }
    : { type: "workspace", workspaceId };
};

/**
 * A committed write marks every registered reader stale before it settles.
 * Workspace writes carry their workspace in the variables; organization
 * writes declare `scope: { type: "organization" }` and need none. A contract
 * naming a `changedEntity` variable refreshes only that entity's queries and
 * the entity collections, never every cached entity detail.
 */
type AnyResourceMutationScope =
  | { type: "workspace" }
  | { type: "organization" }
  | OrganizationProjectionMutationScope
  | PublicTokenMutationScope;

const wrapResourceMutation =
  <TVariables, TData, TRest extends unknown[]>({
    mutation,
    queryClient,
    mutationFn,
    scope,
  }: ResourceMutationOptions<ResourceMutationName, TVariables, TData, TRest> & {
    scope?: AnyResourceMutationScope | undefined;
  }): ((variables: TVariables, ...rest: TRest) => Promise<TData>) =>
  async (variables: TVariables, ...rest: TRest) => {
    if (scope?.type === "public-token") {
      return await mutationFn(variables, ...rest);
    }
    const owner = captureSessionQueryOwner(queryClient);
    const data = await mutationFn(variables, ...rest);
    if (scope?.type === "organization-projection") {
      if (
        scope.organizationId !== null &&
        owner?.userId === scope.userId &&
        owner.organizationId === scope.organizationId &&
        isObservedSessionQueryOwner(queryClient, owner)
      ) {
        await invalidateResourceQueries(
          queryClient,
          organizationResourceQueryActions({
            queryClient,
            organizationId: scope.organizationId,
            resources: RESOURCE_MUTATION_CONTRACTS[mutation].resources,
            owner,
          }),
        );
      }
      return data;
    }
    await invalidateAfterResourceMutation({
      mutation,
      queryClient,
      scope:
        scope?.type === "organization"
          ? scope
          : workspaceMutationScope(mutation, variables),
      owner,
    });
    return data;
  };

export function resourceMutation<
  TMutation extends PrimaryResourceMutationName,
  TVariables extends { workspaceId: string } & Record<
    ChangedEntityVariable<TMutation>,
    string
  >,
  TData,
  TRest extends unknown[] = [],
>(
  options: ResourceMutationOptions<TMutation, TVariables, TData, TRest> & {
    scope?: { type: "workspace" };
  },
): (variables: TVariables, ...rest: TRest) => Promise<TData>;
export function resourceMutation<
  TMutation extends OrganizationResourceMutationName,
  TData,
  // A write that takes no variables is invoked with none.
  TVariables = void,
  TRest extends unknown[] = [],
>(
  options: ResourceMutationOptions<TMutation, TVariables, TData, TRest> & {
    scope: { type: "organization" };
  },
): (variables: TVariables, ...rest: TRest) => Promise<TData>;
export function resourceMutation<TData, TVariables>(
  options: ResourceMutationOptions<"updateUser", TVariables, TData> & {
    scope: OrganizationProjectionMutationScope;
  },
): (variables: TVariables) => Promise<TData>;
/**
 * A write a public page makes with a link token. No member session owns the
 * page's cache, so nothing a session reads is invalidated; the page's own
 * token read stays as it was, since reading it again is itself an access.
 */
export function resourceMutation<
  TMutation extends PublicTokenResourceMutationName,
  TVariables,
  TData,
>(
  options: ResourceMutationOptions<TMutation, TVariables, TData> & {
    scope: PublicTokenMutationScope;
  },
): (variables: TVariables) => Promise<TData>;
export function resourceMutation<TVariables, TData, TRest extends unknown[]>({
  mutation,
  queryClient,
  mutationFn,
  scope,
}: ResourceMutationOptions<ResourceMutationName, TVariables, TData, TRest> & {
  scope?: AnyResourceMutationScope;
}): (variables: TVariables, ...rest: TRest) => Promise<TData> {
  return wrapResourceMutation({ mutation, queryClient, mutationFn, scope });
}

type ResourceMutationNoCacheOptOut = {
  type: "none";
  reason: string;
};

type UseResourceMutationBaseOptions<TData, TError, TVariables, TContext> = Omit<
  UseMutationOptions<TData, TError, TVariables, TContext>,
  "mutationFn"
> & {
  mutationFn: (variables: TVariables) => Promise<TData>;
};

/**
 * A TanStack Query mutation hook that requires a compile-time resource
 * declaration. Resource writes wrap `mutationFn` in `resourceMutation(...)`
 * with the ambient `QueryClient`; non-cached or client-only mutations opt out
 * explicitly via `{ type: "none", reason }`.
 */
export function useResourceMutation<
  TMutation extends PrimaryResourceMutationName,
  TData = unknown,
  TError = DefaultError,
  TVariables extends { workspaceId: string } & Record<
    ChangedEntityVariable<TMutation>,
    string
  > = { workspaceId: string } & Record<
    ChangedEntityVariable<TMutation>,
    string
  >,
  TContext = unknown,
>(
  options: UseResourceMutationBaseOptions<
    TData,
    TError,
    TVariables,
    TContext
  > & {
    resource: {
      mutation: TMutation;
      scope?: { type: "workspace" };
    };
  },
): UseMutationResult<TData, TError, TVariables, TContext>;
export function useResourceMutation<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TContext = unknown,
>(
  options: UseResourceMutationBaseOptions<
    TData,
    TError,
    TVariables,
    TContext
  > & {
    resource:
      | {
          mutation: OrganizationResourceMutationName;
          scope: { type: "organization" };
        }
      | {
          mutation: "updateUser";
          scope: OrganizationProjectionMutationScope;
        }
      | {
          mutation: PublicTokenResourceMutationName;
          scope: PublicTokenMutationScope;
        }
      | ResourceMutationNoCacheOptOut;
  },
): UseMutationResult<TData, TError, TVariables, TContext>;
export function useResourceMutation<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TContext = unknown,
>({
  resource,
  mutationFn,
  ...options
}: UseResourceMutationBaseOptions<TData, TError, TVariables, TContext> & {
  resource:
    | {
        mutation: ResourceMutationName;
        scope?: AnyResourceMutationScope;
      }
    | ResourceMutationNoCacheOptOut;
}): UseMutationResult<TData, TError, TVariables, TContext> {
  const queryClient = useQueryClient();
  const wrappedMutationFn =
    "mutation" in resource
      ? wrapResourceMutation({
          mutation: resource.mutation,
          queryClient,
          mutationFn,
          scope: resource.scope,
        })
      : mutationFn;

  return useMutation({
    ...options,
    mutationFn: wrappedMutationFn,
  });
}

export const parseWorkspaceRealtimeMessage = (
  data: string,
): WorkspaceRealtimeEvent | null => {
  try {
    return parseWorkspaceRealtimeEvent(JSON.parse(data));
  } catch {
    return null;
  }
};

const keyPartMentions = (part: unknown, workspaceId: string): boolean => {
  if (part === workspaceId) {
    return true;
  }
  if (Array.isArray(part)) {
    return part.some((item) => keyPartMentions(item, workspaceId));
  }
  if (typeof part === "object" && part !== null) {
    return Object.values(part).some((value) =>
      keyPartMentions(value, workspaceId),
    );
  }
  return false;
};

/**
 * Whether a cached query holds data from one matter. Query key factories
 * place the matter id at different depths (a path segment, a field of a key
 * object), and matter ids are UUIDs, so any key naming the id anywhere is
 * that matter's data.
 */
export const isWorkspaceQueryKey = (
  queryKey: QueryKey,
  workspaceId: string,
): boolean => keyPartMentions(queryKey, workspaceId);

export const WORKSPACE_REALTIME_QUERY_ACTION = {
  INVALIDATE: "invalidate",
  REMOVE_PREFIX: "remove_prefix",
} as const;

export type WorkspaceRealtimeQueryAction =
  | ({
      type: typeof WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE;
      queryKey: QueryKey;
    } & ResourceRefreshContext)
  | {
      type: typeof WORKSPACE_REALTIME_QUERY_ACTION.REMOVE_PREFIX;
      queryKey: QueryKey;
    };

const RESOURCE_QUERY_SCOPE = {
  ANONYMIZATION: "anonymization",
  BILLING_CODES: "billing_codes",
  CATALOGUE: "catalogue",
  CONTACTS: "contacts",
  ENTITIES: "entities",
  EXPENSES: "expenses",
  FILES: "files",
  FLOW_RUNS: "flow_runs",
  FLOW_STATE: "flow_state",
  INVOICES: "invoices",
  JUSTIFICATIONS: "justifications",
  LEGAL_LISTS: "legal_lists",
  MCP: "mcp",
  MY_WORK: "my_work",
  ORGANIZATION: "organization",
  PROPERTIES: "properties",
  RATES: "rates",
  SKILLS: "skills",
  TASKS: "tasks",
  TIME_ENTRIES: "time_entries",
  VIEWS: "views",
  WORKSPACE_CONTACTS: "workspace_contacts",
  WORKSPACE_MEMBERS: "workspace_members",
  WORKSPACE_OVERVIEW: "workspace_overview",
  WORKSPACES: "workspaces",
} as const;

type ResourceQueryScope =
  (typeof RESOURCE_QUERY_SCOPE)[keyof typeof RESOURCE_QUERY_SCOPE];

/** Every resource type must explicitly choose its web-cache behavior. */
const RESOURCE_REALTIME_QUERY_POLICY = {
  [RESOURCE_TYPE.AGENT_SKILL]: [
    RESOURCE_QUERY_SCOPE.CATALOGUE,
    RESOURCE_QUERY_SCOPE.SKILLS,
  ],
  [RESOURCE_TYPE.AGENT_SKILL_COMMENT]: [RESOURCE_QUERY_SCOPE.SKILLS],
  [RESOURCE_TYPE.AGENT_SKILL_PROPOSAL]: [RESOURCE_QUERY_SCOPE.SKILLS],
  [RESOURCE_TYPE.AGENT_SKILL_RESOURCE]: [RESOURCE_QUERY_SCOPE.SKILLS],
  [RESOURCE_TYPE.AGENT_SKILL_REVISION]: [RESOURCE_QUERY_SCOPE.SKILLS],
  [RESOURCE_TYPE.AI_MEMORY]: [],
  [RESOURCE_TYPE.BILLING_CODE]: [RESOURCE_QUERY_SCOPE.BILLING_CODES],
  [RESOURCE_TYPE.CASE_LAW_DECISION]: [],
  [RESOURCE_TYPE.CASE_LAW_SOURCE]: [],
  [RESOURCE_TYPE.CHAT_MESSAGE]: [],
  [RESOURCE_TYPE.CHAT_THREAD]: [],
  [RESOURCE_TYPE.CLAUSE]: [],
  [RESOURCE_TYPE.CLAUSE_CATEGORY]: [],
  [RESOURCE_TYPE.CLAUSE_VARIANT]: [],
  [RESOURCE_TYPE.CLAUSE_VERSION]: [],
  [RESOURCE_TYPE.CONTACT]: [RESOURCE_QUERY_SCOPE.CONTACTS],
  [RESOURCE_TYPE.DOCUMENT_TYPE]: [],
  [RESOURCE_TYPE.ENTITY]: [
    RESOURCE_QUERY_SCOPE.ENTITIES,
    RESOURCE_QUERY_SCOPE.MY_WORK,
    RESOURCE_QUERY_SCOPE.TASKS,
    RESOURCE_QUERY_SCOPE.WORKSPACE_OVERVIEW,
  ],
  [RESOURCE_TYPE.ENTITY_VERSION]: [RESOURCE_QUERY_SCOPE.ENTITIES],
  [RESOURCE_TYPE.EXPENSE]: [RESOURCE_QUERY_SCOPE.EXPENSES],
  [RESOURCE_TYPE.FIELD]: [RESOURCE_QUERY_SCOPE.ENTITIES],
  [RESOURCE_TYPE.FLOW_DEFINITION]: [],
  [RESOURCE_TYPE.FLOW_RUN]: [
    RESOURCE_QUERY_SCOPE.FLOW_RUNS,
    RESOURCE_QUERY_SCOPE.FLOW_STATE,
    RESOURCE_QUERY_SCOPE.ENTITIES,
  ],
  [RESOURCE_TYPE.INVOICE]: [
    RESOURCE_QUERY_SCOPE.INVOICES,
    RESOURCE_QUERY_SCOPE.TIME_ENTRIES,
    RESOURCE_QUERY_SCOPE.EXPENSES,
  ],
  [RESOURCE_TYPE.LEGAL_LIST]: [RESOURCE_QUERY_SCOPE.LEGAL_LISTS],
  // Only registered readers (the run, its review history, the graph) hold a
  // verification as reviewers see it; nothing else is refreshed.
  [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION]: [],
  [RESOURCE_TYPE.LEGISLATION_DOCUMENT]: [],
  [RESOURCE_TYPE.LEGISLATION_SOURCE]: [],
  [RESOURCE_TYPE.MCP_CONNECTOR]: [
    RESOURCE_QUERY_SCOPE.CATALOGUE,
    RESOURCE_QUERY_SCOPE.MCP,
  ],
  [RESOURCE_TYPE.NUMBER_SERIES]: [RESOURCE_QUERY_SCOPE.ORGANIZATION],
  [RESOURCE_TYPE.VAT_RATE]: [RESOURCE_QUERY_SCOPE.ORGANIZATION],
  [RESOURCE_TYPE.ORGANIZATION]: [RESOURCE_QUERY_SCOPE.ORGANIZATION],
  [RESOURCE_TYPE.PLAYBOOK]: [],
  [RESOURCE_TYPE.PLAYBOOK_VERSION]: [],
  [RESOURCE_TYPE.PROPERTY]: [RESOURCE_QUERY_SCOPE.PROPERTIES],
  [RESOURCE_TYPE.RATE_ENTRY]: [RESOURCE_QUERY_SCOPE.RATES],
  [RESOURCE_TYPE.RATE_TABLE]: [RESOURCE_QUERY_SCOPE.RATES],
  [RESOURCE_TYPE.REPORT_EXPORT]: [],
  [RESOURCE_TYPE.SAVED_SEARCH]: [],
  [RESOURCE_TYPE.SELLER_PROFILE]: [],
  // Personal organization-level lists invalidate through their own mutations.
  [RESOURCE_TYPE.SAVED_TIME_NARRATIVE]: [],
  [RESOURCE_TYPE.STYLE_SET]: [],
  [RESOURCE_TYPE.TEMPLATE]: [],
  [RESOURCE_TYPE.TEMPLATE_CATEGORY]: [],
  [RESOURCE_TYPE.TEMPLATE_VERSION]: [],
  [RESOURCE_TYPE.TIME_ENTRY]: [RESOURCE_QUERY_SCOPE.TIME_ENTRIES],
  [RESOURCE_TYPE.USER]: [],
  [RESOURCE_TYPE.USER_FILE]: [RESOURCE_QUERY_SCOPE.FILES],
  [RESOURCE_TYPE.WORKSPACE]: [
    RESOURCE_QUERY_SCOPE.WORKSPACES,
    RESOURCE_QUERY_SCOPE.WORKSPACE_MEMBERS,
    RESOURCE_QUERY_SCOPE.WORKSPACE_CONTACTS,
    RESOURCE_QUERY_SCOPE.ANONYMIZATION,
    RESOURCE_QUERY_SCOPE.JUSTIFICATIONS,
  ],
  [RESOURCE_TYPE.WORKSPACE_VIEW]: [RESOURCE_QUERY_SCOPE.VIEWS],
  [RESOURCE_TYPE.WORKSPACE_VIEW_TEMPLATE]: [],
} as const satisfies Record<ResourceType, readonly ResourceQueryScope[]>;

const getResourceQueryScopeKeys = (
  scope: ResourceQueryScope,
  workspaceId: string,
): QueryKey[] => {
  switch (scope) {
    case RESOURCE_QUERY_SCOPE.ANONYMIZATION:
      return [
        workspaceAnonymizationTermsQueryRoot(workspaceId),
        workspaceAnonymizationAllowlistQueryRoot(workspaceId),
      ];
    case RESOURCE_QUERY_SCOPE.BILLING_CODES:
      return [billingCodesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.CATALOGUE:
      return [catalogueQueryRoot()];
    case RESOURCE_QUERY_SCOPE.CONTACTS:
      return [contactsQueryRoot(), workspaceContactsQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.ENTITIES:
      return [entitiesKeys.all(workspaceId)];
    case RESOURCE_QUERY_SCOPE.EXPENSES:
      return [expensesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.FILES:
      return [filesQueryRoot()];
    case RESOURCE_QUERY_SCOPE.FLOW_RUNS:
      return [flowRunsQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.FLOW_STATE:
      return [
        workspaceWorkflowQueryRoot(workspaceId),
        workspaceJustificationsQueryRoot(workspaceId),
      ];
    case RESOURCE_QUERY_SCOPE.INVOICES:
      return [invoicesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.JUSTIFICATIONS:
      return [workspaceJustificationsQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.LEGAL_LISTS:
      return [legalListsQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.MCP:
      return [mcpQueryRoot(), catalogueQueryRoot()];
    case RESOURCE_QUERY_SCOPE.MY_WORK:
      return [myWorkKeys.all];
    case RESOURCE_QUERY_SCOPE.ORGANIZATION:
      return [
        organizationQueryRoot(),
        organizationSettingsQueryRoot(),
        allCorrespondenceQueryRoot(),
      ];
    case RESOURCE_QUERY_SCOPE.PROPERTIES:
      return [propertiesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.RATES:
      return [ratesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.SKILLS:
      return [agentSkillsQueryRoot(), catalogueQueryRoot()];
    case RESOURCE_QUERY_SCOPE.TASKS:
      return [tasksQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.TIME_ENTRIES:
      return [timeEntriesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.VIEWS:
      return [viewsRootKey(workspaceId)];
    case RESOURCE_QUERY_SCOPE.WORKSPACE_CONTACTS:
      return [workspaceContactsQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.WORKSPACE_MEMBERS:
      return [workspaceMembersQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.WORKSPACE_OVERVIEW:
      return [workspacesKeys.overview(workspaceId)];
    case RESOURCE_QUERY_SCOPE.WORKSPACES:
      return [workspacesKeys.all];
    default:
      scope satisfies never;
      return panic(`Unhandled scope: ${String(scope)}`);
  }
};

/**
 * A local write's cache invalidation. `prefix` marks every query under the
 * key; `entity-collections` marks only the queries under the entity root that
 * span many entities, never one entity's own queries.
 */
type ResourceQueryInvalidation = {
  queryKey: QueryKey;
  match: "prefix" | "exact" | "entity-collections";
} & Omit<ResourceRefreshContext, "match">;

/**
 * One known entity changed: its own queries and every entity collection
 * refresh, never the other entities' details under the shared entity root.
 */
const getChangedEntityInvalidations = (
  workspaceId: string,
  entityId: string,
): ResourceQueryInvalidation[] => [
  { queryKey: entitiesKeys.all(workspaceId), match: "entity-collections" },
  { queryKey: entitiesKeys.detail(workspaceId, entityId), match: "prefix" },
];

/** Whether a key reads one entity of the matter other than the changed one:
 *  a registered reader there stays fresh, as the changed-entity
 *  invalidations above leave it. */
const isOtherEntityQueryKey = (
  queryKey: QueryKey,
  workspaceId: string,
  changedEntityId: string,
): boolean =>
  partialMatchKey(queryKey, entitiesKeys.all(workspaceId)) &&
  !isEntityCollectionQueryKey(queryKey) &&
  !partialMatchKey(queryKey, entitiesKeys.detail(workspaceId, changedEntityId));

const getResourceTypeInvalidationActions = (
  resourceType: ResourceType,
  workspaceId: string,
): WorkspaceRealtimeQueryAction[] => {
  const actions: WorkspaceRealtimeQueryAction[] = [];
  for (const scope of RESOURCE_REALTIME_QUERY_POLICY[resourceType]) {
    for (const queryKey of getResourceQueryScopeKeys(scope, workspaceId)) {
      actions.push({
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey,
      });
    }
  }
  const activity = workspacesKeys.overviewActivityAll(workspaceId);
  if (
    !actions.some((action) =>
      action.queryKey.every((part, index) => part === activity[index]),
    )
  ) {
    actions.push({
      type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
      queryKey: activity,
    });
  }
  return actions;
};

const getResourceChangeQueryActions = (
  change: ResourceChange,
  workspaceId: string,
): WorkspaceRealtimeQueryAction[] => {
  const actions = getResourceTypeInvalidationActions(
    change.resource.type,
    workspaceId,
  );
  if (
    change.resource.type === RESOURCE_TYPE.ENTITY &&
    change.change === RESOURCE_CHANGE_TYPE.DELETED
  ) {
    actions.unshift({
      type: WORKSPACE_REALTIME_QUERY_ACTION.REMOVE_PREFIX,
      queryKey: entitiesKeys.detail(workspaceId, change.resource.id),
    });
  }

  if (change.resource.type !== RESOURCE_TYPE.FIELD) {
    return actions;
  }

  const fileActionType =
    change.change === RESOURCE_CHANGE_TYPE.DELETED
      ? WORKSPACE_REALTIME_QUERY_ACTION.REMOVE_PREFIX
      : WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE;
  const fieldKey = { workspaceId, fieldId: change.resource.id };
  actions.push(
    {
      type: fileActionType,
      queryKey: fileContentByFieldQueryRoot(fieldKey),
    },
    {
      type: fileActionType,
      queryKey: fileMetadataByFieldQueryRoot(fieldKey),
    },
  );
  return actions;
};

const getResourceSetUpdatedQueryActions = (
  resourceType: ResourceType,
  workspaceId: string,
): WorkspaceRealtimeQueryAction[] => {
  const actions = getResourceTypeInvalidationActions(resourceType, workspaceId);
  if (resourceType === RESOURCE_TYPE.FIELD) {
    actions.push({
      type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
      queryKey: filesQueryRoot(),
    });
  }
  return actions;
};

export const coalesceWorkspaceQueryActions = (
  actions: WorkspaceRealtimeQueryAction[],
): WorkspaceRealtimeQueryAction[] => {
  const seen = new Map<object, Set<string>>();
  const unique: WorkspaceRealtimeQueryAction[] = [];
  for (const action of actions) {
    const identity = resourceRefreshIdentity(
      action.type === "invalidate" ? action : {},
    );
    const keys = seen.get(identity) ?? new Set<string>();
    const key = `${action.type}:${hashKey(action.queryKey)}`;
    if (keys.has(key)) {
      continue;
    }
    keys.add(key);
    seen.set(identity, keys);
    unique.push(action);
  }
  return unique.filter(
    (action) =>
      action.type !== WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE ||
      action.match === "exact" ||
      !unique.some(
        (other) =>
          other !== action &&
          other.type === WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE &&
          other.match !== "exact" &&
          resourceRefreshIdentity(action) === resourceRefreshIdentity(other) &&
          partialMatchKey(action.queryKey, other.queryKey),
      ),
  );
};

type RegisteredResourceQueryActionsOptions = {
  queryClient: QueryClient;
  resources: readonly ResourceType[];
  scope: ResourceChangeScopeIdentity;
  /** This client's committed write, when the change is one; a realtime
   *  event names none. */
  mutation?: ResourceMutationName;
  owner?: ResourceQueryOwner;
};

const registeredResourceQueryActions = ({
  queryClient,
  resources,
  scope,
  mutation,
  owner,
}: RegisteredResourceQueryActionsOptions): Extract<
  WorkspaceRealtimeQueryAction,
  { type: "invalidate" }
>[] =>
  queryClient
    .getQueryCache()
    .findAll({
      predicate: (query) => {
        const { meta } = query;
        const reads = meta?.resourceReads;
        if (
          !reads ||
          "type" in reads ||
          !reads.resources.some((resource) => resources.includes(resource)) ||
          (mutation !== undefined &&
            reads.keptCurrentBy?.includes(mutation) === true)
        ) {
          return false;
        }
        return (
          (isObservedSessionQueryOwner(queryClient, owner) &&
            ((reads.scope.type === "organization" &&
              reads.scope.organizationId === owner.organizationId) ||
              (reads.scope.type === "user" &&
                reads.scope.userId === owner.userId) ||
              (reads.scope.type === "current-session" &&
                hasCurrentAuthQueryOwner(queryClient, query)))) ||
          (scope.type === "workspace" &&
            (reads.scope.type === "workspace"
              ? scope.workspaceId === reads.scope.workspaceId
              : reads.scope.type === "workspace-set" &&
                reads.scope.workspaceIds.includes(scope.workspaceId)))
        );
      },
    })
    .map((query) =>
      isIdentityOwnedResourceQuery(query)
        ? {
            type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
            queryKey: query.queryKey,
            match: "exact",
            query,
            owner,
          }
        : {
            type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
            queryKey: query.queryKey,
          },
    );

/** Secondary dependencies name their owning organization independently of a
 * query's workspace. They never inherit the legacy organization-wide match. */
export const organizationResourceQueryActions = ({
  queryClient,
  organizationId,
  resources,
  owner,
}: {
  queryClient: QueryClient;
  organizationId: string;
  resources: readonly ResourceType[];
  owner?: ResourceQueryOwner;
}): ({ queryKey: QueryKey; match: "exact" } & ResourceRefreshContext)[] =>
  queryClient
    .getQueryCache()
    .findAll({
      predicate: (query) => {
        const { meta } = query;
        const reads = meta?.resourceReads;
        if (!reads || "type" in reads) {
          return false;
        }
        const organization = reads.organizationReads;
        return (
          isObservedSessionQueryOwner(queryClient, owner) &&
          owner.organizationId === organizationId &&
          ((organization?.organizationId === organizationId &&
            organization.resources.some((resource) =>
              resources.includes(resource),
            )) ||
            (((reads.scope.type === "organization" &&
              reads.scope.organizationId === organizationId) ||
              (reads.scope.type === "user" &&
                reads.scope.userId === owner.userId) ||
              (reads.scope.type === "current-session" &&
                hasCurrentAuthQueryOwner(queryClient, query))) &&
              reads.resources.some((resource) => resources.includes(resource))))
        );
      },
    })
    .map((query) => ({
      queryKey: query.queryKey,
      match: "exact",
      query,
      owner,
    }));

const deduplicateInvalidations = (
  invalidations: readonly ResourceQueryInvalidation[],
): ResourceQueryInvalidation[] => {
  const seen = new Map<object, Set<string>>();
  const unique: ResourceQueryInvalidation[] = [];
  for (const invalidation of invalidations) {
    const identity = resourceRefreshIdentity({
      ...invalidation,
      match: invalidation.match === "exact" ? "exact" : undefined,
    });
    const keys = seen.get(identity) ?? new Set<string>();
    const key = `${invalidation.match}:${hashKey(invalidation.queryKey)}`;
    if (keys.has(key)) {
      continue;
    }
    keys.add(key);
    seen.set(identity, keys);
    unique.push(invalidation);
  }
  return unique;
};

/** Whether a query under an invalidation's key is one it marks stale. */
const invalidationReaches = (
  match: ResourceQueryInvalidation["match"],
  queryKey: QueryKey,
): boolean => {
  switch (match) {
    case "prefix":
    case "exact":
      return true;
    case "entity-collections":
      return isEntityCollectionQueryKey(queryKey);
    default:
      match satisfies never;
      return panic(`Unhandled invalidation match: ${String(match)}`);
  }
};

/**
 * Marks a committed local write's readers stale, then refreshes the active
 * ones without making the write wait on, or fail with, the refetch.
 */
const invalidateResourceQueries = async (
  queryClient: QueryClient,
  invalidations: readonly ResourceQueryInvalidation[],
) => {
  const invalidated = await Result.tryPromise(
    async () =>
      await Promise.all(
        invalidations.map(async ({ queryKey, match, ...context }) => {
          await queryClient.invalidateQueries({
            queryKey,
            exact: match === "exact",
            predicate: (query) =>
              invalidationReaches(match, query.queryKey) &&
              canInvalidateResourceQuery(queryClient, query, {
                ...context,
                match: match === "exact" ? "exact" : undefined,
              }),
            refetchType: "none",
          });
        }),
      ),
  );
  if (Result.isError(invalidated)) {
    getAnalytics().captureError(invalidated.error, {
      fingerprintKey: "detached:resource-query.invalidate",
      scope: {
        type: "handler",
        handlerId: "detached:resource-query.invalidate",
      },
      context: { type: "detached", operation: "resource-query.invalidate" },
    });
  }
  // Exact identified readers have one final authority/Query gate, including
  // healthy cancel-and-refetch and deferred recovery. Legacy bulk is unchanged.
  const identified = invalidations.filter(
    (action) =>
      action.match === "exact" &&
      action.query !== undefined &&
      isIdentityOwnedResourceQuery(action.query),
  );
  const legacy = invalidations.filter((action) => !identified.includes(action));
  const scheduler = getRealtimeRefreshScheduler(queryClient);
  detached(
    Promise.all(
      identified.map(
        async ({ queryKey, ...context }) =>
          await scheduler.invalidateImmediately(queryKey, {
            ...context,
            match: "exact",
          }),
      ),
    ),
    "resource-query.identified-refresh",
  );
  // Refetch failure must not turn a committed write into a rejected mutation.
  detached(
    queryClient.refetchQueries({
      type: "active",
      predicate: (query) =>
        legacy.some(
          ({ queryKey, match, ...context }) =>
            matchQuery({ queryKey, exact: match === "exact" }, query) &&
            invalidationReaches(match, query.queryKey) &&
            canRefreshResourceQuery(queryClient, query, {
              ...context,
              match: match === "exact" ? "exact" : undefined,
            }),
        ),
    }),
    "resource-query.refresh",
  );
};

/**
 * What to refresh after the workspace stream reconnects: every scope any
 * event could invalidate, since the events missed while disconnected are not
 * replayed. Derived from the scope list itself, so a scope added for a new
 * event is refreshed on reconnect without a second list to update.
 */
type WorkspaceQueryActionsScope = {
  workspaceId: string;
  queryClient: QueryClient;
  owner?: ResourceQueryOwner;
};

export const getWorkspaceReconnectQueryActions = ({
  workspaceId,
  queryClient,
  owner,
}: WorkspaceQueryActionsScope): WorkspaceRealtimeQueryAction[] => {
  const actions: WorkspaceRealtimeQueryAction[] = [];
  for (const scope of Object.values(RESOURCE_QUERY_SCOPE)) {
    for (const queryKey of getResourceQueryScopeKeys(scope, workspaceId)) {
      actions.push({
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey,
      });
    }
  }
  actions.push(
    ...registeredResourceQueryActions({
      queryClient,
      resources: Object.values(RESOURCE_TYPE),
      scope: { type: "workspace", workspaceId },
      owner,
    }),
  );
  return coalesceWorkspaceQueryActions(
    actions.map((action) =>
      action.type === "invalidate" ? { ...action, owner } : action,
    ),
  );
};

/**
 * Total cache policy for every workspace realtime event kind. Producers emit
 * domain facts; this web-only adapter owns their React Query consequences.
 */
const getResourceEventQueryActions = (
  event: WorkspaceRealtimeEvent,
  workspaceId: string,
): WorkspaceRealtimeQueryAction[] => {
  switch (event.type) {
    case REALTIME_EVENT_TYPE.RESOURCE_UPDATED:
      return getResourceChangeQueryActions(
        {
          change: RESOURCE_CHANGE_TYPE.UPDATED,
          resource: event.resource,
        },
        workspaceId,
      );
    case REALTIME_EVENT_TYPE.RESOURCE_DELETED:
      return getResourceChangeQueryActions(
        {
          change: RESOURCE_CHANGE_TYPE.DELETED,
          resource: event.resource,
        },
        workspaceId,
      );
    case REALTIME_EVENT_TYPE.RESOURCES_CHANGED: {
      const actions: WorkspaceRealtimeQueryAction[] = [];
      for (const change of event.changes) {
        for (const action of getResourceChangeQueryActions(
          change,
          workspaceId,
        )) {
          actions.push(action);
        }
      }
      return coalesceWorkspaceQueryActions(actions);
    }
    case REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED:
      return getResourceSetUpdatedQueryActions(event.resourceType, workspaceId);
    case REALTIME_EVENT_TYPE.WORKFLOW_EXTRACTION_PREVIEW:
    case REALTIME_EVENT_TYPE.FLOW_RUN_UPDATE:
      return [];
    default:
      event satisfies never;
      return panic(`Unhandled event: ${String(event)}`);
  }
};

export const getWorkspaceRealtimeQueryActions = (
  event: WorkspaceRealtimeEvent,
  { workspaceId, queryClient, owner }: WorkspaceQueryActionsScope,
): WorkspaceRealtimeQueryAction[] => {
  const actions = getResourceEventQueryActions(event, workspaceId);
  const resources: ResourceType[] = [];
  switch (event.type) {
    case REALTIME_EVENT_TYPE.RESOURCE_UPDATED:
    case REALTIME_EVENT_TYPE.RESOURCE_DELETED:
      resources.push(event.resource.type);
      break;
    case REALTIME_EVENT_TYPE.RESOURCES_CHANGED:
      resources.push(...event.changes.map(({ resource }) => resource.type));
      break;
    case REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED:
      resources.push(event.resourceType);
      break;
    case REALTIME_EVENT_TYPE.WORKFLOW_EXTRACTION_PREVIEW:
    case REALTIME_EVENT_TYPE.FLOW_RUN_UPDATE:
      break;
    default:
      event satisfies never;
      return panic(`Unhandled event: ${String(event)}`);
  }
  return coalesceWorkspaceQueryActions(
    [
      ...actions,
      ...registeredResourceQueryActions({
        queryClient,
        resources,
        scope: { type: "workspace", workspaceId },
        owner,
      }),
    ].map((action) =>
      action.type === "invalidate" ? { ...action, owner } : action,
    ),
  );
};
