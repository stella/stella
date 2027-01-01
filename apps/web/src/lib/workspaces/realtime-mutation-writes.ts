// The routes each resource mutation writes, keyed by the contracts in
// ../workspace-realtime.ts. The mutation-query census and the contract tests
// match them against the handlers and the calls that write; at runtime only
// the contracts' resources are read, so no runtime module imports this one
// (lint: mutation-writes-type-only) and the startup bundle never carries it.

import type { revokeOtherSessions, updateUser } from "better-auth/api";
import type { OrganizationCreator } from "better-auth/plugins";

import type { SESSION_SIGN_IN_REVIEW_PATH } from "@stll/api-contract/session-sign-ins";

import type {
  REVOKE_SESSION_BY_ID_PATH,
  SessionSignInsWriteRoute,
} from "@/lib/account/session-sign-ins-client";
import type { ResourceMutationName } from "@/lib/workspace-realtime";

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

/** A write to one of the API's own handlers. */
type HandlerRouteWrite = {
  type: "handler-route";
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  route: `/${string}`;
};

/** One route a mutation writes. */
type ResourceMutationWrite =
  | HandlerRouteWrite
  | AuthPluginEndpointWrite<keyof ReturnType<OrganizationCreator>["endpoints"]>
  | AuthCoreRevokeOtherSessionsWrite
  | SessionSignInsWrite<SessionSignInsWriteRoute>
  | AuthCoreUserUpdateWrite;

/**
 * Every contract's writes, and nothing else: a contract without its writes,
 * or writes without a contract, does not compile.
 */
export const RESOURCE_MUTATION_WRITES = {
  updateUser: [
    {
      type: "auth-core-endpoint",
      endpoint: "updateUser",
      method: "POST",
      route: "/update-user",
    } satisfies AuthCoreUserUpdateWrite,
  ],
  addWorkspaceMember: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/workspaces/:workspaceId/members",
    },
  ],
  removeWorkspaceMember: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/workspaces/:workspaceId/members/:userId",
    },
  ],
  createWorkspace: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/workspaces",
    },
  ],
  deleteWorkspace: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/workspaces/:workspaceId",
    },
  ],
  generateAnswerMarks: [
    {
      type: "handler-route",
      method: "POST",
      route: "/workspaces/:workspaceId/bounding-boxes",
    },
  ],
  importLinkedRecord: [
    {
      type: "handler-route",
      method: "POST",
      route: "/uploads/:workspaceId/presign",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/uploads/:workspaceId/:uploadId/abort",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/uploads/:workspaceId/:uploadId/finalize",
    },
    { type: "handler-route", method: "PUT", route: "/contacts" },
    {
      type: "handler-route",
      method: "PUT",
      route: "/workspaces/:workspaceId/contacts",
    },
    { type: "handler-route", method: "PUT", route: "/tasks/:workspaceId" },
    {
      type: "handler-route",
      method: "PUT",
      route: "/time-entries/:workspaceId",
    },
    { type: "handler-route", method: "PUT", route: "/properties/:workspaceId" },
    { type: "handler-route", method: "PUT", route: "/invoices/:workspaceId" },
    {
      type: "handler-route",
      method: "POST",
      route: "/invoices/:workspaceId/:invoiceId/lines",
    },
  ],
  createContact: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/contacts",
    },
  ],
  changeSellerProfile: [
    {
      type: "handler-route",
      method: "POST",
      route: "/seller-profiles",
    },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/seller-profiles/:sellerProfileId",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/seller-profiles/:sellerProfileId/default",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/seller-profiles/:sellerProfileId/archive",
    },
  ],
  changeSettlementAccount: [
    {
      type: "handler-route",
      method: "POST",
      route: "/seller-profiles/:sellerProfileId/accounts",
    },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/seller-profiles/:sellerProfileId/accounts/:settlementAccountId",
    },
    {
      type: "handler-route",
      method: "POST",
      route:
        "/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/default",
    },
    {
      type: "handler-route",
      method: "POST",
      route:
        "/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/archive",
    },
  ],
  updateContact: [
    {
      type: "handler-route",
      method: "POST",
      route: "/contacts/:contactId",
    },
  ],
  deleteContact: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/contacts/:contactId",
    },
  ],
  changeSellerLogo: [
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
  updateWorkspace: [
    {
      type: "handler-route",
      method: "POST",
      route: "/workspaces/:workspaceId",
    },
  ],
  changeChatThreadShares: [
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
  forkChatThread: [
    {
      type: "handler-route",
      method: "POST",
      route: "/chat/threads/:threadId/fork",
    },
  ],
  leaveChatThread: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/chat/threads/:threadId/shares/me",
    },
  ],
  createThreadComment: [
    {
      type: "handler-route",
      method: "POST",
      route: "/chat/threads/:threadId/messages/:messageId/comments",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/chat/threads/:threadId/shares/messages/:messageId/comments",
    },
  ],
  updateThreadComment: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/chat/threads/:threadId/comments/:commentId",
    },
  ],
  deleteThreadComment: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/chat/threads/:threadId/comments/:commentId",
    },
  ],
  changeChatLimitReminder: [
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
  createInvoice: [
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
      method: "PUT",
      route: "/invoices/:workspaceId/payment-instructions",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/invoices/:workspaceId/:invoiceId/transition",
    },
  ],
  createCreditNote: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/invoices/:workspaceId",
    },
  ],
  deleteInvoice: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/invoices/:workspaceId/:invoiceId",
    },
  ],
  correctInvoice: [
    {
      type: "handler-route",
      method: "POST",
      route: "/invoices/:workspaceId/:invoiceId/corrections",
    },
  ],
  createAdvanceInvoice: [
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
  deductInvoiceAdvances: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/invoices/:workspaceId/:invoiceId",
    },
  ],
  updateInvoiceSettlementAccount: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/invoices/:workspaceId/:invoiceId",
    },
  ],
  transitionInvoice: [
    {
      type: "handler-route",
      method: "POST",
      route: "/invoices/:workspaceId/:invoiceId/transition",
    },
  ],
  sendInvoice: [
    {
      type: "handler-route",
      method: "POST",
      route: "/invoices/:workspaceId/:invoiceId/sends",
    },
  ],
  revokeInvoiceSend: [
    {
      type: "handler-route",
      method: "POST",
      route: "/invoices/:workspaceId/:invoiceId/sends/:sendId/revoke",
    },
  ],
  updateInvoiceLine: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/invoices/:workspaceId/:invoiceId/lines/:lineId",
    },
  ],
  deleteInvoiceLine: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/invoices/:workspaceId/:invoiceId/lines/:lineId",
    },
  ],
  openInvoiceLinkFile: [
    {
      type: "handler-route",
      method: "POST",
      route: "/public/invoice-links/download",
    },
  ],
  unsubscribeFromEmail: [
    {
      type: "handler-route",
      method: "POST",
      route: "/public/email-unsubscribe/:token",
    },
  ],
  updateWorkObligation: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/work-obligations/:workspaceId/:entityId",
    },
  ],
  acknowledgeWorkObligation: [
    {
      type: "handler-route",
      method: "POST",
      route: "/work-obligations/:workspaceId/:entityId/acknowledge",
    },
  ],
  advanceWorkObligation: [
    {
      type: "handler-route",
      method: "POST",
      route: "/work-obligations/:workspaceId/:entityId/acknowledge",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/work-obligations/:workspaceId/:entityId/transition",
    },
  ],
  updateTask: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/tasks/:workspaceId",
    },
  ],
  createTaskLink: [
    {
      type: "handler-route",
      method: "POST",
      route: "/tasks/:workspaceId/links",
    },
  ],
  createTaskComment: [
    {
      type: "handler-route",
      method: "POST",
      route: "/tasks/:workspaceId/:taskId/comments",
    },
  ],
  updateTaskComment: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/tasks/:workspaceId/:taskId/comments/:commentId",
    },
  ],
  deleteTaskComment: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/tasks/:workspaceId/:taskId/comments/:commentId",
    },
  ],
  transferEntities: [
    {
      type: "handler-route",
      method: "POST",
      route: "/entities/:workspaceId/copy-to-workspace",
    },
  ],
  moveEntity: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/entities/:workspaceId/move",
    },
  ],
  deleteEntities: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/entities/:workspaceId",
    },
  ],
  importSharepointFiles: [
    {
      type: "handler-route",
      method: "POST",
      route: "/sharepoint/imports/:workspaceId",
    },
  ],
  translateAnswers: [
    {
      type: "handler-route",
      method: "POST",
      route: "/workspaces/:workspaceId/cells/translate",
    },
  ],
  markColumnCells: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/fields/:workspaceId/metadata-batch",
    },
  ],
  importInfoSoudAgenda: [
    {
      type: "handler-route",
      method: "POST",
      route: "/workspaces/:workspaceId/infosoud/import-agenda",
    },
  ],
  openBrowserEdit: [
    {
      type: "handler-route",
      method: "POST",
      route: "/entities/:workspaceId/desktop-edit-sessions/open",
    },
  ],
  finishBrowserEdit: [
    {
      type: "handler-route",
      method: "POST",
      route: "/desktop-edit-sessions/:sessionId/finalize",
    },
  ],
  renameEntity: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/entities/:workspaceId/rename",
    },
  ],
  updateSharepointLink: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/sharepoint/links/:workspaceId/:entityId",
    },
  ],
  deleteSharepointLink: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/sharepoint/links/:workspaceId/:entityId",
    },
  ],
  syncSharepointLink: [
    {
      type: "handler-route",
      method: "POST",
      route: "/sharepoint/links/:workspaceId/:entityId/sync",
    },
  ],
  pushSharepointLink: [
    {
      type: "handler-route",
      method: "POST",
      route: "/sharepoint/links/:workspaceId/:entityId/push",
    },
  ],
  createSharepointLink: [
    {
      type: "handler-route",
      method: "POST",
      route: "/sharepoint/links/:workspaceId/:entityId",
    },
  ],
  resolveSharepointConflict: [
    {
      type: "handler-route",
      method: "POST",
      route: "/documents/:workspaceId/document/:documentId/compare",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/sharepoint/links/:workspaceId/:entityId",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/sharepoint/conflicts/:workspaceId/:entityId/:conflictId/resolve",
    },
  ],
  installCatalogueEntry: [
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
  settleSkillDraft: [
    {
      type: "handler-route",
      method: "POST",
      route: "/skills/:skillId/publish",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/skills/:skillId/draft",
    },
    { type: "handler-route", method: "PATCH", route: "/skills/:skillId" },
  ],
  deleteSkillProposal: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/skills/:skillId/proposals/:proposalId",
    },
  ],
  draftSkillProposalFromNotes: [
    {
      type: "handler-route",
      method: "POST",
      route: "/skills/:skillId/proposals/from-comments",
    },
  ],
  suggestSkillImprovements: [
    {
      type: "handler-route",
      method: "POST",
      route: "/skills/:skillId/proposals/suggest-improvements",
    },
  ],
  takeOverSkillProposal: [
    { type: "handler-route", method: "PATCH", route: "/skills/:skillId" },
  ],
  uninstallCatalogueEntry: [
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
  updateMemberBillingAccess: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/members/:memberId/billing",
    },
  ],
  shareSkill: [
    { type: "handler-route", method: "POST", route: "/skills/:skillId/share" },
  ],
  manageSkillAccess: [
    { type: "handler-route", method: "POST", route: "/skills/access/set" },
    { type: "handler-route", method: "POST", route: "/skills/access/remove" },
  ],
  manageOrganizationGroups: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/groups",
    },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/organization-settings/groups/:groupId",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/groups/:groupId",
    },
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/groups/:groupId/members/:userId",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/groups/:groupId/members/:userId",
    },
  ],
  updateOrganizationAiClientPolicy: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/ai-clients/policy",
    },
  ],
  updateMemberAiClientAccess: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/ai-clients/members/:memberId",
    },
  ],
  bulkMutateMemories: [
    { type: "handler-route", method: "POST", route: "/memories/bulk" },
  ],
  updateMemory: [
    { type: "handler-route", method: "PATCH", route: "/memories/:memoryId" },
  ],
  widenMemory: [
    {
      type: "handler-route",
      method: "POST",
      route: "/memories/:memoryId/use-everywhere",
    },
  ],
  deleteMemory: [
    { type: "handler-route", method: "DELETE", route: "/memories/:memoryId" },
  ],
  createBillingCode: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/billing-codes/:workspaceId",
    },
  ],
  updateBillingCode: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/billing-codes/:workspaceId",
    },
  ],
  deleteBillingCode: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/billing-codes/:workspaceId",
    },
  ],
  createTeamBillingCode: [
    { type: "handler-route", method: "PUT", route: "/firm-billing-codes" },
  ],
  updateTeamBillingCode: [
    { type: "handler-route", method: "PATCH", route: "/firm-billing-codes" },
  ],
  deleteTeamBillingCode: [
    { type: "handler-route", method: "DELETE", route: "/firm-billing-codes" },
  ],
  createRateTable: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/rates/:workspaceId",
    },
  ],
  updateRateTable: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/rates/:workspaceId",
    },
  ],
  deleteRateTable: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/rates/:workspaceId",
    },
  ],
  createRateEntry: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/rates/:workspaceId/:rateTableId/entries",
    },
  ],
  createTimeEntryRate: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/rates/:workspaceId/first",
    },
    {
      type: "handler-route",
      method: "PUT",
      route: "/rates/:workspaceId/:rateTableId/entries",
    },
  ],
  deleteRateEntry: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/rates/:workspaceId/:rateTableId/entries",
    },
  ],
  updateRateArrangement: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/rates/:workspaceId/arrangement",
    },
  ],
  createRateCard: [
    { type: "handler-route", method: "PUT", route: "/rate-cards" },
  ],
  updateRateCard: [
    { type: "handler-route", method: "PATCH", route: "/rate-cards" },
  ],
  deleteRateCard: [
    { type: "handler-route", method: "DELETE", route: "/rate-cards" },
  ],
  createRateCardEntry: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/rate-cards/:rateTableId/entries",
    },
  ],
  deleteRateCardEntry: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/rate-cards/:rateTableId/entries",
    },
  ],
  updateDesktopAIActions: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/desktop-ai-actions",
    },
  ],
  setSharepointCapabilities: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/sharepoint/capabilities",
    },
  ],
  setSharepointAccessPolicy: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/sharepoint/access-policy",
    },
  ],
  saveOrganizationSsoPolicy: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/sso/policy",
    },
  ],
  saveOrganizationTwoFactorPolicy: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/two-factor/policy",
    },
  ],
  resetOrganizationMemberTwoFactor: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/two-factor/members/:memberId/reset",
    },
  ],
  registerOidcSsoProvider: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/providers",
    },
  ],
  registerSamlSsoProvider: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/providers/saml",
    },
  ],
  approveOrganizationSsoPendingMember: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/pending-members/:pendingId/approve",
    },
  ],
  createOrganizationScimToken: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/scim-tokens",
    },
  ],
  revokeOrganizationScimToken: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/sso/scim-tokens/:tokenId",
    },
  ],
  rejectOrganizationSsoPendingMember: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/pending-members/:pendingId/reject",
    },
  ],
  probeOidcSsoProvider: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/providers/test",
    },
  ],
  importSamlSsoMetadata: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/saml/parse-metadata",
    },
  ],
  removeOrganizationSsoProvider: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/sso/providers/:providerId",
    },
  ],
  addOrganizationSsoDomain: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/domains",
    },
  ],
  verifyOrganizationSsoDomain: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/sso/domains/:domainId/verify",
    },
  ],
  removeOrganizationSsoDomain: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/sso/domains/:domainId",
    },
  ],
  trustOrganizationAutoConnectIssuer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/auto-connect/issuers",
    },
  ],
  removeOrganizationAutoConnectIssuer: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/auto-connect/issuers/:issuerId",
    },
  ],
  updateLawSuggestions: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/law-suggestions",
    },
  ],
  changeLawSuggestionsOnComputer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/my-law-suggestions",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/my-law-suggestions/stop",
    },
  ],
  updateVerificationDecisionModel: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/verification-decision-model",
    },
  ],
  saveSkillDraft: [
    { type: "handler-route", method: "POST", route: "/skills/save-draft" },
  ],
  uploadSkillPack: [
    { type: "handler-route", method: "POST", route: "/skills/upload" },
  ],
  createSkillBuild: [
    { type: "handler-route", method: "POST", route: "/skill-builds" },
  ],
  decideSkillCitation: [
    {
      type: "handler-route",
      method: "POST",
      route: "/skill-builds/skills/:skillId/citation-review",
    },
  ],
  editSkillBuild: [
    { type: "handler-route", method: "POST", route: "/skill-builds" },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/skill-builds/:skillBuildId",
    },
  ],
  createClause: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/clauses",
    },
  ],
  importClauses: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/import",
    },
  ],
  updateClause: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId",
    },
  ],
  renameClause: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId",
    },
  ],
  saveClauseBody: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId",
    },
  ],
  publishClauseVersion: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId",
    },
  ],
  restoreClauseVersion: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId/versions/:versionId/restore",
    },
  ],
  deleteClause: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/clauses/:clauseId",
    },
  ],
  saveClauseVariant: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/clauses/:clauseId/variants",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId/variants/:variantId",
    },
  ],
  moveClauseVariant: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clauses/:clauseId/variants/:variantId",
    },
  ],
  deleteClauseVariant: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/clauses/:clauseId/variants/:variantId",
    },
  ],
  createClauseCategory: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/clause-categories",
    },
  ],
  renameClauseCategory: [
    {
      type: "handler-route",
      method: "POST",
      route: "/clause-categories/:categoryId",
    },
  ],
  deleteClauseCategory: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/clause-categories/:categoryId",
    },
  ],
  createTemplateCategory: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/template-categories",
    },
  ],
  renameTemplateCategory: [
    {
      type: "handler-route",
      method: "POST",
      route: "/template-categories/:categoryId",
    },
  ],
  deleteTemplateCategory: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/template-categories/:categoryId",
    },
  ],
  createTemplate: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/templates",
    },
  ],
  createBlankTemplate: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/templates/blank",
    },
  ],
  createTemplateFromStyleSet: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/templates/style-set",
    },
  ],
  installCatalogueTemplate: [
    {
      type: "handler-route",
      method: "POST",
      route: "/template-packs/:packId/install",
    },
  ],
  updateTemplate: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/:templateId",
    },
  ],
  saveTemplateDocument: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/:templateId/document",
    },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/templates/:templateId/clauses/:linkId",
    },
  ],
  deleteTemplate: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/templates/:templateId",
    },
  ],
  linkTemplateClause: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/templates/:templateId/clauses",
    },
  ],
  unlinkTemplateClause: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/templates/:templateId/clauses/:linkId",
    },
  ],
  syncTemplateClause: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/:templateId/clauses/:linkId/sync",
    },
  ],
  syncTemplateClauses: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/:templateId/clauses/sync",
    },
  ],
  createTemplateLookupFormat: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/lookup-formats",
    },
  ],
  setTemplateLookupFormatDefault: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/lookup-formats/default",
    },
  ],
  setOwnTemplateLookupFormatDefault: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/lookup-formats/my-default",
    },
  ],
  importStyleSet: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/style-sets",
    },
  ],
  renameStyleSet: [
    {
      type: "handler-route",
      method: "POST",
      route: "/style-sets/:styleSetId",
    },
  ],
  replaceStyleSetSource: [
    {
      type: "handler-route",
      method: "POST",
      route: "/style-sets/:styleSetId/source",
    },
  ],
  createStyleSetFromEditor: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/style-sets/editor",
    },
  ],
  updateStyleSetFromEditor: [
    {
      type: "handler-route",
      method: "POST",
      route: "/style-sets/:styleSetId/editor",
    },
  ],
  deleteStyleSet: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/style-sets/:styleSetId",
    },
  ],
  createTemplateRecipe: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/template-recipes",
    },
  ],
  fillTemplateToMatter: [
    {
      type: "handler-route",
      method: "POST",
      route: "/templates/:templateId/fill-to/:workspaceId",
    },
  ],
  updateNativeTool: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/mcp/native-tools/:slug",
    },
  ],
  addMcpServer: [
    { type: "handler-route", method: "POST", route: "/mcp/connectors" },
  ],
  connectMcpServer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/mcp/connectors/:slug/connect",
    },
  ],
  saveMcpToken: [
    { type: "handler-route", method: "POST", route: "/mcp/connections" },
  ],
  updateMcpConnection: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/mcp/connections/:connectionId",
    },
  ],
  storeStandingPermission: [
    {
      type: "handler-route",
      method: "POST",
      route: "/chat/agent-permissions",
    },
  ],
  removeStandingPermission: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/chat/agent-permissions/:permissionId",
    },
  ],
  removeStandingToolGrant: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/chat/tool-grants/:grantId",
    },
  ],
  disconnectOAuthConnection: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/me/oauth-connections/:consentId",
    },
  ],
  removeBrowserSiteNote: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/chat/browser-site-notes/:noteId",
    },
  ],
  removeBrowserSiteNotesForSite: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/chat/browser-site-notes/sites",
    },
  ],
  approveLocalFolder: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/chat/local-runners/:desktopId/folders/:linkId/approval",
    },
  ],
  revokeSession: [
    {
      type: "auth-plugin-endpoint",
      plugin: "session-sign-ins",
      method: "POST",
      route: "/revoke-session-by-id",
    } satisfies SessionSignInsWrite<typeof REVOKE_SESSION_BY_ID_PATH>,
  ],
  revokeOtherSessions: [
    {
      type: "auth-core-endpoint",
      endpoint: "revokeOtherSessions",
      method: "POST",
      route: "/revoke-other-sessions",
    } satisfies AuthCoreRevokeOtherSessionsWrite,
  ],
  reviewSessionSignIn: [
    {
      type: "auth-plugin-endpoint",
      plugin: "session-sign-ins",
      method: "POST",
      route: "/session-sign-ins/review",
    } satisfies SessionSignInsWrite<typeof SESSION_SIGN_IN_REVIEW_PATH>,
  ],
  saveNotificationPreference: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/me/notification-preferences",
    },
  ],
  deleteOrganization: [
    {
      type: "auth-plugin-endpoint",
      plugin: "organization",
      endpoint: "deleteOrganization",
      method: "POST",
      route: "/organization/delete",
    } satisfies AuthPluginEndpointWrite<"deleteOrganization">,
    { type: "handler-route", method: "POST", route: "/organizations/leave" },
  ],
  inviteMembers: [
    {
      type: "auth-plugin-endpoint",
      plugin: "organization",
      endpoint: "createInvitation",
      method: "POST",
      route: "/organization/invite-member",
    } satisfies AuthPluginEndpointWrite<"createInvitation">,
  ],
  addDictationVocabulary: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/dictation-vocabulary",
    },
  ],
  deleteDictationVocabulary: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/dictation-vocabulary",
    },
  ],
  updateOrganization: [
    {
      type: "auth-plugin-endpoint",
      plugin: "organization",
      endpoint: "updateOrganization",
      method: "POST",
      route: "/organization/update",
    } satisfies AuthPluginEndpointWrite<"updateOrganization">,
  ],
  updateOrganizationSettings: [
    { type: "handler-route", method: "POST", route: "/organization-settings" },
  ],
  updatePracticeJurisdictions: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/practice-jurisdictions",
    },
  ],
  updateLocalRunApprovalCeiling: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/local-runs",
    },
  ],
  updateBillingDraftSettings: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/billing-drafts",
    },
  ],
  updateOrganizationAIConfig: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/ai-config",
    },
  ],
  changeOrganizationAIConfig: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/ai-config",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/ai-config",
    },
  ],
  changeOrganizationServiceKey: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/deepl",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/deepl",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/web-search-key",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/web-search-key",
    },
  ],
  updateAnonymizationDenyList: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/organization-settings/anonymization-blacklist",
    },
  ],
  addOrganizationDataBox: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/correspondence/data-boxes",
    },
  ],
  removeOrganizationDataBox: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/correspondence/data-boxes/:boxId",
    },
  ],
  saveBusinessRegistryCredential: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/business-registry-credentials",
    },
  ],
  removeBusinessRegistryCredential: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/business-registry-credentials",
    },
  ],
  createDocumentType: [
    {
      type: "handler-route",
      method: "POST",
      route: "/document-types",
    },
  ],
  renameDocumentType: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/document-types/:documentTypeId",
    },
  ],
  reorderDocumentTypes: [
    {
      type: "handler-route",
      method: "POST",
      route: "/document-types/reorder",
    },
  ],
  deleteDocumentType: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/document-types/:documentTypeId",
    },
  ],
  changeNumberSeries: [
    {
      type: "handler-route",
      method: "POST",
      route: "/number-series",
    },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/number-series/:numberSeriesId",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/number-series/:numberSeriesId/default",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/number-series/:numberSeriesId/archive",
    },
  ],
  changeVatRates: [
    {
      type: "handler-route",
      method: "POST",
      route: "/vat-rates",
    },
    {
      type: "handler-route",
      method: "PATCH",
      route: "/vat-rates/:vatRateId",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/vat-rates/:vatRateId/archive",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/vat-rates/apply-preset",
    },
  ],
  changeFeatureEnrolment: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/organization-settings/feature-enrolments/:featureId",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/feature-enrolments/:featureId",
    },
  ],
  setSharepointEnablement: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/sharepoint/enablement",
    },
    {
      type: "handler-route",
      method: "PUT",
      route: "/sharepoint/capabilities",
    },
  ],
  updateSkillResource: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/skills/:skillId/resources",
    },
  ],
  updateDocumentDesigns: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/document-designs",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/document-designs",
    },
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/document-designs/letterheads",
    },
  ],
  updateOrganizationLetterhead: [
    {
      type: "handler-route",
      method: "POST",
      route: "/organization-settings/letterhead",
    },
    {
      type: "handler-route",
      method: "DELETE",
      route: "/organization-settings/letterhead",
    },
  ],
  recordClaimReview: [
    {
      type: "handler-route",
      method: "POST",
      route: "/lists/:workspaceId/claim-reviews",
    },
  ],
  createTask: [
    { type: "handler-route", method: "PUT", route: "/tasks/:workspaceId" },
  ],
  startRecordingTranscription: [
    {
      type: "handler-route",
      method: "POST",
      route: "/workspaces/:workspaceId/recording-transcriptions/runs",
    },
  ],
  updateList: [
    { type: "handler-route", method: "PATCH", route: "/lists/:workspaceId" },
  ],
  updateListItem: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/lists/:workspaceId/items",
    },
  ],
  createListItemSource: [
    {
      type: "handler-route",
      method: "POST",
      route: "/lists/:workspaceId/item-sources",
    },
  ],
  recheckClaim: [
    {
      type: "handler-route",
      method: "POST",
      route: "/lists/:workspaceId/claim-rechecks",
    },
  ],
  addClaimFact: [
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
  acceptRoutineClaims: [
    {
      type: "handler-route",
      method: "POST",
      route: "/lists/:workspaceId/claim-reviews/bulk",
    },
  ],
  createSavedTimeNarrative: [
    {
      type: "handler-route",
      method: "POST",
      route: "/saved-time-narratives",
    },
  ],
  deleteSavedTimeNarrative: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/saved-time-narratives/:id",
    },
  ],
  submitTimeEntries: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-entries/me/submissions",
    },
  ],
  approveTimeEntries: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-entries/approve",
    },
  ],
  returnTimeEntries: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-entries/approval-queue/return",
    },
  ],
  startTimer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-timers/start",
    },
  ],
  pauseTimer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-timers/:id/pause",
    },
  ],
  resumeTimer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-timers/:id/resume",
    },
  ],
  updateTimer: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/time-timers/:id",
    },
  ],
  discardTimer: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/time-timers/:id",
    },
  ],
  confirmTimer: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-timers/:id/confirm",
    },
  ],
  createTimeEntry: [
    {
      type: "handler-route",
      method: "PUT",
      route: "/time-entries/:workspaceId",
    },
  ],
  updateTimeEntry: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/time-entries/:workspaceId",
    },
  ],
  deleteTimeEntry: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/time-entries/:workspaceId",
    },
  ],
  decideTimeSuggestion: [
    {
      type: "handler-route",
      method: "POST",
      route: "/time-entries/:workspaceId/suggestions/decisions",
    },
  ],
  createExpense: [
    { type: "handler-route", method: "PUT", route: "/expenses/:workspaceId" },
  ],
  updateExpense: [
    {
      type: "handler-route",
      method: "PATCH",
      route: "/expenses/:workspaceId",
    },
  ],
  deleteExpense: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/expenses/:workspaceId",
    },
  ],
  updateProperty: [
    {
      type: "handler-route",
      method: "POST",
      route: "/properties/:workspaceId/property/:propertyId",
    },
  ],
  deleteProperty: [
    {
      type: "handler-route",
      method: "DELETE",
      route: "/properties/:workspaceId/property/:propertyId",
    },
  ],
} as const satisfies Record<
  ResourceMutationName,
  readonly [ResourceMutationWrite, ...ResourceMutationWrite[]]
>;
