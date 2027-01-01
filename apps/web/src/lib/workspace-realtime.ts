import {
  type DefaultError,
  type DefinedInitialDataOptions,
  type DefinedUseQueryResult,
  hashKey,
  matchQuery,
  partialMatchKey,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
  useMutation,
  type UseMutationOptions,
  type UseMutationResult,
  useQuery,
  useQueryClient,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";

import {
  parseWorkspaceRealtimeEvent,
  REALTIME_EVENT_TYPE,
  RESOURCE_CHANGE_TYPE,
  RESOURCE_TYPE,
  type ResourceChange,
  type ResourceType,
  type SKILL_ACCESS_RESOURCE_TYPES,
  type WorkspaceRealtimeEvent,
} from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import {
  captureSessionQueryOwner,
  hasCurrentAuthQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError } from "@/lib/errors/api";
import {
  isNativeFetchFailure,
  isNativeFetchTimeout,
} from "@/lib/errors/native-fetch-failure";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";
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
  correspondenceQueryRoot,
  expensesQueryRoot,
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
import type { RESOURCE_MUTATION_WRITES } from "@/lib/workspaces/realtime-mutation-writes";
import { getRealtimeRefreshScheduler } from "@/lib/workspaces/realtime-refresh";
import {
  canInvalidateResourceQuery,
  canRefreshResourceQuery,
  isIdentityOwnedResourceQuery,
  resourceRefreshIdentity,
} from "@/lib/workspaces/resource-query-identity";
import type {
  ResourceQueryOwner,
  ResourceRefreshContext,
} from "@/lib/workspaces/resource-query-identity";
import {
  type ResourceQueryMeta,
  resourceQueryOptions,
  type ResourceReads,
} from "@/lib/workspaces/resource-query-options";

type ResourceChangeScopeIdentity =
  { type: "workspace"; workspaceId: string } | { type: "organization" };

type SaveMeta = {
  /**
   * The queries this save writes its outcome into before the server answers.
   * A live event leaves them alone until then. Every save with an `onMutate`
   * says so, with an empty list when that step writes nothing to the cache.
   */
  showsAhead?: readonly QueryFilters[];
  /** Set by `REPORTS_OWN_FAILURE`. */
  failureReport?: string;
  /** Set by `INLINE_FIELD_SAVE`. */
  draft?: string;
  /** Revision a restored field can retry without another choice. */
  draftRevision?: string | undefined;
};

declare module "@tanstack/react-query" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- module augmentation requires an interface for declaration merging
  interface Register {
    queryMeta: ResourceQueryMeta;
    mutationMeta: SaveMeta;
  }
}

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

/** The guard reads each list below as written, so the shared one is its type. */
type SkillAccessResources = typeof SKILL_ACCESS_RESOURCE_TYPES;

export const STANDING_PERMISSION_RESOURCES = [RESOURCE_TYPE.USER] as const;

/**
 * What each resource mutation changes: the resources whose readers refresh
 * after it commits, and the variable naming the one entity it changes, when
 * it names one. The routes each one writes live beside it, keyed the same, in
 * `RESOURCE_MUTATION_WRITES` (./workspaces/realtime-mutation-writes.ts): only types,
 * tests and the census read them, so the startup bundle does not carry them.
 */
export const RESOURCE_MUTATION_CONTRACTS = {
  updateUser: {
    resources: [RESOURCE_TYPE.USER],
  },
  addWorkspaceMember: {
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  removeWorkspaceMember: {
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  createWorkspace: {
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  deleteWorkspace: {
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  // The passages an answer cites, marked on their pages.
  generateAnswerMarks: {
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  importLinkedRecord: {
    resources: [
      RESOURCE_TYPE.CONTACT,
      RESOURCE_TYPE.WORKSPACE,
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.LEGAL_LIST,
      RESOURCE_TYPE.INVOICE,
      RESOURCE_TYPE.TIME_ENTRY,
      RESOURCE_TYPE.PROPERTY,
    ],
  },
  createContact: {
    resources: [RESOURCE_TYPE.CONTACT],
  },
  changeSellerProfile: {
    resources: [RESOURCE_TYPE.SELLER_PROFILE],
  },
  changeSettlementAccount: {
    resources: [RESOURCE_TYPE.SETTLEMENT_ACCOUNT, RESOURCE_TYPE.SELLER_PROFILE],
  },
  updateContact: { resources: [RESOURCE_TYPE.CONTACT] },
  deleteContact: { resources: [RESOURCE_TYPE.CONTACT] },
  changeSellerLogo: {
    resources: [RESOURCE_TYPE.SELLER_PROFILE],
  },
  updateWorkspace: {
    resources: [RESOURCE_TYPE.WORKSPACE],
  },
  // Whom the owner shares one of their chats with (a named colleague, or
  // everyone in its matter) and what each may do in it.
  changeChatThreadShares: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // A private copy of a chat, whole or up to one message.
  forkChatThread: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // A reader leaving a chat shared with them by name.
  leaveChatThread: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // What people say about a chat's messages; naming someone can share it too.
  createThreadComment: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  updateThreadComment: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  deleteThreadComment: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  // The member's own reminder for when a chat's usage limit resets.
  changeChatLimitReminder: {
    resources: [RESOURCE_TYPE.CHAT_THREAD],
  },
  createInvoice: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  createCreditNote: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  // Deleting an invoice returns its time entries and expenses to unbilled.
  deleteInvoice: {
    resources: [
      RESOURCE_TYPE.INVOICE,
      RESOURCE_TYPE.TIME_ENTRY,
      RESOURCE_TYPE.EXPENSE,
    ],
  },
  // A delivered invoice corrected by a credit note and a linked replacement draft.
  correctInvoice: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  createAdvanceInvoice: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  // The paid advances a draft final invoice deducts, replaced as a set.
  deductInvoiceAdvances: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  updateInvoiceSettlementAccount: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  transitionInvoice: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  sendInvoice: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  revokeInvoiceSend: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  updateInvoiceLine: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  deleteInvoiceLine: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  // A public invoice link's file: the server records the access and the
  // first view on the invoice's send, which no member session caches.
  openInvoiceLinkFile: {
    resources: [RESOURCE_TYPE.INVOICE],
  },
  // An email's unsubscribe link: turns the account's notification emails off
  // by a signed token, outside any member session.
  unsubscribeFromEmail: {
    resources: [RESOURCE_TYPE.USER],
  },
  // A task's owner, kind of work and deadline, and its acknowledgement or
  // reopening. The work belongs to its task, so the task's readers refresh.
  updateWorkObligation: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  acknowledgeWorkObligation: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  advanceWorkObligation: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  updateTask: {
    resources: [RESOURCE_TYPE.ENTITY],
    // Any change to a task, its status included. A task is an entity: its own
    // queries and every entity collection, the matter's tasks and its
    // overview included, refresh.
    changedEntity: "entityId",
  },
  createTaskLink: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  // A comment's readers refresh with its task's.
  createTaskComment: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  updateTaskComment: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  deleteTaskComment: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  transferEntities: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
  moveEntity: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  deleteEntities: {
    resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.USER_FILE],
    changedEntities: "answer",
  },
  // Copies picked SharePoint files into the matter, in rounds. Each answer
  // names the documents it created, versioned or found unchanged.
  importSharepointFiles: {
    resources: [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.ENTITY_VERSION,
      RESOURCE_TYPE.USER_FILE,
    ],
    changedEntities: "answer",
  },
  // Translates a table's AI answers, one bounded batch of cells per request.
  translateAnswers: {
    resources: [RESOURCE_TYPE.FIELD],
    changedEntities: "answer",
  },
  // Marks or locks one column's cells on every row its filters match, so any
  // entity of the matter may change.
  markColumnCells: {
    resources: [RESOURCE_TYPE.FIELD],
  },
  importInfoSoudAgenda: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
  openBrowserEdit: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  finishBrowserEdit: {
    resources: [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.ENTITY_VERSION,
      RESOURCE_TYPE.USER_FILE,
    ],
    changedEntity: "entityId",
  },
  renameEntity: {
    resources: [RESOURCE_TYPE.ENTITY],
    // One entity changes, named by this variable: its own queries and every
    // entity collection refresh, never the other cached entity details.
    changedEntity: "entityId",
  },
  // A document's SharePoint link is read with the document: changing how it
  // is kept, or unlinking it, refreshes that document's queries.
  updateSharepointLink: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  deleteSharepointLink: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  // A pull may add a version of the document.
  syncSharepointLink: {
    resources: [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.ENTITY_VERSION,
      RESOURCE_TYPE.USER_FILE,
    ],
    changedEntity: "entityId",
  },
  // A refused push makes SharePoint's file a version of the document.
  pushSharepointLink: {
    resources: [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.ENTITY_VERSION,
      RESOURCE_TYPE.USER_FILE,
    ],
    changedEntity: "entityId",
  },
  // Saving a document as a new SharePoint file links it.
  createSharepointLink: {
    resources: [RESOURCE_TYPE.ENTITY],
    changedEntity: "entityId",
  },
  // Keeping both versions adds a document to the matter, and may link it to
  // a new SharePoint file.
  resolveSharepointConflict: {
    resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.USER_FILE],
    changedEntity: "entityId",
  },
  installCatalogueEntry: {
    resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.MCP_CONNECTOR],
  },
  // Publish a skill's draft, or give all or part of it up.
  settleSkillDraft: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ],
  },
  deleteSkillProposal: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ] satisfies SkillAccessResources,
  },
  // stella writes a proposal from notes on the skill.
  draftSkillProposalFromNotes: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ],
  },
  // stella suggests a proposal of its own.
  suggestSkillImprovements: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ],
  },
  // A proposal's text is saved as the skill's draft.
  takeOverSkillProposal: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ],
  },
  uninstallCatalogueEntry: {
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
    resources: [RESOURCE_TYPE.ORGANIZATION, RESOURCE_TYPE.USER],
  },
  shareSkill: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ] satisfies SkillAccessResources,
  },
  manageSkillAccess: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ] satisfies SkillAccessResources,
  },
  // Whoever joins or leaves a group gets or loses the skills shared with it.
  manageOrganizationGroups: {
    resources: [
      RESOURCE_TYPE.ORGANIZATION,
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ] satisfies readonly [
      typeof RESOURCE_TYPE.ORGANIZATION,
      ...SkillAccessResources,
    ],
  },
  // An owner or admin chooses who may connect AI assistants, or allows one
  // member; the organization's AI assistant settings refresh.
  updateOrganizationAiClientPolicy: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updateMemberAiClientAccess: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  bulkMutateMemories: {
    resources: [RESOURCE_TYPE.AI_MEMORY],
  },
  updateMemory: {
    resources: [RESOURCE_TYPE.AI_MEMORY],
  },
  widenMemory: {
    resources: [RESOURCE_TYPE.AI_MEMORY],
  },
  deleteMemory: {
    resources: [RESOURCE_TYPE.AI_MEMORY],
  },
  // The team's billing codes, offered in every matter beside its own.
  // A matter's own time and activity codes, listed beside the team's.
  createBillingCode: {
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  updateBillingCode: {
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  deleteBillingCode: {
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  createTeamBillingCode: {
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  updateTeamBillingCode: {
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  deleteTeamBillingCode: {
    resources: [RESOURCE_TYPE.BILLING_CODE],
  },
  // A matter's rate tables, their rate lines and its billing arrangement.
  // Every rate the matter resolves is read again.
  createRateTable: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  updateRateTable: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  deleteRateTable: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  createRateEntry: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  createTimeEntryRate: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  deleteRateEntry: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  updateRateArrangement: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  // The team's and clients' rate cards and their rate lines.
  createRateCard: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  updateRateCard: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  deleteRateCard: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  createRateCardEntry: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  deleteRateCardEntry: {
    resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
  },
  // An administrator decides whether AI actions may run on members'
  // computers; the organization settings read shows the switch.
  updateDesktopAIActions: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator chooses whether members confirm who will read files
  // they bring in from SharePoint; the SharePoint settings read shows it.
  setSharepointCapabilities: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  setSharepointAccessPolicy: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator turns the decision model on or off for verification
  // verdicts; the organization's AI configuration read shows the switch.
  saveOrganizationSsoPolicy: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator requires two-factor of every member or stops
  // requiring it; the organization's two-factor settings read shows it.
  saveOrganizationTwoFactorPolicy: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // An administrator removes the two-factor of a member who lost their
  // authenticator; the settings read lists who has it set up.
  resetOrganizationMemberTwoFactor: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  registerOidcSsoProvider: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  registerSamlSsoProvider: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  approveOrganizationSsoPendingMember: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  createOrganizationScimToken: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  revokeOrganizationScimToken: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  rejectOrganizationSsoPendingMember: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  probeOidcSsoProvider: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  importSamlSsoMetadata: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  removeOrganizationSsoProvider: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  addOrganizationSsoDomain: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  verifyOrganizationSsoDomain: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  removeOrganizationSsoDomain: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  trustOrganizationAutoConnectIssuer: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  removeOrganizationAutoConnectIssuer: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updateLawSuggestions: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // The member's own answer, and stopping what their computer writes. Whether
  // any member agreed is part of the organization's settings.
  changeLawSuggestionsOnComputer: {
    resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
  },
  updateVerificationDecisionModel: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // A skill drafted from a chat is stored as a new private, disabled skill;
  // the skills lists refresh. Drafting it is a read and stores nothing.
  saveSkillDraft: {
    resources: [RESOURCE_TYPE.AGENT_SKILL],
  },
  // An uploaded skill pack, stored as a new skill in the chosen scope.
  uploadSkillPack: {
    resources: [RESOURCE_TYPE.AGENT_SKILL],
  },
  // What a stored skill was made from and checked against.
  createSkillBuild: {
    resources: [RESOURCE_TYPE.AGENT_SKILL],
  },
  // The author's own edit of the build, starting it when there is none; the
  // build read takes the answer in place.
  decideSkillCitation: { resources: [RESOURCE_TYPE.AGENT_SKILL] },
  editSkillBuild: {
    resources: [RESOURCE_TYPE.AGENT_SKILL],
  },
  createClause: {
    resources: [RESOURCE_TYPE.CLAUSE],
  },
  importClauses: {
    resources: [RESOURCE_TYPE.CLAUSE, RESOURCE_TYPE.CLAUSE_CATEGORY],
  },
  // A clause's title, category, language, description or usage notes.
  updateClause: {
    resources: [RESOURCE_TYPE.CLAUSE],
  },
  // A linked slot shows the title of the clause it is filled from.
  renameClause: {
    resources: [RESOURCE_TYPE.CLAUSE, RESOURCE_TYPE.TEMPLATE_CLAUSE],
  },
  // The working text, saved while the person types. The open clause takes the
  // saved text from the answer in place; templates insert published versions
  // only, so they stay as they are.
  saveClauseBody: {
    resources: [RESOURCE_TYPE.CLAUSE],
  },
  // A new version of the text, which templates then insert.
  publishClauseVersion: {
    resources: [RESOURCE_TYPE.CLAUSE, RESOURCE_TYPE.CLAUSE_VERSION],
  },
  // An earlier version's text, published again as the newest one.
  restoreClauseVersion: {
    resources: [RESOURCE_TYPE.CLAUSE, RESOURCE_TYPE.CLAUSE_VERSION],
  },
  deleteClause: {
    resources: [
      RESOURCE_TYPE.CLAUSE,
      RESOURCE_TYPE.CLAUSE_VARIANT,
      RESOURCE_TYPE.CLAUSE_VERSION,
    ],
  },
  saveClauseVariant: {
    resources: [RESOURCE_TYPE.CLAUSE_VARIANT],
  },
  // Every variant after the new place is numbered again.
  moveClauseVariant: {
    resources: [RESOURCE_TYPE.CLAUSE_VARIANT],
  },
  deleteClauseVariant: {
    resources: [RESOURCE_TYPE.CLAUSE_VARIANT],
  },
  createClauseCategory: {
    resources: [RESOURCE_TYPE.CLAUSE_CATEGORY],
  },
  renameClauseCategory: {
    resources: [RESOURCE_TYPE.CLAUSE_CATEGORY],
  },
  // The category's clauses stay, uncategorized.
  deleteClauseCategory: {
    resources: [RESOURCE_TYPE.CLAUSE, RESOURCE_TYPE.CLAUSE_CATEGORY],
  },
  createTemplateCategory: {
    resources: [RESOURCE_TYPE.TEMPLATE_CATEGORY],
  },
  renameTemplateCategory: {
    resources: [RESOURCE_TYPE.TEMPLATE_CATEGORY],
  },
  // The category's templates stay, uncategorized.
  deleteTemplateCategory: {
    resources: [RESOURCE_TYPE.TEMPLATE, RESOURCE_TYPE.TEMPLATE_CATEGORY],
  },
  createTemplate: {
    resources: [RESOURCE_TYPE.TEMPLATE],
  },
  createBlankTemplate: {
    resources: [RESOURCE_TYPE.TEMPLATE],
  },
  createTemplateFromStyleSet: {
    resources: [RESOURCE_TYPE.TEMPLATE],
  },
  installCatalogueTemplate: {
    resources: [RESOURCE_TYPE.TEMPLATE],
  },
  // A template's name, category, tags, languages or guidance.
  updateTemplate: {
    resources: [RESOURCE_TYPE.TEMPLATE],
  },
  // The document and the slot names its markers carry change together.
  saveTemplateDocument: {
    resources: [
      RESOURCE_TYPE.TEMPLATE,
      RESOURCE_TYPE.TEMPLATE_CLAUSE,
      RESOURCE_TYPE.TEMPLATE_VERSION,
    ],
  },
  deleteTemplate: {
    resources: [RESOURCE_TYPE.TEMPLATE],
  },
  linkTemplateClause: {
    resources: [RESOURCE_TYPE.TEMPLATE_CLAUSE],
  },
  unlinkTemplateClause: {
    resources: [RESOURCE_TYPE.TEMPLATE_CLAUSE],
  },
  syncTemplateClause: {
    resources: [RESOURCE_TYPE.TEMPLATE_CLAUSE],
  },
  syncTemplateClauses: {
    resources: [RESOURCE_TYPE.TEMPLATE_CLAUSE],
  },
  createTemplateLookupFormat: {
    resources: [RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT],
  },
  setTemplateLookupFormatDefault: {
    resources: [RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT],
  },
  setOwnTemplateLookupFormatDefault: {
    resources: [RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT],
  },
  importStyleSet: {
    resources: [RESOURCE_TYPE.STYLE_SET],
  },
  renameStyleSet: {
    resources: [RESOURCE_TYPE.STYLE_SET],
  },
  replaceStyleSetSource: {
    resources: [RESOURCE_TYPE.STYLE_SET],
  },
  createStyleSetFromEditor: {
    resources: [RESOURCE_TYPE.STYLE_SET],
  },
  updateStyleSetFromEditor: {
    resources: [RESOURCE_TYPE.STYLE_SET],
  },
  deleteStyleSet: {
    resources: [RESOURCE_TYPE.STYLE_SET],
  },
  createTemplateRecipe: {
    resources: [RESOURCE_TYPE.TEMPLATE_RECIPE],
  },
  // The filled template becomes a document of the matter, named by the answer.
  fillTemplateToMatter: {
    resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.USER_FILE],
    changedEntities: "answer",
  },
  updateNativeTool: {
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  addMcpServer: {
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  connectMcpServer: {
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  saveMcpToken: {
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  updateMcpConnection: {
    resources: [RESOURCE_TYPE.MCP_CONNECTOR],
  },
  storeStandingPermission: {
    resources: [
      RESOURCE_TYPE.USER,
    ] satisfies typeof STANDING_PERMISSION_RESOURCES,
  },
  removeStandingPermission: {
    resources: [
      RESOURCE_TYPE.USER,
    ] satisfies typeof STANDING_PERMISSION_RESOURCES,
  },
  // An open chat keeps the approvals it read, so it reads them again too.
  removeStandingToolGrant: {
    resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.CHAT_THREAD],
  },
  disconnectOAuthConnection: {
    resources: [RESOURCE_TYPE.USER],
  },
  // The member removes research notes the agent kept about a website, one
  // by one or a whole website's; the Settings list refreshes.
  removeBrowserSiteNote: {
    resources: [RESOURCE_TYPE.USER],
  },
  removeBrowserSiteNotesForSite: {
    resources: [RESOURCE_TYPE.USER],
  },
  // The member lets chat turns work in a folder linked on their computer;
  // the computers' report, which lists the folder's approval, refreshes.
  approveLocalFolder: {
    resources: [RESOURCE_TYPE.USER],
  },
  // The account holder signs one of their devices out, signs out every
  // device but this one, or answers whether a sign-in was theirs; the
  // account's session and sign-in lists refresh.
  revokeSession: {
    resources: [RESOURCE_TYPE.USER],
  },
  revokeOtherSessions: {
    resources: [RESOURCE_TYPE.USER],
  },
  reviewSessionSignIn: {
    resources: [RESOURCE_TYPE.USER],
  },
  // One channel box of how a member is reached; the preferences read takes
  // the saved box from the answer in place.
  saveNotificationPreference: {
    resources: [RESOURCE_TYPE.USER],
  },
  deleteOrganization: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // The organization's dictation words: one list, read by its settings page.
  addDictationVocabulary: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  deleteDictationVocabulary: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updateOrganization: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updateOrganizationSettings: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  updatePracticeJurisdictions: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  updateLocalRunApprovalCeiling: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  updateBillingDraftSettings: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  updateOrganizationAIConfig: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  changeOrganizationAIConfig: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  changeOrganizationServiceKey: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  updateDocumentDesigns: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  // The organization-wide terms that are always masked.
  updateAnonymizationDenyList: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  addOrganizationDataBox: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  removeOrganizationDataBox: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  // The key or identification a business registry asks of the organization.
  saveBusinessRegistryCredential: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  removeBusinessRegistryCredential: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  createDocumentType: { resources: [RESOURCE_TYPE.DOCUMENT_TYPE] },
  renameDocumentType: { resources: [RESOURCE_TYPE.DOCUMENT_TYPE] },
  reorderDocumentTypes: { resources: [RESOURCE_TYPE.DOCUMENT_TYPE] },
  deleteDocumentType: { resources: [RESOURCE_TYPE.DOCUMENT_TYPE] },
  changeNumberSeries: { resources: [RESOURCE_TYPE.NUMBER_SERIES] },
  changeVatRates: { resources: [RESOURCE_TYPE.VAT_RATE] },
  // The member's own previews; what they may use, the matters navigation and
  // their computers included, is read again.
  changeFeatureEnrolment: { resources: [RESOURCE_TYPE.USER] },
  // Who was invited to the organization, listed with its members.
  inviteMembers: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  // Turning SharePoint on may also let members save files to it.
  setSharepointEnablement: { resources: [RESOURCE_TYPE.ORGANIZATION] },
  // A file of a skill, edited in its editor or where the billing drafts
  // settings attach it.
  updateSkillResource: {
    resources: [
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ],
  },
  updateOrganizationLetterhead: {
    resources: [RESOURCE_TYPE.ORGANIZATION],
  },
  // A reviewer's decision on a claim changes the verification as reviewers
  // see it: the run read (kept current in place by the decision's own cache
  // write), its review history and the list's graph.
  recordClaimReview: {
    resources: [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION],
  },
  createTask: {
    resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.LEGAL_LIST],
  },
  startRecordingTranscription: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
  updateList: {
    resources: [RESOURCE_TYPE.LEGAL_LIST],
  },
  updateListItem: {
    resources: [RESOURCE_TYPE.LEGAL_LIST],
  },
  createListItemSource: {
    resources: [RESOURCE_TYPE.LEGAL_LIST],
  },
  recheckClaim: {
    resources: [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION],
  },
  // A resumed addition executes only the writes its progress has not committed.
  addClaimFact: {
    resources: [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.LEGAL_LIST,
      RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
    ],
  },
  acceptRoutineClaims: {
    resources: [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION],
  },
  createSavedTimeNarrative: {
    resources: [RESOURCE_TYPE.SAVED_TIME_NARRATIVE],
  },
  deleteSavedTimeNarrative: {
    resources: [RESOURCE_TYPE.SAVED_TIME_NARRATIVE],
  },
  createTimeEntry: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  updateTimeEntry: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  deleteTimeEntry: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  // Time of several matters at once: a person's week goes to its approvers,
  // or an approver decides a selection.
  submitTimeEntries: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  approveTimeEntries: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  returnTimeEntries: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  // A person's running and paused timers. Only confirming one adds time.
  startTimer: {
    resources: [RESOURCE_TYPE.TIME_TIMER],
  },
  pauseTimer: {
    resources: [RESOURCE_TYPE.TIME_TIMER],
  },
  resumeTimer: {
    resources: [RESOURCE_TYPE.TIME_TIMER],
  },
  updateTimer: {
    resources: [RESOURCE_TYPE.TIME_TIMER],
  },
  discardTimer: {
    resources: [RESOURCE_TYPE.TIME_TIMER],
  },
  confirmTimer: {
    resources: [RESOURCE_TYPE.TIME_TIMER, RESOURCE_TYPE.TIME_ENTRY],
  },
  decideTimeSuggestion: {
    resources: [RESOURCE_TYPE.TIME_ENTRY],
  },
  createExpense: { resources: [RESOURCE_TYPE.EXPENSE] },
  updateExpense: {
    resources: [RESOURCE_TYPE.EXPENSE],
  },
  deleteExpense: {
    resources: [RESOURCE_TYPE.EXPENSE],
  },
  updateProperty: {
    resources: [RESOURCE_TYPE.PROPERTY],
  },
  deleteProperty: {
    resources: [RESOURCE_TYPE.PROPERTY],
  },
} as const;

export type ResourceMutationName = keyof typeof RESOURCE_MUTATION_CONTRACTS;

/**
 * Writes a public page makes with a link token instead of a member session:
 * every route they post to is a public one.
 */
type PublicTokenResourceMutationName = {
  [
    TMutation in ResourceMutationName
  ]: (typeof RESOURCE_MUTATION_WRITES)[TMutation][number] extends {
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

/** The mutations whose answer, not their variables, names what they changed. */
type AnswerNamedMutationName = {
  [
    TMutation in PrimaryResourceMutationName
  ]: (typeof RESOURCE_MUTATION_CONTRACTS)[TMutation] extends {
    changedEntities: "answer";
  }
    ? TMutation
    : never;
}[PrimaryResourceMutationName];

/**
 * What a run of writes changed: the entities its answers named, or, when an
 * answer never arrived, any entity of the matter.
 */
export type ChangedEntities =
  { type: "named"; entityIds: readonly string[] } | { type: "unknown" };

/** A union of mutations asks for the answer as soon as one of them does. */
type ResourceMutationAnswer<TMutation extends ResourceMutationName> = [
  Extract<TMutation, AnswerNamedMutationName>,
] extends [never]
  ? unknown
  : { changedEntities: ChangedEntities };

type OrganizationResourceMutationName = Exclude<
  {
    [TMutation in PrimaryResourceMutationName]: [
      ChangedEntityVariable<TMutation>,
    ] extends [never]
      ? TMutation
      : never;
  }[PrimaryResourceMutationName],
  AnswerNamedMutationName
>;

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
  | {
      type: "workspace";
      workspaceId: string;
      /** Left out when any entity of the matter may have changed. */
      changedEntityIds?: readonly string[];
    };

const invalidateAfterResourceMutation = async ({
  mutation,
  queryClient,
  scope,
  owner,
  outcome,
}: {
  mutation: ResourceMutationName;
  queryClient: QueryClient;
  scope: ResourceMutationScope;
  owner: ResourceQueryOwner;
  /** Whether the server answered, or its answer was lost on the way. */
  outcome: "confirmed" | "unconfirmed";
}) => {
  const resources = RESOURCE_MUTATION_CONTRACTS[mutation].resources;
  const invalidations: ResourceQueryInvalidation[] =
    registeredResourceQueryActions({
      queryClient,
      resources,
      scope,
      // A reader the write keeps current has only the answer to go by; with
      // none, it is read again like the others.
      ...(outcome === "confirmed" && { mutation }),
      owner,
    })
      .filter(
        ({ queryKey }) =>
          scope.type !== "workspace" ||
          scope.changedEntityIds === undefined ||
          !isOtherEntityQueryKey(
            queryKey,
            scope.workspaceId,
            scope.changedEntityIds,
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
        pushEach(
          invalidations,
          policyScope === RESOURCE_QUERY_SCOPE.ENTITIES &&
            scope.changedEntityIds !== undefined
            ? getChangedEntityInvalidations(
                scope.workspaceId,
                scope.changedEntityIds,
              )
            : getResourceQueryScopeKeys(policyScope, scope.workspaceId).map(
                (queryKey): ResourceQueryInvalidation => ({
                  queryKey,
                  match: "prefix",
                }),
              ),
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

const isEntityIdList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string");

/** The entity ids an answer names, or undefined when it says any may have
 *  changed. The overloads of `resourceMutation` require the declaration. */
const answeredEntityIds = (answer: unknown): readonly string[] | undefined => {
  const changed: unknown =
    typeof answer === "object" && answer !== null
      ? Reflect.get(answer, "changedEntities")
      : undefined;
  if (typeof changed === "object" && changed !== null && "type" in changed) {
    if (changed.type === "unknown") {
      return undefined;
    }
    if (
      changed.type === "named" &&
      "entityIds" in changed &&
      isEntityIdList(changed.entityIds)
    ) {
      return changed.entityIds;
    }
  }
  return panic("This resource mutation's answer must name what it changed");
};

const workspaceMutationScope = (
  mutation: ResourceMutationName,
  variables: unknown,
  outcome: Result<unknown, Error>,
): ResourceMutationScope => {
  const contract = RESOURCE_MUTATION_CONTRACTS[mutation];
  const workspaceId = stringVariable(variables, "workspaceId");
  if ("changedEntity" in contract) {
    return {
      type: "workspace",
      workspaceId,
      changedEntityIds: [stringVariable(variables, contract.changedEntity)],
    };
  }
  // A lost reply names nothing, so every entity may have changed.
  const changedEntityIds =
    "changedEntities" in contract && Result.isOk(outcome)
      ? answeredEntityIds(outcome.value)
      : undefined;
  return changedEntityIds === undefined
    ? { type: "workspace", workspaceId }
    : { type: "workspace", workspaceId, changedEntityIds };
};

/** The typed API client wraps a lost reply; the auth client rejects with the
 *  native fetch error. Either can follow a committed write. */
const isLostWriteReply = (error: unknown): error is Error =>
  isUnconfirmedWriteError(error) ||
  isNativeFetchFailure(error) ||
  isNativeFetchTimeout(error);

/**
 * A confirmed or unconfirmed write marks its registered readers stale.
 * Reconcile a lost response without reporting success or repeating the write.
 * Workspace writes carry their workspace in the variables; organization
 * writes declare `scope: { type: "organization" }` and need none. A contract
 * naming a `changedEntity` variable refreshes only that entity's queries and
 * the entity collections, never every cached entity detail; one declaring
 * `changedEntities: "answer"` does so for the entities its answer names.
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
    const outcome = await queryResultWithExpectedRefusal({
      run: async () => await mutationFn(variables, ...rest),
      isExpectedRefusal: isLostWriteReply,
    });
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
    } else {
      await invalidateAfterResourceMutation({
        mutation,
        queryClient,
        scope:
          scope?.type === "organization"
            ? scope
            : workspaceMutationScope(mutation, variables, outcome),
        owner,
        outcome: Result.isOk(outcome) ? "confirmed" : "unconfirmed",
      });
    }
    return readQueryResult(outcome);
  };

export function resourceMutation<
  TMutation extends PrimaryResourceMutationName,
  TVariables extends { workspaceId: string } & Record<
    ChangedEntityVariable<TMutation>,
    string
  >,
  TData extends ResourceMutationAnswer<TMutation>,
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
  TData extends ResourceMutationAnswer<TMutation> =
    ResourceMutationAnswer<TMutation>,
  TError = DefaultError,
  TVariables extends { workspaceId: string } & Record<
    ChangedEntityVariable<TMutation>,
    string
  > = {
    workspaceId: string;
  } & Record<ChangedEntityVariable<TMutation>, string>,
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

const keyPartNames = (part: unknown, workspaceId: string): boolean =>
  typeof part === "object" && part !== null
    ? !Array.isArray(part) &&
      Object.values(part).some((value) => keyPartNames(value, workspaceId))
    : part === workspaceId;

/**
 * Whether a cached query holds data from one matter. Query key factories
 * place the matter id at different depths (a path segment, a field of a key
 * object), and matter ids are UUIDs, so any key naming the id is that matter's
 * data. A list of matters inside a key is not: it filters an answer that reads
 * across them.
 */
export const isWorkspaceQueryKey = (
  queryKey: QueryKey,
  workspaceId: string,
): boolean => queryKey.some((part) => keyPartNames(part, workspaceId));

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
  CORRESPONDENCE: "correspondence",
  ENTITIES: "entities",
  EXPENSES: "expenses",
  FILES: "files",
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
  [RESOURCE_TYPE.CORRESPONDENCE]: [RESOURCE_QUERY_SCOPE.CORRESPONDENCE],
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
  // Only the open file's or claim's registered reader holds its marks.
  [RESOURCE_TYPE.LEGAL_READER_ANNOTATION]: [],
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
  [RESOURCE_TYPE.SETTLEMENT_ACCOUNT]: [],
  // Personal organization-level lists invalidate through their own mutations.
  [RESOURCE_TYPE.SAVED_TIME_NARRATIVE]: [],
  // Only the Inbox's registered readers show signals.
  [RESOURCE_TYPE.SIGNAL]: [],
  [RESOURCE_TYPE.STYLE_SET]: [],
  [RESOURCE_TYPE.TEMPLATE]: [],
  [RESOURCE_TYPE.TEMPLATE_CATEGORY]: [],
  [RESOURCE_TYPE.TEMPLATE_CLAUSE]: [],
  [RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT]: [],
  [RESOURCE_TYPE.TEMPLATE_RECIPE]: [],
  [RESOURCE_TYPE.TEMPLATE_VERSION]: [],
  [RESOURCE_TYPE.TIME_ENTRY]: [RESOURCE_QUERY_SCOPE.TIME_ENTRIES],
  // A person's own timers; only their registered reader holds them.
  [RESOURCE_TYPE.TIME_TIMER]: [],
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
    case RESOURCE_QUERY_SCOPE.CORRESPONDENCE:
      return [
        correspondenceQueryRoot(workspaceId),
        workspacesKeys.overviewActivityAll(workspaceId),
      ];
    case RESOURCE_QUERY_SCOPE.ENTITIES:
      return [entitiesKeys.all(workspaceId)];
    case RESOURCE_QUERY_SCOPE.EXPENSES:
      return [expensesQueryRoot(workspaceId)];
    case RESOURCE_QUERY_SCOPE.FILES:
      return [filesQueryRoot()];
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
 * Known entities changed: their own queries and every entity collection
 * refresh, never the other entities' details under the shared entity root.
 */
const getChangedEntityInvalidations = (
  workspaceId: string,
  entityIds: readonly string[],
): ResourceQueryInvalidation[] => [
  { queryKey: entitiesKeys.all(workspaceId), match: "entity-collections" },
  ...entityIds.map((entityId): ResourceQueryInvalidation => ({
    queryKey: entitiesKeys.detail(workspaceId, entityId),
    match: "prefix",
  })),
];

/** Whether a key reads one entity of the matter other than the changed ones:
 *  a registered reader there stays fresh, as the changed-entity
 *  invalidations above leave it. */
const isOtherEntityQueryKey = (
  queryKey: QueryKey,
  workspaceId: string,
  changedEntityIds: readonly string[],
): boolean =>
  partialMatchKey(queryKey, entitiesKeys.all(workspaceId)) &&
  !isEntityCollectionQueryKey(queryKey) &&
  !changedEntityIds.some((entityId) =>
    partialMatchKey(queryKey, entitiesKeys.detail(workspaceId, entityId)),
  );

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
  /** This client's write the server confirmed, when the change is one; a
   *  realtime event or an unconfirmed write names none. */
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
          (mutation !== undefined &&
            reads.keptCurrentBy?.includes(mutation) === true)
        ) {
          return false;
        }
        // An organization's write also reaches a matter's reader that names
        // the organization's resource beside its own.
        const organization = reads.organizationReads;
        if (
          scope.type === "organization" &&
          organization?.resources.some((resource) =>
            resources.includes(resource),
          ) === true &&
          isObservedSessionQueryOwner(queryClient, owner) &&
          organization.organizationId === owner.organizationId
        ) {
          return true;
        }
        if (!reads.resources.some((resource) => resources.includes(resource))) {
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
  pushEach(
    actions,
    registeredResourceQueryActions({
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
      pushEach(
        resources,
        event.changes.map(({ resource }) => resource.type),
      );
      break;
    case REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED:
      resources.push(event.resourceType);
      break;
    case REALTIME_EVENT_TYPE.WORKFLOW_EXTRACTION_PREVIEW:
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
