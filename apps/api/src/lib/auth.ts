import { apiKey } from "@better-auth/api-key";
import { createCimdClientDiscovery } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
  getCurrentAdapter,
  queueAfterTransactionHook,
  runWithTransaction,
  tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import type { BetterAuthPlugin, HookEndpointContext } from "better-auth";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { getSessionFromCtx } from "better-auth/api";
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx as resolveAuthoritativeSessionFromCtx,
  getOAuthState,
  isAPIError,
} from "better-auth/api";
import {
  emailOTP,
  jwt,
  lastLoginMethod,
  organization,
  twoFactor,
} from "better-auth/plugins";
import { panic, Result } from "better-result";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
} from "@stll/api-contract/ai-client-access";
import { MEMBER_BILLING_ACCESS_REFUSAL_CODE } from "@stll/api-contract/billing-money";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { MCP_HANDOFF_STEP_UP_REQUIRED } from "@stll/api-contract/mcp-web-handoff";
import { isAccountScope } from "@stll/api-contract/oauth-consent-scopes";
import {
  PROFESSIONAL_USE_REQUIRED_CODE,
  PROFESSIONAL_USE_STATUS,
} from "@stll/api-contract/professional-use";
import { canonicalRedirectPath } from "@stll/api-contract/redirect-path";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import {
  SESSION_REFUSED,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { SSO_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso";
import {
  TWO_FACTOR_ACCESS_STATUS,
  TWO_FACTOR_SETUP_REQUIRED_CODE,
} from "@stll/api-contract/two-factor-policy";
import {
  WORKSPACE_STATUS,
  workspaceIsVisible,
} from "@stll/api-contract/workspace-status";
import {
  AUTH_EMAIL_CODE_LENGTH,
  BETTER_AUTH_ORGANIZATION_OPTIONS,
  BILLING_ACCESS_MEMBER_FIELDS,
} from "@stll/auth-model";
import { errorOutputLogger } from "@stll/errors";
import { isUiLocale, type UiLocale } from "@stll/locales";
import {
  ac,
  assignableRoles,
  isOrganizationManagementRole,
  roles,
} from "@stll/permissions";
import { RUNTIME_MODE, type RuntimeMode } from "@stll/runtime-mode";
import { isUuid } from "@stll/uuid-codec";

import {
  member,
  oauthConsent,
  session as authSession,
  user as authUser,
} from "@/api/db/auth-schema";
import {
  bindOwnerSyntheticSessionAuthorityReader,
  bindOwnerSyntheticSessionAuthorizer,
  endOrgMemberAiClientsAfterRoleChange,
  isPartnerOAuthClient,
  provisionOrgSsoMemberByProviderRecord,
  recordSecurityEmailDispatch,
  rlsDb,
  rootDb,
} from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  featureEnrolments,
  userProfessionalUseAcceptances,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  TRANSACTION_DEADLINE,
} from "@/api/db/scoped";
import type { TransactionOf } from "@/api/db/scoped";
import { env } from "@/api/env";
import type { AppleSignIn } from "@/api/env-apple-sign-in";
import { webSessionPolicy } from "@/api/env-session";
import { appendSetCookieHeaders } from "@/api/http/context";
import type { RequestContext, ResponseHeaders } from "@/api/http/context";
import { status } from "@/api/http/status";
import type { HttpStatusResponse } from "@/api/http/status";
import { seedDefaultSkills } from "@/api/lib/agent-skills/default-skills";
import {
  createOrgAISettingsGetter,
  loadOrgSettingsForAuth,
} from "@/api/lib/ai-config-loader";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { getServerAnalytics } from "@/api/lib/analytics/client";
import { API_KEY_PLUGIN_CONFIGS } from "@/api/lib/api-key-plugin-configs";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import type { AuditExecutionContext, AuditRecorder } from "@/api/lib/audit-log";
import {
  AUTH_DATABASE_ADAPTER_OPTIONS,
  AUTH_DATABASE_ID_OPTIONS,
  AUTH_SESSION_STORAGE_OPTIONS,
  AUTH_VERIFICATION_STORAGE_OPTIONS,
} from "@/api/lib/auth-adapter-options";
import {
  CredentialIssuanceFence,
  isPendingTwoFactorSignIn,
} from "@/api/lib/auth-artifacts";
import { observeMatterMiss } from "@/api/lib/auth/access-observation";
import { revokeCredentialsForAccessReset } from "@/api/lib/auth/access-reset-revocation";
import { ACCESS_TOKEN_EXPIRES_IN_SECONDS } from "@/api/lib/auth/access-token-lifetime";
import {
  type AccessibleWorkspace,
  admitsWorkspaceStatus,
  type WorkspaceStatusAccess,
} from "@/api/lib/auth/accessible-workspace";
import {
  dispatchAccountSecurityAlert,
  organizationRoleElevationAlertEvent,
  twoFactorCompletionAlertEvent,
} from "@/api/lib/auth/account-security-alert";
import { addressProof, withProvenAddress } from "@/api/lib/auth/address-proof";
import type { AddressProof } from "@/api/lib/auth/address-proof";
import { createAgentUserPlugin } from "@/api/lib/auth/agent-auth-user";
import {
  getAiClientPolicyExemptClientIds,
  getDeploymentVerifiedOAuthOrigins,
  oauthClientAiClientLookup,
} from "@/api/lib/auth/ai-client-connection";
import {
  admitApiAccessTokenRoute,
  authenticateApiAccessToken,
  NativeAppRouteClosedError,
  readAccessTokenBearer,
} from "@/api/lib/auth/api-access-token";
import { withAppleFormPostOrigin } from "@/api/lib/auth/apple-callback";
import {
  createAppleClientSecretSource,
  createAppleProviderOptions,
} from "@/api/lib/auth/apple-sign-in";
import { configuredAppleSignIn } from "@/api/lib/auth/apple-sign-in-env";
import { createAuthenticationAdapter } from "@/api/lib/auth/auth-adapter-transaction";
import { authCookiePolicy } from "@/api/lib/auth/auth-cookie-name";
import {
  AUTH_API_PATH,
  getAgentRedirectUri,
  getAuthEndpointUrl,
  getAuthIssuerUrl,
  OAUTH_UI_CONSENT_PATH,
  OAUTH_UI_LOGIN_PATH,
  OAUTH_UI_ORGANIZATION_PATH,
} from "@/api/lib/auth/auth-paths";
import {
  createAuthRefusalLogPlugin,
  markAuthRequestRoute,
} from "@/api/lib/auth/auth-request-observability";
import { createAutoConnectGrantExtension } from "@/api/lib/auth/auto-connect-grant";
import { createAutoConnectUserPlugin } from "@/api/lib/auth/auto-connect-user";
import {
  CLIENT_METADATA_VALIDATION_SCHEMA_PLUGIN,
  recordClientMetadataValidated,
  withStaleIfError,
} from "@/api/lib/auth/cimd-stale-if-error";
import { sendManageOtp } from "@/api/lib/auth/confirmation-email";
import type { StellaDatabaseHooks } from "@/api/lib/auth/database-hook-context";
import {
  checkConfiguredDemoAccountAccess,
  checkDemoAccountOperation,
  getDemoAccountConfig,
} from "@/api/lib/auth/demo-account";
import {
  createDemoAuthSessionGuard,
  createDemoSessionPolicy,
  requireDemoAccountAccess,
} from "@/api/lib/auth/demo-account-hooks";
import {
  createDemoSessionFilter,
  warnDemoAccountConfiguration,
} from "@/api/lib/auth/demo-account-policy";
import {
  EMAIL_OTP_ALLOWED_ATTEMPTS,
  EMAIL_OTP_LIFETIME_SECONDS,
  requireEmailOtpResetConfirmation,
} from "@/api/lib/auth/email-otp-reset-confirmation";
import { EMAIL_OTP_STORAGE } from "@/api/lib/auth/email-otp-storage";
import {
  handoffStepUpRefusal,
  requiresHandoffStepUpForAuthPath,
} from "@/api/lib/auth/handoff-step-up-policy";
import type { HandoffAccessMetadata } from "@/api/lib/auth/handoff-step-up-policy";
import { appSignInMethod } from "@/api/lib/auth/installation-sign-in";
import { AUTH_JWT_KEY_PAIR } from "@/api/lib/auth/jwt-signing-key";
import { lapsedGrantStillAdmitted } from "@/api/lib/auth/lapsed-grant-admission";
import { createLapsedSignInAnswerPlugin } from "@/api/lib/auth/lapsed-sign-in-answer";
import {
  type createWebHandoffService,
  webHandoffFailure,
} from "@/api/lib/auth/mcp-web-handoff";
import { createMcpWebHandoffPlugin } from "@/api/lib/auth/mcp-web-handoff-plugin";
import { getWebHandoffService } from "@/api/lib/auth/mcp-web-handoff-service";
import type {
  CredentialMemberAuthorizationLookup,
  MemberAuthorization,
  MemberAuthorizationLookup,
} from "@/api/lib/auth/member-authorization";
import type {
  MemberCaller,
  SessionMemberCaller,
  WorkspaceCaller,
} from "@/api/lib/auth/member-caller";
import { createMemberInvitationSectionsPlugin } from "@/api/lib/auth/member-invitation-sections";
import { grantsProfileRead } from "@/api/lib/auth/microsoft365/capabilities";
import { readProfilePhoto } from "@/api/lib/auth/microsoft365/profile-photo";
import { sendNewDeviceNotice } from "@/api/lib/auth/new-device-notice";
import { withConfiguredOAuthResources } from "@/api/lib/auth/oauth-configured-resources";
import {
  admitOAuthCode,
  admitStoredTokenCode,
  consentGrantForWrite,
  consentSessionLookup,
  createOAuthConsentAnswerPlugin,
} from "@/api/lib/auth/oauth-consent-answer";
import {
  createOAuthConsentInfoPlugin,
  findFirstPartyOAuthClient,
} from "@/api/lib/auth/oauth-consent-info";
import {
  AUTO_CONNECT_ISSUER_CLAIM,
  getOAuthGrantIdentityClaims,
} from "@/api/lib/auth/oauth-grant-identity";
import { withOwnClientDocuments } from "@/api/lib/auth/oauth-own-client-documents";
import {
  createStellaOAuthProvider,
  OAUTH_DISABLED_PATHS,
} from "@/api/lib/auth/oauth-registration-policy";
import { currentOrganizationCreationTransaction } from "@/api/lib/auth/organization-creation-transaction";
import {
  ENFORCED_GRANT_RULES,
  organizationGrantRules,
  refuseConsentUnlessOrganizationAdmits,
  refuseGrantUnlessOrganizationAdmits,
  TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
} from "@/api/lib/auth/organization-grant-guard";
import { requireOrganizationLogo } from "@/api/lib/auth/organization-logo-hooks";
import {
  completeMembershipEnd,
  refuseLastOwnerChange,
} from "@/api/lib/auth/organization-member-removal";
import { withBatchedOrganizationMemberships } from "@/api/lib/auth/organization-membership-adapter";
import {
  holdAcceptance,
  withAcceptance,
  withMembershipWrites,
} from "@/api/lib/auth/organization-membership-writes";
import type { MembershipWriteDependencies } from "@/api/lib/auth/organization-membership-writes";
import {
  recordAiClientRefusal,
  recordTwoFactorRefusal,
} from "@/api/lib/auth/organization-refusal-audit";
import {
  beforeOrganizationSlugCreation,
  beforeOrganizationSlugUpdate,
} from "@/api/lib/auth/organization-slug-hooks";
import {
  pageShowsAnotherMember,
  pageShowsAnotherUser,
  refusePageMember,
  requirePageMember,
} from "@/api/lib/auth/page-member";
import { resolveEmailAndPasswordOptions } from "@/api/lib/auth/password-sign-in-options";
import {
  professionalUseColumns,
  professionalUseStateOf,
  readCreationAcceptance,
  readUserProfessionalUse,
  recordOrganizationProfessionalUse,
  recordUserProfessionalUseAtCreation,
  requireUserCreationOrigin,
} from "@/api/lib/auth/professional-use";
import type { UserProfessionalUseState } from "@/api/lib/auth/professional-use";
import {
  admitOpenClient,
  authorizationClientId,
  REGISTRATION_RETENTION_SCHEMA_PLUGIN,
  requireAuthRetention,
  withAuthRetention,
} from "@/api/lib/auth/registration-adapter";
import { createAuthRequestBudgetHook } from "@/api/lib/auth/request-budget-hooks";
import {
  checkConfiguredReviewAccountAccess,
  checkReviewAccountOrganization,
  getReviewAccountConfig,
  isReviewAccountConfigured,
} from "@/api/lib/auth/review-account";
import {
  createReviewAccountDatabaseHooks,
  createReviewAccountPlugin,
  createReviewAccountUserPlugin,
  requireReviewAccountAccess,
  REVIEW_ACCOUNT_SIGN_IN_BUDGET,
} from "@/api/lib/auth/review-account-plugin";
import { REVIEW_ACCOUNT_OPERATION } from "@/api/lib/auth/review-account-policy";
import {
  createScimProvisioningPlugin,
  refuseScimEmailChangeOutsideOrganization,
  refuseScimUserOutsideVerifiedDomains,
} from "@/api/lib/auth/scim-provisioning";
import { scimRemovalAddressPlugin } from "@/api/lib/auth/scim-removal-address";
import { getServiceOAuthClaims } from "@/api/lib/auth/service-client";
import {
  carriesSessionCredential,
  skippableSessionCookieOf,
} from "@/api/lib/auth/session-credential";
import {
  findOtherSessionDevices,
  sessionSignInStore,
} from "@/api/lib/auth/session-history";
import {
  createSessionLifetime,
  decidePinnedSessionLifetime,
  SESSION_LIFETIME_FIELDS,
} from "@/api/lib/auth/session-lifetime";
import { createDatabaseSessionLifetimeStore } from "@/api/lib/auth/session-lifetime-store";
import {
  isSecondFactorAuthSessionPath,
  isSessionCreatingAuthPath,
} from "@/api/lib/auth/session-path-classification";
import {
  admitsOrganization,
  ORGANIZATION_SCOPE_REFUSAL,
  type SessionScope,
  sessionScope as storedSessionScope,
} from "@/api/lib/auth/session-scope";
import { createSessionSignInsPlugin } from "@/api/lib/auth/session-sign-ins-plugin";
import { createSessionTokenRedactionPlugin } from "@/api/lib/auth/session-token-redaction";
import {
  DISCONNECTED_SIGN_IN_MESSAGE,
  endSessionWithoutLinkedAccount,
  firstFactorRequirement,
  recordSecondFactorRequirement,
  sessionLinkedAccountRequirement,
} from "@/api/lib/auth/sign-in-account-provider";
import {
  createSignInCodeDeliveryPlugin,
  rememberSignInCodeSend,
  type SignInCodeAudience,
} from "@/api/lib/auth/sign-in-code-delivery";
import { getSignInCodeDeliveryStore } from "@/api/lib/auth/sign-in-code-delivery-store";
import { scimCredentialHashSecret } from "@/api/lib/auth/signing-keys";
import {
  createMicrosoftProfileMapper,
  createSocialIdentityValidation,
  SOCIAL_ACCOUNT_LINKING_OPTIONS,
} from "@/api/lib/auth/social-identity-policy";
import { createSocialLinkHintPlugin } from "@/api/lib/auth/social-link-hint";
import {
  classifySocialCallback,
  completesSocialCallback,
  socialCallbackErrorUrl,
  socialSignInProvider,
} from "@/api/lib/auth/social-sign-in-outcome";
import { socialTokenExchangePlugin } from "@/api/lib/auth/social-token-exchange";
import { readCurrentLiveSseSessions } from "@/api/lib/auth/sse-session-liveness-reader";
import {
  createSsoOrganizationGuardPlugin,
  refuseConsentUnlessSsoAdmits,
  refuseSignedAccessTokenUnlessSsoAdmits,
  refuseTokenUnlessSsoAdmits,
  rememberOrganizationSession,
} from "@/api/lib/auth/sso-organization-guard";
import {
  createSsoSignInPlugin,
  SSO_ACCOUNT_FIELDS,
  SSO_COOKIE_OVERRIDES,
  SSO_SESSION_FIELDS,
  ssoAccountCreateFields,
  ssoAccountUpdateFields,
  ssoSessionProvenance,
  ssoUserCreateFields,
} from "@/api/lib/auth/sso-sign-in";
import { requireStoredSession } from "@/api/lib/auth/stored-session-guard";
import type { SessionLookup } from "@/api/lib/auth/stored-session-guard";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { withoutTrustedDeviceBypass } from "@/api/lib/auth/two-factor-trusted-device";
import { unlinkAccountWithConfirmation } from "@/api/lib/auth/unlink-account-runtime";
import { AUTH_USER_ADDITIONAL_FIELDS } from "@/api/lib/auth/user-additional-fields";
import { validateUserLocale } from "@/api/lib/auth/user-locale";
import { createUserProjectionUpdateHook } from "@/api/lib/auth/user-projection-updates";
import { readViewerLocation } from "@/api/lib/auth/viewer-location";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  consumeDesktopLinkGrant,
  createDesktopLinkGrant,
} from "@/api/lib/business-registries/desktop/link-grant-store";
import type {
  ConsumeDesktopLinkGrantOptions,
  CreateDesktopLinkGrantOptions,
} from "@/api/lib/business-registries/desktop/link-grant-store";
import { caseLawVisibilityRevisionProjection } from "@/api/lib/case-law/visibility-revision";
import { AUTH_CLIENT_ADDRESS_HEADER } from "@/api/lib/client-ip";
import {
  TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE,
  type TwoFactorManagePath,
  verifyConfirmationOtp,
} from "@/api/lib/confirmation-otp";
import { instrumentQueryOrigins } from "@/api/lib/db-query-counter";
import {
  findAccountByAddress,
  findSignInAccountByEmail,
  hasAccountForProvider,
  hasCredentialAccount,
  readAccountAccess,
} from "@/api/lib/db/account-row";
import {
  lockMemberBillingAccessRows,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  aiClientAccessColumn,
  aiClientAccessOf,
  aiClientRefuses,
} from "@/api/lib/db/ai-client-access";
import {
  resolveWorkspaceMemberAccess,
  resolveWorkspaceMemberAuthority,
} from "@/api/lib/db/member-authority";
import { memberSessionCondition } from "@/api/lib/db/member-session";
import type { OrganizationRefusal } from "@/api/lib/db/organization-refusal-audit";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  hasRecentAdministratorSignIn,
  liveSessionPredicate,
} from "@/api/lib/db/session-liveness";
import {
  sessionScopeAllowsOrganization,
  sessionScopeColumns,
  SSO_ACCESS_STATUS,
  ssoAccessColumn,
  ssoAccessOf,
  ssoAdmitsSession,
} from "@/api/lib/db/sso-access";
import {
  twoFactorAccessColumn,
  twoFactorAccessOf,
  twoFactorAdmitsSession,
  twoFactorRefuses,
} from "@/api/lib/db/two-factor-access";
import type { TwoFactorAccess } from "@/api/lib/db/two-factor-access";
import { getDemoAccountOtpOverride } from "@/api/lib/demo-account-otp";
import { endRunsWithoutAccessSoon } from "@/api/lib/desktop-runner/access-ended";
import { DEV_INSPECTOR_ORIGINS, frontendOrigins } from "@/api/lib/dev-origins";
import { stashDevOtp } from "@/api/lib/dev-otp-store";
import { ensureDefaultDocumentTypes } from "@/api/lib/document-types/defaults";
import {
  isTransactionalEmailConfigured,
  sendAccountSecurityAlertEmail,
  sendNewDeviceLoginEmail,
  sendOrganizationInvitation,
  sendOTPEmail,
} from "@/api/lib/email/email";
import {
  type NormalizedEmail,
  normalizeEmail,
} from "@/api/lib/email/normalized-email";
import {
  securityEmailKindForAlert,
  securityEmailOutcomeFromSend,
} from "@/api/lib/email/security-email-log";
import { handoffCommittedEntityDeletionCleanupBatch } from "@/api/lib/entity-deletion-cleanup-handoff";
import { enqueueEntityDeletionCleanup } from "@/api/lib/entity-deletion-cleanup-queue";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  buildFeatureAccessSnapshot,
  featureAccessReadPlan,
} from "@/api/lib/feature-access/snapshot";
import {
  AUTH_RATE_LIMITS,
  EMAIL_OTP_MIN_RESPONSE_DURATION_MS,
} from "@/api/lib/limits";
import { extractLangFromRequest } from "@/api/lib/locale";
import { revokeOrganizationTokens } from "@/api/lib/mcp-upstream/organization-token-revocation";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { isMemberRole } from "@/api/lib/member-roles";
import type { MemberRole } from "@/api/lib/member-roles";
import { mapMembershipInvariantError } from "@/api/lib/membership-role-invariants";
import {
  recordOAuthGrantingSession,
  writeAnsweredOAuthGrant,
} from "@/api/lib/oauth-connections";
import { resolveLoopbackClientRegistrationOverride } from "@/api/lib/oauth-loopback-registration";
import {
  getAllowedClientResourceIdentifiers,
  getBetterAuthOAuthResources,
  getDefaultClientResourceIdentifiers,
  getOwnNativeClientResources,
  isApiResourceClient,
  isMobileAppClient,
} from "@/api/lib/oauth-resource-policy";
import {
  bridgeOauthUiInteraction,
  OAUTH_UI_PROVIDER_PARAM,
  parseOauthLoginProvider,
  shouldBridgeOauthUiPath,
} from "@/api/lib/oauth-ui-fragment";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  enrichRequestContext,
  getRequestContext,
  sealedRequestClientAddress,
} from "@/api/lib/observability/request-context";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import { createOrganizationLifecycleHooks } from "@/api/lib/organization-lifecycle-hooks";
import type { NewMembership } from "@/api/lib/organization-lifecycle-hooks";
import {
  completeOrganizationDeletion,
  OrganizationStorageTeardownBoundError,
} from "@/api/lib/organization-storage-teardown";
import {
  hasManagementPermission,
  sessionMemberRole as memberSessionAuthority,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import {
  AUTH_FRAMEWORK_BUDGET_RULES,
  observeFrameworkAuthStorage,
} from "@/api/lib/rate-limit/auth-framework-budget";
import {
  AUTH_REQUEST_IP_RULE_OVERRIDES,
  type AuthRequestBudgetFrameworkApi,
} from "@/api/lib/rate-limit/auth-request-budget";
import { createAuthRateLimitStorage } from "@/api/lib/rate-limit/auth-storage";
import type { RateLimitContext } from "@/api/lib/rate-limit/contracts";
import {
  createAccountAttemptBudget,
  createOtpAccountLimitPlugin,
  createOtpSendLimitPlugin,
} from "@/api/lib/rate-limit/otp-account-budget";
import { RedisRateLimitContext } from "@/api/lib/rate-limit/redis-context";
import { memoizePerRequest } from "@/api/lib/request-memo";
import { broadcastOrganizationResourceSetUpdated } from "@/api/lib/resource-realtime";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  parseAuthProviderId,
} from "@/api/lib/safe-id-boundaries";
import { typedPgArray } from "@/api/lib/search/sql";
import {
  assertSelfhostBootstrapSignUp,
  assertSelfhostEmailOtpAllowed,
  isSelfhostLocalPasswordAuthEnabled,
  shouldHandleSelfhostBootstrapPath,
} from "@/api/lib/selfhost-auth";
import {
  evaluateNewAccountOtpPolicy,
  isDisposableEmailAddress,
} from "@/api/lib/signup-abuse";
import type { SseStreamBinding, UserConnectionAudience } from "@/api/lib/sse";
import { createSyntheticPrincipalAuthHooks } from "@/api/lib/synthetic-principal/auth-hooks";
import {
  isSyntheticPrincipal,
  isSyntheticSessionPrincipal,
} from "@/api/lib/synthetic-principal/constants";
import {
  checkSyntheticPrincipalAccess,
  syntheticPrincipalAuthConfig,
} from "@/api/lib/synthetic-principal/policy";
import {
  authorizeSyntheticSession,
  readSyntheticSessionAuthority,
} from "@/api/lib/synthetic-principal/session-authority";
import { includes, isRecord } from "@/api/lib/type-guards";
import {
  checkMemberAdmission,
  MEMBER_CAPACITY_REACHED_ERROR_CODE,
} from "@/api/lib/usage/member-capacity";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { recordNewOrganizationAccessStateOnOwner } from "@/api/lib/usage/organization-access-state-owner";
import {
  hasRenewingHostedSubscription,
  ORGANIZATION_DELETION_REFUSAL_CODE,
} from "@/api/lib/usage/renewing-hosted-subscription";
import { normalizeUserShortcutsField } from "@/api/lib/user-shortcuts";
import {
  memberReachesMatterSql,
  readAuthorizedWorkspaces,
} from "@/api/lib/workspaces/authorized-workspace-ids";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import {
  getMcpResourceUrl,
  MCP_ALL_RESOURCE_SCOPES,
  MCP_MEMBER_ID_CLAIM,
  MCP_OAUTH_SCOPES,
} from "@/api/mcp/constants";
import { isLocalDevOpen, runtimeMode } from "@/api/runtime-mode";

export { resolveWorkspaceMemberAccess, resolveWorkspaceMemberAuthority };

const authoritativeSessionReader = {
  getAuthoritativeSessionFromCtx: resolveAuthoritativeSessionFromCtx,
};
const { getAuthoritativeSessionFromCtx } = isLocalDevOpen()
  ? instrumentQueryOrigins(authoritativeSessionReader)
  : authoritativeSessionReader;

/** Authenticated handlers receive a bounded session reader. */
export const ownerSyntheticSessionAuthorityReader =
  bindOwnerSyntheticSessionAuthorityReader(readSyntheticSessionAuthority);

/** Refresh token lifetime in seconds (30 days). */
const REFRESH_TOKEN_EXPIRES_IN = 30 * 24 * 60 * 60;
// A lost rotation response can be replayed idempotently within this window.
const REFRESH_TOKEN_REUSE_INTERVAL = 30;

const SEND_VERIFICATION_OTP_PATH = "/email-otp/send-verification-otp";
const PREFERRED_NAME_MAX_LENGTH = 120;
const WORD_EDIT_SHORTCUT_MAX_LENGTH = 16;

/**
 * Email code flows outside sign-in: confirming an address and resetting a
 * password. Only self-hosted local password accounts use them; everywhere
 * else an address is confirmed by signing in with a code.
 */
export const LOCAL_PASSWORD_EMAIL_OTP_PATHS = [
  "/email-otp/verify-email",
  "/email-otp/request-password-reset",
  "/forget-password/email-otp",
  "/email-otp/reset-password",
] as const;

export const createSocialProvider = <T extends object>(provider: T) => ({
  ...provider,
  disableIdTokenSignIn: true,
});

type SocialProviderSettings = {
  googleClientId: string | undefined;
  googleClientSecret: string | undefined;
  microsoftClientId: string | undefined;
  microsoftClientSecret: string | undefined;
  microsoftTenantId: string | undefined;
  apple: AppleSignIn;
};

export const createSocialProviders = (settings: SocialProviderSettings) => ({
  ...(settings.googleClientId && settings.googleClientSecret
    ? {
        google: createSocialProvider({
          clientId: settings.googleClientId,
          clientSecret: settings.googleClientSecret,
        }),
      }
    : {}),
  ...(settings.microsoftClientId &&
  settings.microsoftClientSecret &&
  settings.microsoftTenantId
    ? {
        microsoft: createSocialProvider({
          clientId: settings.microsoftClientId,
          clientSecret: settings.microsoftClientSecret,
          tenantId: settings.microsoftTenantId,
          mapProfileToUser: createMicrosoftProfileMapper(
            settings.microsoftTenantId,
          ),
        }),
      }
    : {}),
  // Not through `createSocialProvider`: its spread would freeze the client
  // secret the options' getter mints and renews.
  ...(settings.apple.type === "enabled"
    ? {
        apple: createAppleProviderOptions(
          settings.apple,
          createAppleClientSecretSource(settings.apple),
        ),
      }
    : {}),
});

type SignInEmailOtpBody = {
  email: string;
  type: "sign-in";
};

const isSignInEmailOtpBody = (body: unknown): body is SignInEmailOtpBody => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return false;
  }
  return (
    "type" in body &&
    body.type === "sign-in" &&
    "email" in body &&
    typeof body.email === "string"
  );
};

export const NEW_ACCOUNT_OTP_RATE_LIMIT_MODE = {
  bypassed: "bypassed",
  enforced: "enforced",
} as const;

type NewAccountOtpRateLimitMode =
  (typeof NEW_ACCOUNT_OTP_RATE_LIMIT_MODE)[keyof typeof NEW_ACCOUNT_OTP_RATE_LIMIT_MODE];

const NEW_ACCOUNT_EMAIL_OTP_ACTION = {
  continue: "continue",
  suppressOtp: "suppress_otp",
} as const;

type NewAccountEmailOtpAction =
  | {
      type: typeof NEW_ACCOUNT_EMAIL_OTP_ACTION.continue;
      /** Whether the same request for an address without an account sends too. */
      audience: SignInCodeAudience;
      lang: UiLocale;
    }
  | { type: typeof NEW_ACCOUNT_EMAIL_OTP_ACTION.suppressOtp };

type EmailOtpResponseScheduleOptions = {
  detach?: (operation: Promise<void>) => void;
  responseDelayMs: number;
  runRequest: () => Promise<void>;
  wait?: (durationMs: number) => Promise<void>;
};

export const runEmailOtpRequestOnResponseSchedule = async ({
  detach = (operation) =>
    detached(async () => operation, "auth.email-otp-delivery"),
  responseDelayMs,
  runRequest,
  wait = Bun.sleep,
}: EmailOtpResponseScheduleOptions): Promise<void> => {
  if (responseDelayMs <= 0) {
    await runRequest();
    return;
  }

  detach(Promise.resolve().then(runRequest));
  await wait(responseDelayMs);
};

type EmailOtpMinimumResponseDurationOptions = {
  path: string | undefined;
  runtimeMode: RuntimeMode;
  type: string;
};

export const getEmailOtpMinimumResponseDuration = ({
  path,
  runtimeMode: mode,
  type,
}: EmailOtpMinimumResponseDurationOptions): number =>
  mode.mode !== RUNTIME_MODE.open &&
  path === SEND_VERIFICATION_OTP_PATH &&
  type === "sign-in"
    ? EMAIL_OTP_MIN_RESPONSE_DURATION_MS
    : 0;

type NewAccountEmailOtpPolicyOptions = {
  findAccount?: (
    email: NormalizedEmail,
  ) => Promise<{ locale: string | null } | undefined>;
  rateLimitMode?: NewAccountOtpRateLimitMode;
  rateLimitContext?: Pick<RateLimitContext, "increment">;
};

export const checkNewAccountEmailAllowedForCreation = (
  email: string,
): Result<void, APIError> => {
  if (!isDisposableEmailAddress(email)) {
    return Result.ok(undefined);
  }

  return Result.err(
    new APIError("BAD_REQUEST", {
      code: "DISPOSABLE_EMAIL_NOT_ALLOWED",
      message:
        "Temporary email addresses are not allowed. Use a permanent email address.",
    }),
  );
};

export const getNewAccountEmailOtpAction = async (
  ctx: {
    body?: unknown;
    path: string;
    request?: Request | undefined;
  },
  {
    findAccount = findSignInAccountByEmail,
    rateLimitMode = env.E2E_DISABLE_AUTH_RATE_LIMIT
      ? NEW_ACCOUNT_OTP_RATE_LIMIT_MODE.bypassed
      : NEW_ACCOUNT_OTP_RATE_LIMIT_MODE.enforced,
    rateLimitContext,
  }: NewAccountEmailOtpPolicyOptions = {},
): Promise<NewAccountEmailOtpAction> => {
  let lang = extractLangFromRequest(ctx.request);
  if (
    ctx.path !== SEND_VERIFICATION_OTP_PATH ||
    !isSignInEmailOtpBody(ctx.body)
  ) {
    return {
      type: NEW_ACCOUNT_EMAIL_OTP_ACTION.continue,
      audience: "any_address",
      lang,
    };
  }

  // Keep the lookup after the policy counters and inside the scheduled
  // delivery. The language never enters the public response.
  const accountExists = async (email: NormalizedEmail) => {
    const account = await findAccount(email);
    const locale = account?.locale;
    if (isUiLocale(locale)) {
      lang = locale;
    }
    return account !== undefined;
  };
  if (rateLimitMode === NEW_ACCOUNT_OTP_RATE_LIMIT_MODE.bypassed) {
    await accountExists(normalizeEmail(ctx.body.email));
    return {
      type: NEW_ACCOUNT_EMAIL_OTP_ACTION.continue,
      audience: "any_address",
      lang,
    };
  }

  const clientIp = ctx.request
    ? (getRequestContext()?.signupRateLimitIp ?? null)
    : null;
  const result = await evaluateNewAccountOtpPolicy({
    accountExists,
    clientIp,
    ...(rateLimitContext ? { context: rateLimitContext } : {}),
    email: ctx.body.email,
  });

  switch (result.status) {
    case "allowed":
      return {
        type: NEW_ACCOUNT_EMAIL_OTP_ACTION.continue,
        lang,
        audience:
          result.reason === "existing_account" &&
          result.newAccounts === "rate_limited"
            ? "accounts_only"
            : "any_address",
      };
    case "rejected":
      // Keep the OTP-request response identical for existing and new accounts.
      // The user.create hook rejects the disposable address only after Better
      // Auth has verified the OTP and is about to create an account.
      return {
        type: NEW_ACCOUNT_EMAIL_OTP_ACTION.continue,
        lang,
        audience: "any_address",
      };
    case "rate_limited":
      return { type: NEW_ACCOUNT_EMAIL_OTP_ACTION.suppressOtp };
    default:
      result satisfies never;
      return panic(`Unhandled result: ${String(result)}`);
  }
};

const isSocialSignInCallbackPath = (path: string | undefined): boolean =>
  path?.startsWith("/callback/") ?? false;

const isStellaTwoFactorSignInGatePath = (path: string | undefined): boolean =>
  isSecondFactorAuthSessionPath(path);

export { isSessionCreatingAuthPath };

/**
 * Frontend route that presents the second-factor challenge (mirrors the path
 * the email-OTP sign-in step navigates to on `twoFactorRedirect`). Its search
 * schema defaults `redirectTo`, so no query string is required here.
 */
const TWO_FACTOR_CHALLENGE_PATH = "/auth/two-factor";

/**
 * Frontend route that lists the account's signed-in devices. The new-device
 * notice links to it with `review` naming the reported session, which opens
 * the page at that sign-in's review.
 */
const ACTIVE_SESSIONS_FRONTEND_PATH = "/settings/account/security";
const SIGN_IN_REVIEW_SEARCH_PARAM = "review";

const signInReviewUrl = (sessionId: string): string => {
  const url = new URL(ACTIVE_SESSIONS_FRONTEND_PATH, env.FRONTEND_URL);
  url.searchParams.set(SIGN_IN_REVIEW_SEARCH_PARAM, sessionId);
  return url.toString();
};

const accountSecuritySettingsUrl = (): string =>
  new URL(ACTIVE_SESSIONS_FRONTEND_PATH, env.FRONTEND_URL).toString();

const NATIVE_APP_ROUTE_CLOSED = failureSink({
  event: "auth.native_app_route_closed",
  expected: [],
});

const ACCOUNT_SECURITY_ALERT_FAILED = failureSink({
  event: "email.account_security_alert.failed",
  expected: [],
});

const sendAccountSecurityAlertNow = async ({
  userId,
  email,
  event,
  request,
}: {
  userId: SafeId<"user">;
  email: string;
  event: NonNullable<ReturnType<typeof twoFactorCompletionAlertEvent>>;
  request?: Request | undefined;
}): Promise<void> => {
  const lang = extractLangFromRequest(request);
  const time = getNewDeviceLoginDateTimeFormat(lang).format(new Date());
  const delivered = await Result.tryPromise({
    try: async () =>
      await sendAccountSecurityAlertEmail({
        email,
        event,
        time,
        securityUrl: accountSecuritySettingsUrl(),
        lang,
      }),
    catch: (error) => error,
  });
  const kind = securityEmailKindForAlert(event);
  if (Result.isError(delivered)) {
    observeFailure(delivered.error, { sink: ACCOUNT_SECURITY_ALERT_FAILED });
    await recordSecurityEmailDispatch({
      userId,
      kind,
      outcome: "failed",
    });
    return;
  }
  const { outcome, providerMessageId } = securityEmailOutcomeFromSend(
    delivered.value,
  );
  await recordSecurityEmailDispatch({
    userId,
    kind,
    outcome,
    providerMessageId,
  });
};

/**
 * True when a sign-in endpoint's response body is the two-factor plugin's
 * "challenge pending" marker (`{ twoFactorRedirect: true }`). Narrowed
 * structurally because the marker is injected by the plugin's after-hook and
 * is not part of any endpoint's declared response type.
 */
export const isTwoFactorRedirectResponse = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "twoFactorRedirect" in value &&
  value.twoFactorRedirect === true;

/**
 * Every HTTP endpoint the two-factor plugin registers, by how it uses the
 * caller's session. Each one resolves that session from storage, never from
 * Better Auth's signed cookie snapshot, which trades a short revocation delay
 * for ordinary-request performance (see `resolveAuthoritativeSessionForSensitiveAuthPath`).
 *
 * - `manage`: exposes or replaces second-factor material. The plugin itself
 *   only requires an active session (node_modules/better-auth/dist/plugins/two-factor/index.mjs
 *   and its totp/backup-codes sub-plugins), so Stella also requires a live
 *   session plus a fresh email verification code (see `requireTwoFactorManageOtp`),
 *   mirroring the delete-account flow, so a session cookie alone can neither
 *   remove 2FA, rotate the secret, read back the TOTP secret nor mint backup codes.
 * - `challenge`: completes a sign-in challenge from its challenge cookie, or,
 *   with a live session, finishes enrollment or consumes a backup code.
 *
 * A registry test enumerates the registered plugin, so a new endpoint fails
 * until it is classified here.
 */
export const TWO_FACTOR_SESSION_PATHS = {
  "/two-factor/enable": "manage",
  "/two-factor/disable": "manage",
  "/two-factor/get-totp-uri": "manage",
  "/two-factor/generate-backup-codes": "manage",
  "/two-factor/verify-totp": "challenge",
  "/two-factor/verify-otp": "challenge",
  "/two-factor/verify-backup-code": "challenge",
  "/two-factor/send-otp": "challenge",
} as const satisfies Record<`/two-factor/${string}`, "manage" | "challenge">;

/**
 * Every HTTP endpoint registered by the OAuth provider, classified by whether
 * it reads the caller's browser session. The registry test deliberately also
 * includes server-only endpoints: an upstream endpoint cannot start trusting
 * a browser session without an explicit decision here.
 */
export const OAUTH_PROVIDER_SESSION_PATHS = {
  "/.well-known/oauth-authorization-server": "no-browser-session",
  "/.well-known/openid-configuration": "no-browser-session",
  "/admin/oauth2/create-client": "no-browser-session",
  "/admin/oauth2/resources": "no-browser-session",
  "/admin/oauth2/resources/:identifier": "no-browser-session",
  "/admin/oauth2/resources/:identifier/clients/:client_id":
    "no-browser-session",
  "/admin/oauth2/update-client": "no-browser-session",
  "/oauth2/authorize": "browser-session",
  "/oauth2/client/rotate-keys": "browser-session",
  "/oauth2/client/rotate-secret": "browser-session",
  "/oauth2/consent": "browser-session",
  "/oauth2/continue": "browser-session",
  "/oauth2/create-client": "browser-session",
  "/oauth2/delete-client": "browser-session",
  "/oauth2/delete-consent": "browser-session",
  "/oauth2/end-session": "browser-session",
  "/oauth2/end-session/confirm": "browser-session",
  "/oauth2/get-client": "browser-session",
  "/oauth2/get-clients": "browser-session",
  "/oauth2/get-consent": "browser-session",
  "/oauth2/get-consents": "browser-session",
  "/oauth2/introspect": "no-browser-session",
  "/oauth2/public-client": "browser-session",
  "/oauth2/public-client-prelogin": "no-browser-session",
  "/oauth2/register": "browser-session",
  "/oauth2/revoke": "no-browser-session",
  "/oauth2/token": "no-browser-session",
  "/oauth2/update-client": "browser-session",
  "/oauth2/update-consent": "browser-session",
  "/oauth2/userinfo": "no-browser-session",
} as const satisfies Record<
  `/${".well-known" | "admin/oauth2" | "oauth2"}/${string}`,
  "browser-session" | "no-browser-session"
>;

const isTwoFactorSessionPath = (
  path: string,
): path is keyof typeof TWO_FACTOR_SESSION_PATHS =>
  Object.hasOwn(TWO_FACTOR_SESSION_PATHS, path);

export const TWO_FACTOR_MANAGE_PATHS: ReadonlySet<string> = new Set(
  Object.entries(TWO_FACTOR_SESSION_PATHS)
    .filter(([, use]) => use === "manage")
    .map(([path]) => path),
);

/**
 * These endpoints mint durable OAuth credentials, read or change the account's
 * second factor, or renew the signed cookie snapshot. They must never go by
 * that snapshot. Resolve their session from storage instead.
 */
export const AUTHORITATIVE_SESSION_PATHS: ReadonlySet<string> = new Set([
  ...Object.keys(TWO_FACTOR_SESSION_PATHS),
  ...Object.entries(OAUTH_PROVIDER_SESSION_PATHS).flatMap(([path, use]) =>
    use === "browser-session" ? [path] : [],
  ),
  "/email-otp/verify-email",
]);
const SIX_DIGIT_OTP_PATTERN = /^\d{6}$/u;

export const isSixDigitOtpBody = (body: unknown): body is { otp: string } =>
  typeof body === "object" &&
  body !== null &&
  "otp" in body &&
  typeof body.otp === "string" &&
  SIX_DIGIT_OTP_PATTERN.test(body.otp);

type TwoFactorManageSession = Awaited<ReturnType<typeof getSessionFromCtx>>;

type RequireTwoFactorManageOtpArgs = {
  path: TwoFactorManagePath;
  body: unknown;
  session: TwoFactorManageSession;
};

const isTwoFactorManagePath = (path: string): path is TwoFactorManagePath =>
  Object.hasOwn(TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE, path);

type SensitiveAuthPathContext = {
  body?: unknown;
  context?:
    | {
        authCookies?:
          | {
              sessionData: { name: string };
              sessionToken: { name: string };
            }
          | undefined;
      }
    | undefined;
  headers?: Headers | undefined;
  path?: string | undefined;
  query?: Record<string, unknown> | undefined;
  request?: Request | undefined;
};
type AuthoritativeSessionPathContext = SensitiveAuthPathContext & {
  path: string;
};
/** A `before` hook result whose context Better Auth merges into the endpoint's. */
type StorageSessionHookResult = {
  context: { query: Record<string, unknown> };
};

const removeSessionCookies = (ctx: SensitiveAuthPathContext): void => {
  const headers = ctx.headers;
  const authCookies = ctx.context?.authCookies;
  if (!headers || !authCookies) {
    panic("Authoritative-session hook is missing the auth cookie context");
  }
  const sessionCookieNames = new Set([
    authCookies.sessionToken.name,
    authCookies.sessionData.name,
  ]);
  // Better Auth splits a large session-data cookie into `<name>.<index>`
  // chunks and reassembles them on read, so the chunks go too.
  const sessionDataChunkPrefix = `${authCookies.sessionData.name}.`;
  const isSessionDataChunk = (name: string): boolean =>
    name.startsWith(sessionDataChunkPrefix) &&
    /^\d+$/u.test(name.slice(sessionDataChunkPrefix.length));
  const remainingCookies = (headers.get("cookie") ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => {
      const separator = cookie.indexOf("=");
      const name = separator === -1 ? cookie : cookie.slice(0, separator);
      return !sessionCookieNames.has(name) && !isSessionDataChunk(name);
    });
  if (remainingCookies.length === 0) {
    headers.delete("cookie");
    return;
  }
  headers.set("cookie", remainingCookies.join("; "));
};

/**
 * Better Auth rejects a request from a `before` hook by the APIError it
 * throws.
 */
const valueOrThrow = <T>(result: Result<T, APIError>): T => {
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

/**
 * Establish database-backed session state before a sensitive plugin endpoint
 * runs. Better Auth's endpoint middleware reuses a resolved session from this
 * context, so neither the OAuth authorization-code flow, two-factor rotation
 * nor the renewal of the signed cookie-cache snapshot goes by that snapshot.
 *
 * A session absent from storage leaves that context empty, and the endpoint
 * middleware would then read the cookie snapshot again. A two-factor endpoint
 * therefore also gets `disableCookieCache` in its query, which Better Auth's
 * session read honours, so the endpoint sees the same absent session. The
 * returned hook result carries that query; `undefined` means the request
 * continues unchanged.
 */
export const resolveAuthoritativeSessionForSensitiveAuthPath = async <
  TContext extends SensitiveAuthPathContext,
>({
  ctx,
  resolveSession,
}: {
  ctx: TContext;
  resolveSession: (
    ctx: TContext & AuthoritativeSessionPathContext,
  ) => Promise<TwoFactorManageSession>;
}): Promise<Result<StorageSessionHookResult | undefined, APIError>> => {
  const path = ctx.path;
  if (path === undefined || !AUTHORITATIVE_SESSION_PATHS.has(path)) {
    return Result.ok(undefined);
  }
  if (!isTwoFactorSessionPath(path)) {
    // HTTP requests and server-side `auth.api.*` calls alike: whenever the
    // call carries cookies, the endpoint could read the cookie snapshot, so
    // resolve the session from storage. A call without cookies has no
    // snapshot to fall back to.
    if ((ctx.headers?.get("cookie") ?? "") !== "") {
      const session = await resolveSession({ ...ctx, path });
      if (!session) {
        // OAuth authorization queries are signed and survive the login
        // redirect, so pin the absent result by removing only Better Auth's
        // session cookies from the headers the endpoint's middleware reads.
        // An endpoint that renews the snapshot then finds none to renew.
        removeSessionCookies(ctx);
      }
    }
    return Result.ok(undefined);
  }
  if (ctx.request === undefined) {
    panic("Authoritative-session hook ran outside HTTP dispatch");
  }
  const session = await resolveSession({ ...ctx, path });
  const storageSession: StorageSessionHookResult = {
    context: { query: { ...ctx.query, disableCookieCache: true } },
  };
  if (!isTwoFactorManagePath(path)) {
    return Result.ok(storageSession);
  }
  const gate = await requireTwoFactorManageOtp({
    path,
    body: ctx.body,
    session,
  });
  return gate.map(() => storageSession);
};

/**
 * Requires a live session and a fresh, single-use email verification code
 * before letting any path in `TWO_FACTOR_MANAGE_PATHS` proceed, so a session
 * cookie alone can neither enroll a second factor, disable it, rotate the TOTP
 * secret via re-enable, read back the current TOTP secret, nor mint fresh
 * backup codes. Enrollment is gated like every other transition: binding an
 * authenticator decides who can pass the challenge from then on.
 *
 * Receives the session resolved from storage (this runs in the global
 * `before` hook, ahead of each endpoint's own session middleware) and refuses
 * a request whose session storage no longer holds, such as a revoked one.
 *
 * One deployment shape uses the account password instead: transactional email
 * is optional, so a credential account on an instance without a transport
 * cannot receive a manage code. Passwordless accounts have no independent
 * step-up in that shape and must fail closed instead of authorizing enrollment
 * from the active session alone. An account that already carries a second
 * factor still needs the code for every transition, on every deployment.
 */
const requireTwoFactorManageOtp = async ({
  path,
  body,
  session,
}: RequireTwoFactorManageOtpArgs): Promise<Result<void, APIError>> => {
  if (!session) {
    return Result.err(
      new APIError("UNAUTHORIZED", {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
      }),
    );
  }

  if (
    session.user["twoFactorEnabled"] !== true &&
    !isTransactionalEmailConfigured()
  ) {
    if (await hasCredentialAccount(toSafeId<"user">(session.user.id))) {
      return Result.ok(undefined);
    }
    return Result.err(
      new APIError("FORBIDDEN", {
        message:
          "Two-factor enrollment requires transactional email or a password account",
      }),
    );
  }

  if (!isSixDigitOtpBody(body)) {
    return Result.err(
      new APIError("BAD_REQUEST", {
        message:
          "Verification code required to change two-factor authentication settings",
      }),
    );
  }

  const verifyResult = await verifyConfirmationOtp({
    purpose: TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE[path],
    email: session.user.email,
    code: body.otp,
  });

  if (Result.isOk(verifyResult)) {
    return Result.ok(undefined);
  }
  // Only wrong/expired codes are a client error. An infrastructure failure
  // (e.g. the database is down) surfaces as a 500 from verifyConfirmationOtp;
  // preserve that so it is not misreported to the user as an invalid code.
  if (verifyResult.error.status >= 500) {
    return Result.err(
      new APIError("INTERNAL_SERVER_ERROR", {
        message: "Could not verify the two-factor settings change",
      }),
    );
  }
  return Result.err(
    new APIError("BAD_REQUEST", {
      message: "Invalid verification code",
    }),
  );
};

/** TOTP issuer label shown in authenticator apps (e.g. "Stella (user@example.com)"). */
const TWO_FACTOR_ISSUER = "Stella";
const MEMBERSHIP_UPDATE_FAILED = failureSink({
  event: "auth.membership_update_failed",
  expected: [],
});
const MEMBERSHIP_REMOVAL_FAILED = failureSink({
  event: "auth.membership_removal_failed",
  expected: [],
});
const EMAIL_OTP_ACCESS_RESET_REVOCATION_FAILED = failureSink({
  event: "auth.email_otp_access_reset_revocation_failed",
  expected: [],
});

/**
 * Ends the access an account held before its address was confirmed, whatever
 * endpoint writes the confirmation: before the write, and before any session
 * the confirming sign-in creates. Better Auth's email code sign-in has already
 * removed the linked providers and sessions by then. The account is found
 * however its stored address is cased. A failure aborts the confirmation.
 */
const revokeUnprovenCredentials = async (
  proof: AddressProof,
): Promise<void> => {
  const found = await findAccountByAddress(proof.email);
  if (found === undefined || found.emailVerified) {
    return;
  }
  const revoked = await Result.tryPromise(
    async () => await revokeCredentialsForAccessReset(found.id, proof),
  );
  if (Result.isError(revoked)) {
    observeFailure(revoked.error, {
      sink: EMAIL_OTP_ACCESS_RESET_REVOCATION_FAILED,
      ctx: { source: `address-proof:${proof.type}` },
    });
    throw new APIError("INTERNAL_SERVER_ERROR", {
      message: "Could not reset account access.",
    });
  }
};
const SIGN_IN_METHOD_CONFIRMATION_FAILED = failureSink({
  event: "auth.sign_in_method_confirmation_failed",
  expected: [],
});

const sessionPolicy = webSessionPolicy(env);

/** How old the fields of a signed session snapshot may be. */
export const SESSION_COOKIE_CACHE_MAX_AGE_SECONDS = sessionPolicy.cacheMaxAge;

const { cookiePrefix, useSecureCookies } = authCookiePolicy();

/**
 * Keeps `user.name` from ever persisting as an empty string.
 *
 * Email-OTP and some social providers leave `name` blank, and the column's
 * `notNull` constraint still admits `""`, which renders as a nameless
 * identity everywhere the user is shown. Blank input resolves to the email
 * local-part instead.
 *
 * On update the payload carries only the changed fields, so `email` is
 * usually absent and no fallback can be derived. There the blank `name` is
 * dropped from the payload rather than written, leaving the stored value
 * intact: no caller has a legitimate reason to clear a display name, and
 * silently keeping the old one cannot break a provider-driven profile sync
 * the way rejecting the write would.
 */
export const ensureDisplayName = <T extends Record<string, unknown>>(
  user: T,
) => {
  const name = typeof user["name"] === "string" ? user["name"].trim() : "";
  if (name.length > 0) {
    return user;
  }
  const email = typeof user["email"] === "string" ? user["email"].trim() : "";
  const localPart = email.split("@").at(0)?.trim() ?? "";
  const fallback = localPart.length > 0 ? localPart : email;
  if (fallback.length > 0) {
    return { ...user, name: fallback };
  }
  const { name: _blankName, ...withoutName } = user;
  return withoutName;
};

/**
 * Validates a timezone identifier via the Intl API: a present value must be a
 * recognised IANA timezone.
 */
const validateTimezoneId = (timezoneId: unknown): Result<void, APIError> => {
  if (typeof timezoneId !== "string" || timezoneId === "UTC") {
    return Result.ok(undefined);
  }
  return Result.try({
    try: () => {
      Intl.DateTimeFormat(undefined, { timeZone: timezoneId });
    },
    catch: () =>
      new APIError("BAD_REQUEST", {
        message: "Invalid timezone identifier",
      }),
  });
};

const normalizeOptionalPreference = (
  value: unknown,
  {
    fieldName,
    maxLength,
  }: {
    fieldName: string;
    maxLength: number;
  },
): Result<string | null | undefined, APIError> => {
  if (value === undefined || value === null) {
    return Result.ok(value);
  }

  if (typeof value !== "string") {
    return Result.err(
      new APIError("BAD_REQUEST", {
        message: `${fieldName} must be a string`,
      }),
    );
  }

  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    return Result.err(
      new APIError("BAD_REQUEST", {
        message: `${fieldName} is too long`,
      }),
    );
  }

  return Result.ok(trimmed.length > 0 ? trimmed : null);
};

/** The account preferences that are on or off, as a refusal names them. */
const ACCOUNT_SWITCHES = [
  { field: "memoryInAnswers", label: "Use memory in answers" },
  {
    field: "checkCitationsWhileWriting",
    label: "Check citations while I write",
  },
] as const satisfies readonly {
  field: keyof typeof AUTH_USER_ADDITIONAL_FIELDS;
  label: string;
}[];

const normalizeUserPreferences = <TUser extends Record<string, unknown>>(
  user: TUser,
) =>
  Result.gen(function* () {
    const readerAnswerLanguage = user["readerAnswerLanguage"];
    if (
      readerAnswerLanguage !== undefined &&
      readerAnswerLanguage !== null &&
      readerAnswerLanguage !== "document" &&
      (typeof readerAnswerLanguage !== "string" ||
        !isUiLocale(readerAnswerLanguage))
    ) {
      return Result.err(
        new APIError("BAD_REQUEST", {
          message: "Invalid reader answer language",
        }),
      );
    }
    for (const { field, label } of ACCOUNT_SWITCHES) {
      const value = user[field];
      if (value !== undefined && typeof value !== "boolean") {
        return Result.err(
          new APIError("BAD_REQUEST", {
            message: `${label} must be true or false`,
          }),
        );
      }
    }
    const preferredName = yield* normalizeOptionalPreference(
      user["preferredName"],
      {
        fieldName: "Preferred name",
        maxLength: PREFERRED_NAME_MAX_LENGTH,
      },
    );
    const wordEditShortcut = yield* normalizeOptionalPreference(
      user["wordEditShortcut"],
      {
        fieldName: "Word edit shortcut",
        maxLength: WORD_EDIT_SHORTCUT_MAX_LENGTH,
      },
    );
    const userShortcuts = yield* normalizeUserShortcutsField(
      user["userShortcuts"],
    );

    return Result.ok({
      ...user,
      ...(preferredName !== undefined ? { preferredName } : {}),
      ...(wordEditShortcut !== undefined ? { wordEditShortcut } : {}),
      ...(userShortcuts !== undefined ? { userShortcuts } : {}),
    });
  });

const getSessionActiveOrganizationId = (
  session: unknown,
): string | undefined => {
  if (typeof session !== "object" || session === null) {
    return undefined;
  }

  if (!("activeOrganizationId" in session)) {
    return undefined;
  }

  const value = session.activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/**
 * Read a validated UUID-shaped route/query workspace solely to fold the common
 * workspace lookup into the membership query. The returned ID is not branded
 * as authorized until resolveMemberAuthorization returns its joined row.
 */
const readInitialWorkspaceId = (
  ...sources: unknown[]
): SafeId<"workspace"> | null => {
  for (const source of sources) {
    if (
      typeof source !== "object" ||
      source === null ||
      !("workspaceId" in source)
    ) {
      continue;
    }
    const value = source.workspaceId;
    if (typeof value === "string" && isUuid(value)) {
      return toSafeId<"workspace">(value);
    }
  }
  return null;
};

const isMcpResourceScope = (
  scope: string,
): scope is (typeof MCP_ALL_RESOURCE_SCOPES)[number] =>
  includes(MCP_ALL_RESOURCE_SCOPES, scope);

// Building an `Intl.DateTimeFormat` re-parses its options every call; cache
// one per language instead of rebuilding it for every new-device-login email.
const newDeviceLoginDateTimeFormatCache = new Map<
  string,
  Intl.DateTimeFormat
>();
const getNewDeviceLoginDateTimeFormat = (lang: string): Intl.DateTimeFormat => {
  let formatter = newDeviceLoginDateTimeFormatCache.get(lang);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(lang, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: "UTC",
      timeZoneName: "short",
    });
    newDeviceLoginDateTimeFormatCache.set(lang, formatter);
  }
  return formatter;
};

/**
 * Extends every `hooks.after` matcher on a plugin so it also fires for the
 * sign-in paths Stella supports that better-auth's two-factor plugin does not
 * gate out of the box, in addition to whatever paths the plugin already
 * matches.
 *
 * better-auth's two-factor plugin only gates the credential sign-in paths
 * (`/sign-in/email`, `/sign-in/username`, `/sign-in/phone-number` — see
 * node_modules/better-auth/dist/plugins/two-factor/index.mjs). Stella also
 * signs users in via passwordless email-OTP (`/sign-in/email-otp`) and social
 * providers (the `/callback/:id` OAuth callback), neither of which the
 * plugin's matcher sees, so its after-hook would never challenge for a second
 * factor on those flows. The handler itself is path-agnostic — it reads
 * `ctx.context.newSession`, honors the trust-device cookie, deletes the
 * pending session, and sets the two-factor challenge cookie — so extending the
 * matcher makes it do its security work on these paths too. The social
 * callback additionally needs the JSON response turned into a browser redirect
 * (see `socialSignInTwoFactorRedirectPlugin`).
 *
 * Generic over `T` (rather than hardcoded to the two-factor plugin's
 * concrete return type) so it stays independently unit-testable with a
 * minimal stub instead of a fully constructed better-auth plugin.
 */
export const withStellaTwoFactorSignInGate = <
  T extends {
    hooks: { after: { matcher: (ctx: HookEndpointContext) => boolean }[] };
  },
>(
  plugin: T,
): T => ({
  ...plugin,
  hooks: {
    ...plugin.hooks,
    after: plugin.hooks.after.map((hook) => ({
      ...hook,
      matcher: (ctx: HookEndpointContext) =>
        hook.matcher(ctx) || isStellaTwoFactorSignInGatePath(ctx.path),
    })),
  },
});

/**
 * Turns the two-factor plugin's pending-challenge JSON response into a 302
 * redirect for the social sign-in callback.
 *
 * The two-factor after-hook (now matching `/callback/:id` via
 * `withStellaTwoFactorSignInGate`) does the security work on an enrolled
 * user's social sign-in: it deletes the freshly created session and sets the
 * two-factor challenge cookie, then returns `{ twoFactorRedirect: true }`. For
 * credential / email-OTP sign-in that JSON body is read by the client fetch,
 * but the social callback is a top-level browser navigation, so the browser
 * would render raw JSON instead of continuing to the challenge. This plugin's
 * after-hook runs after the two-factor hook (it is registered later in the
 * `plugins` array) and, only when a challenge is now pending, replaces the
 * response with a redirect to the frontend two-factor page. The challenge
 * cookie the two-factor hook set is accumulated on the shared response headers,
 * so it rides along on the redirect. When no challenge is pending the original
 * OAuth redirect is left untouched.
 */
type ResolveSocialTwoFactorRedirectUrlOptions = {
  frontendUrl: string;
  callbackUrl: string | undefined;
};

/**
 * Builds the frontend two-factor challenge URL for a social sign-in callback,
 * carrying forward a validated same-origin continuation target. Signed OAuth
 * queries ride in the URL fragment so they stay out of HTTP query strings;
 * ordinary relative paths (such as invitation acceptance) ride in `redirectTo`.
 */
export const resolveSocialTwoFactorRedirectUrl = ({
  frontendUrl,
  callbackUrl,
}: ResolveSocialTwoFactorRedirectUrlOptions): string => {
  const target = new URL(
    TWO_FACTOR_CHALLENGE_PATH,
    `${frontendUrl.replace(/\/$/u, "")}/`,
  );
  if (
    typeof callbackUrl !== "string" ||
    !URL.canParse(callbackUrl, target.origin)
  ) {
    return target.toString();
  }

  const parsedCallback = new URL(callbackUrl, target.origin);
  if (parsedCallback.origin !== target.origin) {
    return target.toString();
  }

  const rawRedirectTo = parsedCallback.searchParams.get("redirectTo");
  const canonical =
    rawRedirectTo === null ? undefined : canonicalRedirectPath(rawRedirectTo);
  if (!canonical) {
    return target.toString();
  }

  const canonicalUrl = new URL(canonical, target.origin);
  const oauthQuery = new URLSearchParams(canonicalUrl.hash.slice(1)).get(
    "oauth_query",
  );
  if (oauthQuery) {
    const fragment = new URLSearchParams();
    fragment.set("oauth_query", oauthQuery);
    target.hash = fragment.toString();
    return target.toString();
  }

  if (canonical !== "/") {
    target.searchParams.set("redirectTo", canonical);
  }
  return target.toString();
};

const socialSignInTwoFactorRedirectPlugin = {
  id: "stella-social-two-factor-redirect",
  hooks: {
    after: [
      {
        matcher: (ctx: HookEndpointContext) =>
          isSocialSignInCallbackPath(ctx.path),
        handler: createAuthMiddleware(async (ctx) => {
          const returned = await Promise.resolve(ctx.context.returned);
          if (!isTwoFactorRedirectResponse(returned)) {
            return;
          }
          const oauthState = await getOAuthState();
          const callbackUrl =
            isRecord(oauthState) && typeof oauthState.callbackURL === "string"
              ? oauthState.callbackURL
              : undefined;
          throw ctx.redirect(
            resolveSocialTwoFactorRedirectUrl({
              frontendUrl: env.FRONTEND_URL,
              callbackUrl,
            }),
          );
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/**
 * Whether the current auth request is the organization page's pick or its
 * continue step. The provider re-enters its authorize logic from both, under
 * the authorize path, so each is recognised by the request it answers.
 *
 * The pick is the page's `set-active` with the signed authorization request:
 * setting the session's organization makes the provider resume authorizing
 * in that same request. Answering it with the organization page again would
 * send the browser back to the picker it just used, before the page could
 * take its continue step.
 */
const isOrganizationPageContinuation = (): boolean => {
  const endpoint = tryGetCurrentAuthEndpointContext();
  const request = endpoint?.request;
  if (!request || request.method !== "POST" || !isRecord(endpoint.body)) {
    return false;
  }
  const path = new URL(request.url).pathname;
  if (path === new URL(getAuthEndpointUrl("oauth2/continue")).pathname) {
    return endpoint.body["postLogin"] === true;
  }
  return (
    path === new URL(getAuthEndpointUrl("organization/set-active")).pathname &&
    typeof endpoint.body["organizationId"] === "string" &&
    typeof endpoint.body["oauth_query"] === "string"
  );
};

/**
 * Keeps signed OAuth interaction state, including native-client loopback URIs,
 * out of CDN-visible URLs. It must run after the OAuth provider so it can
 * rewrite both its navigation response and its fetch-mode redirect object.
 */
const oauthUiFragmentBridgePlugin = {
  id: "stella-oauth-ui-fragment-bridge",
  hooks: {
    after: [
      {
        matcher: (ctx: HookEndpointContext) =>
          shouldBridgeOauthUiPath(ctx.path),
        handler: createAuthMiddleware(async (ctx) => {
          const requestUrl = ctx.request?.url;
          const loginProvider =
            requestUrl !== undefined && URL.canParse(requestUrl)
              ? parseOauthLoginProvider(
                  new URL(requestUrl).searchParams.get(OAUTH_UI_PROVIDER_PARAM),
                )
              : undefined;
          bridgeOauthUiInteraction(ctx.context, {
            authOrigin: env.BETTER_AUTH_URL,
            frontendUrl: env.FRONTEND_URL,
            loginProvider,
          });
          await Promise.resolve();
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/**
 * Logs each social callback's outcome (`classifySocialCallback`) as
 * `auth.social_sign_in`, after the two-factor redirect has settled the
 * response the browser receives.
 */
const socialSignInOutcomePlugin = {
  id: "stella-social-sign-in-outcome",
  hooks: {
    after: [
      {
        matcher: (ctx: HookEndpointContext) => completesSocialCallback(ctx),
        handler: createAuthMiddleware(async (ctx) => {
          logger.info("auth.social_sign_in", {
            outcome: classifySocialCallback(
              ctx.context.returned,
              socialCallbackErrorUrl(
                await getOAuthState(),
                ctx.context.options.onAPIError?.errorURL ??
                  `${ctx.context.baseURL}/error`,
                ctx.context.baseURL,
              ),
            ),
            provider: socialSignInProvider(ctx.params?.["id"]),
          });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

// Lazy singleton: `betterAuth()` eagerly resolves the
// database adapter, which accesses `rootDb`. Deferring to
// first use prevents the TDZ error when the test runner
// evaluates this module before db/index.ts finishes.
type CreateAuthOptions = {
  rateLimitStorage?: ReturnType<typeof createAuthRateLimitStorage>;
  rateLimitEnabled?: boolean;
};

const WEB_HANDOFF_MINT_FAILURE_SINK = failureSink({
  event: "mcp_web_handoff.mint_failed",
  expected: [],
});
type WebHandoffMintArgs = Parameters<
  ReturnType<typeof createWebHandoffService>["mint"]
>;
export const mintWebHandoff = async (
  ctx: WebHandoffMintArgs[0],
  paths: readonly string[],
  kind: WebHandoffMintArgs[2],
) => {
  const outcome = await Result.tryPromise({
    try: async () => await getWebHandoffService().mint(ctx, paths, kind),
    catch: webHandoffFailure("mint", "Web handoff could not be created."),
  });
  if (Result.isOk(outcome)) {
    return outcome.value;
  }
  observeFailure(outcome.error, {
    sink: WEB_HANDOFF_MINT_FAILURE_SINK,
    ctx: { operation: "mint" },
  });
  return null;
};

const refuseUntilSignIn = (): never => {
  throw new APIError("FORBIDDEN", {
    code: MCP_HANDOFF_STEP_UP_REQUIRED,
    message: "Sign in again to continue.",
  });
};

/** The answer an organization deletion gives when its storage teardown fails. */
const organizationTeardownRefusal = (error: unknown): APIError => {
  if (LegalHoldActiveError.is(error)) {
    return new APIError("CONFLICT", {
      error: LEGAL_HOLD_ACTIVE,
      message: error.message,
    });
  }
  if (error instanceof OrganizationStorageTeardownBoundError) {
    return new APIError("BAD_REQUEST", {
      error: "organization_storage_too_large",
      message: error.message,
    });
  }
  return new APIError("INTERNAL_SERVER_ERROR", {
    message: "Failed to delete the organization's stored files",
  });
};

export const createAuth = (
  roleAssignmentPolicy = assignableRoles,
  factoryOptions: CreateAuthOptions = {},
) => {
  const authRateLimitStorage =
    factoryOptions.rateLimitStorage ?? createAuthRateLimitStorage();
  const rateLimitEnabled =
    factoryOptions.rateLimitEnabled ?? !env.E2E_DISABLE_AUTH_RATE_LIMIT;
  const requestBudgetFrameworkApi = {
    readUserId: async (ctx) =>
      (await getAuthoritativeSessionFromCtx(ctx))?.user.id,
    createQuotaError: (retryAfter) =>
      new APIError(
        "TOO_MANY_REQUESTS",
        { message: "Try again later.", code: "TOO_MANY_REQUESTS" },
        { "Retry-After": String(retryAfter) },
      ),
    isAcceptedTokenResponse: (returned) =>
      !isAPIError(returned) &&
      isRecord(returned) &&
      typeof returned["access_token"] === "string" &&
      returned["access_token"].length > 0 &&
      (returned["token_type"] === "Bearer" ||
        returned["token_type"] === "DPoP"),
  } satisfies AuthRequestBudgetFrameworkApi;
  const signInRequestBudget = createAuthRequestBudgetHook({
    type: "authentication",
    storage: authRateLimitStorage,
    enabled: rateLimitEnabled,
    frameworkApi: requestBudgetFrameworkApi,
  });
  const sessionLifetime = createSessionLifetime({
    store: createDatabaseSessionLifetimeStore(rootDb, sessionPolicy.timing),
  });
  const syntheticAuthHooks = createSyntheticPrincipalAuthHooks();
  const demoConfig = getDemoAccountConfig();
  const reviewConfig = getReviewAccountConfig();
  // Session and account hooks read through the auth layer's current adapter:
  // an SSO callback creates the account and its session in one transaction,
  // and a read on another connection would not see the account it just made.
  const currentAuthAdapter = async () =>
    await getCurrentAdapter((await auth.$context).adapter);
  const resolveSessionAccount = async (userId: SafeId<"user">) =>
    await (
      await currentAuthAdapter()
    ).findOne<{ email: string }>({
      model: "user",
      where: [{ field: "id", value: userId }],
      select: ["email"],
    });
  const reviewDatabaseHooks = createReviewAccountDatabaseHooks(reviewConfig, {
    findUserEmail: async (userId: SafeId<"user">) =>
      (await resolveSessionAccount(userId))?.email,
  });
  const hasSessionMembership = async ({
    userId,
    organizationId,
  }: {
    userId: SafeId<"user">;
    organizationId: SafeId<"organization">;
  }) =>
    (await (
      await currentAuthAdapter()
    ).findOne<{ id: string }>({
      model: "member",
      where: [
        { field: "userId", value: userId },
        { field: "organizationId", value: organizationId },
      ],
      select: ["id"],
    })) !== null;
  // Both accounts are pinned to their organization the same way: a session
  // opens only with a membership there, and always on that organization.
  const demoSessionPolicy = createDemoSessionPolicy({
    config: demoConfig,
    resolveUser: resolveSessionAccount,
    hasMembership: hasSessionMembership,
  });
  const reviewSessionPolicy = createDemoSessionPolicy({
    config: reviewConfig,
    resolveUser: resolveSessionAccount,
    hasMembership: hasSessionMembership,
  });
  const syntheticSessionPolicy = createDemoSessionPolicy({
    config: syntheticPrincipalAuthConfig,
    resolveUser: resolveSessionAccount,
    hasMembership: hasSessionMembership,
  });
  const demoSessionGuard = createDemoAuthSessionGuard(demoConfig);
  warnDemoAccountConfiguration(demoConfig, (attributes) =>
    logger.warn("auth.account_binding_unset", attributes),
  );
  const configuredDemoMode = demoConfig.organizationId ? "bound" : "unbound";
  logger.info("auth.account_policy", {
    mode: demoConfig.email ? configuredDemoMode : "disabled",
  });
  const oauthResources = getBetterAuthOAuthResources();
  const twoFactorPlugin = twoFactor({
    // Stella is passwordless (email OTP is the first factor), so 2FA
    // enable/disable/verify never require a password fallback.
    allowPasswordless: true,
    issuer: TWO_FACTOR_ISSUER,
    // Better Auth 1.7.6 binds trusted-device grants only to a user and expiry.
    // It does not revoke every browser's grant when MFA is disabled or replaced,
    // so an old grant can bypass the new factor. Keep the feature disabled until
    // grants are bound to an enrollment generation.
    trustDeviceMaxAge: 0,
  });

  const twoFactorWithSignInGate = withStellaTwoFactorSignInGate(
    withoutTrustedDeviceBypass(twoFactorPlugin),
  ) satisfies BetterAuthPlugin;

  const refuseBeyondMemberCapacity = async (
    organizationId: SafeId<"organization">,
    kind: "invitation" | "membership",
    current:
      | Parameters<typeof checkMemberAdmission>[0]
      | undefined = currentOrganizationCreationTransaction(),
  ): Promise<void> => {
    const options = { organizationId, kind };
    const admission =
      current === undefined
        ? await checkMemberAdmission(rootDb, options)
        : await checkMemberAdmission(current, options);
    // Better Auth rejects a request from an organization hook by the
    // APIError it throws.
    if (Result.isError(admission)) {
      const code = admission.error.code ?? MEMBER_CAPACITY_REACHED_ERROR_CODE;
      throw new APIError("FORBIDDEN", {
        code,
        error: code,
        message: admission.error.message,
      });
    }
  };

  const requireAssignableMemberRole = async (
    organizationId: SafeId<"organization">,
    role: string,
  ) => {
    const endpoint = tryGetCurrentAuthEndpointContext();
    // Inspect the original input as well: the plugin normalizes comma lists
    // before invoking organization hooks.
    const input =
      endpoint && isRecord(endpoint.body) ? endpoint.body["role"] : role;
    if (
      typeof input !== "string" ||
      !isMemberRole(input) ||
      !isMemberRole(role)
    ) {
      throw new APIError("BAD_REQUEST", {
        code: "invalid_member_role",
        message: "Select one product membership role.",
      });
    }
    const headers =
      endpoint?.headers instanceof Headers
        ? endpoint.headers
        : endpoint?.request?.headers;
    if (!headers) {
      throw new APIError("UNAUTHORIZED", { message: "Unauthorized" });
    }
    const session = await getAuth().api.getSession({
      headers,
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session) {
      throw new APIError("UNAUTHORIZED", { message: "Unauthorized" });
    }
    const actor = await rootDb.query.member.findFirst({
      columns: { role: true },
      where: {
        organizationId: { eq: organizationId },
        userId: { eq: session.user.id },
      },
    });
    if (
      !actor ||
      !isMemberRole(actor.role) ||
      !roleAssignmentPolicy(actor.role).includes(role)
    ) {
      throw new APIError("FORBIDDEN", {
        code: "member_role_not_assignable",
        message: "You cannot assign this membership role.",
      });
    }
    if (
      isOrganizationManagementRole(role) &&
      !hasRecentAdministratorSignIn(session.session, new Date())
    ) {
      refuseUntilSignIn();
    }
  };

  /** The organization plugin's hooks refuse by throwing. */
  const requireRemainingOwner = async (
    organizationId: SafeId<"organization">,
    role: string,
  ) => {
    const ownerChange = await refuseLastOwnerChange(organizationId, role);
    if (Result.isError(ownerChange)) {
      throw ownerChange.error;
    }
  };

  const rawAuthAdapter = createAuthenticationAdapter(rootDb);
  const liveSessionWhere = ({ sessionId, userId }: SessionLookup) =>
    and(
      eq(authSession.id, sessionId),
      eq(authSession.userId, userId),
      liveSessionPredicate(new Date()),
    );

  /** Resolve the origin in the same indexed read that checks liveness. */
  const readLiveSessionScope = async (lookup: SessionLookup) => {
    const [row] = await rawAuthAdapter
      .reader()
      .select(sessionScopeColumns)
      .from(authSession)
      .where(liveSessionWhere(lookup))
      .limit(1);
    return row ? storedSessionScope(row) : null;
  };

  const checkSessionForConsent =
    (consent: NonNullable<ReturnType<typeof consentSessionLookup>>) =>
    async (lookup: SessionLookup) => {
      const [row] = await rawAuthAdapter
        .reader()
        .select({
          organizationId: authSession.activeOrganizationId,
          ...sessionScopeColumns,
          heldId: oauthConsent.id,
          heldScopes: oauthConsent.scopes,
        })
        .from(authSession)
        .leftJoin(
          oauthConsent,
          and(
            eq(oauthConsent.clientId, consent.clientId),
            eq(oauthConsent.userId, authSession.userId),
            eq(oauthConsent.referenceId, authSession.activeOrganizationId),
          ),
        )
        .where(liveSessionWhere(lookup))
        .limit(1);
      if (!row) {
        return false;
      }
      consent.remember({
        signInScope: storedSessionScope(row),
        sessionId: lookup.sessionId,
        userId: lookup.userId,
        organizationId: row.organizationId,
        held:
          row.heldId === null
            ? null
            : {
                id: row.heldId,
                scopes: row.heldScopes ?? panic("A stored grant has scopes"),
              },
      });
      return true;
    };
  /**
   * The account and grant a provider token is issued under. Tokens without a
   * user (client credentials) carry no account credential.
   */
  const providerGrantTokenAuthority = (
    model: string,
    data: Record<string, unknown>,
  ) => {
    if (model !== "oauthAccessToken" && model !== "oauthRefreshToken") {
      return undefined;
    }
    const { userId, sessionId, authorizationCodeId, referenceId, clientId } =
      data;
    if (typeof userId !== "string") {
      return undefined;
    }
    return {
      userId: brandPersistedUserId(userId),
      clientId: typeof clientId === "string" ? clientId : null,
      sessionId: typeof sessionId === "string" ? sessionId : null,
      grantId:
        typeof authorizationCodeId === "string" ? authorizationCodeId : null,
      // An organization-scoped grant names its organization as the reference.
      organizationId:
        typeof referenceId === "string"
          ? brandPersistedOrganizationId(referenceId)
          : null,
    };
  };

  const membershipWriteDependencies: MembershipWriteDependencies = {
    auditRecorderFor: (change) => {
      const endpoint = tryGetCurrentAuthEndpointContext();
      return memberChangeAuditRecorder({
        organizationId: change.organizationId,
        actorUserId: endpoint?.context.session?.user.id,
        changedUserId: change.subjectUserId,
        request: endpoint?.request,
      });
    },
    admissionRefusal: async (refused) => {
      if (refused.reason === "account_deleted") {
        return new APIError("FORBIDDEN", {
          code: "account_deleted",
          message: "This account is being deleted.",
        });
      }
      await refuseBeyondMemberCapacity(
        refused.organizationId,
        "membership",
        refused.tx,
      );
      // Nothing the organization set bounds it: it has the most members any
      // organization can have.
      return APIError.from(
        "FORBIDDEN",
        organizationPlugin.$ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED,
      );
    },
  };

  const membershipAuthAdapter: typeof rawAuthAdapter.adapter = (options) => {
    const adapter = withAuthRetention({
      // The provider reads OAuth resources only as this code configures
      // them, whatever a newer release has added to the stored policy.
      adapter: withConfiguredOAuthResources(
        withProvenAddress(
          withMembershipWrites(
            withBatchedOrganizationMemberships(rawAuthAdapter.adapter(options)),
            membershipWriteDependencies,
          ),
        ),
        oauthResources,
      ),
      ownClientResources: getOwnNativeClientResources,
      admitClient: async () =>
        await admitOpenClient({
          limit: env.OPEN_CLIENT_REGISTRATION_DAILY_LIMIT,
          now: new Date(),
          execute: async (query) => await rootDb.execute(query),
        }),
      touchClient: async (clientId) => {
        const endpoint = tryGetCurrentAuthEndpointContext();
        if (
          !endpoint?.path ||
          !["/oauth2/authorize", "/oauth2/token"].includes(endpoint.path)
        ) {
          return;
        }
        const touched = await rootDb.execute(
          sql`update oauth_client set updated_at = now() where client_id = ${clientId} returning client_id`,
        );
        if (touched.length === 0) {
          throw new APIError("BAD_REQUEST", {
            message: "Authorization client is unavailable.",
          });
        }
      },
      protectCreate:
        (raw) =>
        async <T extends Record<string, unknown>, R = T>(
          args: Parameters<typeof raw.create<T, R>>[0],
        ): Promise<R> => {
          const table = requireAuthRetention({ model: args.model });
          if (args.model === "oauthConsent") {
            const answer = consentGrantForWrite(
              tryGetCurrentAuthEndpointContext()?.request,
              args.data,
            );
            if (
              answer &&
              (answer.independent || answer.declinedScopes.length > 0) &&
              args.data["referenceId"] === answer.referenceId
            ) {
              return await writeAnsweredOAuthGrant(
                { ...answer, held: null },
                async (tx) =>
                  await drizzleAdapter(
                    tx,
                    AUTH_DATABASE_ADAPTER_OPTIONS,
                  )(options).create<T, R>(args),
              );
            }
          }
          const grant = providerGrantTokenAuthority(args.model, args.data);
          const clientId =
            table === "verification"
              ? authorizationClientId(args.data)
              : undefined;
          if (!clientId && grant === undefined) {
            return await raw.create<T, R>(args);
          }
          // Decided before the write's transaction: the refusal is audited on
          // its own connection, and every request with the token is decided
          // again, so this check only keeps a refused grant from being minted.
          if (grant !== undefined && grant.organizationId !== null) {
            await refuseGrantUnlessOrganizationAdmits(
              {
                organizationId: grant.organizationId,
                userId: grant.userId,
                sessionId: grant.sessionId,
                clientId: grant.clientId,
              },
              tryGetCurrentAuthEndpointContext()?.request ?? null,
              // A stored token: auto-connect answers only a signed access
              // token, which writes no row.
              ENFORCED_GRANT_RULES,
            );
          }
          return await withAggregateTransaction(rootDb, async (tx) => {
            // The provider writes each token on its own; the fence makes an
            // account reset either delete the token or refuse it.
            if (
              grant !== undefined &&
              (await CredentialIssuanceFence.holdForGrant(tx, grant)) === null
            ) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_grant",
                error_description: "The authorization is no longer valid.",
              });
            }
            if (grant !== undefined && grant.organizationId !== null) {
              valueOrThrow(
                await refuseTokenUnlessSsoAdmits(tx, {
                  body: tryGetCurrentAuthEndpointContext()?.body,
                  scopes: args.data["scopes"],
                  clientId: grant.clientId,
                  organizationId: grant.organizationId,
                  userId: grant.userId,
                  sessionId: grant.sessionId,
                }),
              );
              // A grant that predates its recorded session takes the one its own
              // token names; a recorded one is never replaced by a refresh.
              if (grant.sessionId !== null && grant.clientId !== null) {
                // audit: skip - grant provenance: records which session authorized the app grant for later token decisions; the grant and every refusal are audited by their owners.
                await tx
                  .update(oauthConsent)
                  .set({ grantingSessionId: grant.sessionId })
                  .where(
                    and(
                      eq(oauthConsent.clientId, grant.clientId),
                      eq(oauthConsent.userId, grant.userId),
                      eq(oauthConsent.referenceId, grant.organizationId),
                      isNull(oauthConsent.grantingSessionId),
                    ),
                  );
              }
            }
            if (clientId) {
              const clients = await tx.execute(
                sql`select client_id from oauth_client where client_id = ${clientId} for key share`,
              );
              if (clients.length === 0) {
                throw new APIError("BAD_REQUEST", {
                  message: "Authorization client is unavailable.",
                });
              }
            }
            return await drizzleAdapter(
              tx,
              AUTH_DATABASE_ADAPTER_OPTIONS,
            )(options).create(args);
          });
        },
    });
    return {
      ...adapter,
      // The hook's preflight cannot hold a lock across this plugin write.
      // Translate the database's final refusal at the adapter boundary.
      update: async <T>(args: Parameters<typeof adapter.update>[0]) => {
        if (args.model === "oauthConsent") {
          const answer = consentGrantForWrite(
            tryGetCurrentAuthEndpointContext()?.request,
            args.update,
          );
          if (answer?.keptScopes.some(isMcpResourceScope)) {
            return await writeAnsweredOAuthGrant(answer, async (tx) => {
              const unavailable = () =>
                Result.err(
                  new APIError("BAD_REQUEST", {
                    message: "Authorization unavailable.",
                  }),
                );
              const { held } = answer;
              if (
                !held ||
                !args.where.some(
                  ({ field, value }) => field === "id" && value === held.id,
                )
              ) {
                return valueOrThrow<never>(unavailable());
              }
              // Compare the grant shown to the user in the write itself. A
              // concurrent change requires a fresh answer.
              const updated = await drizzleAdapter(
                tx,
                AUTH_DATABASE_ADAPTER_OPTIONS,
              )(options).update<T>({
                ...args,
                where: [
                  ...args.where,
                  { field: "userId", value: answer.userId },
                  { field: "clientId", value: answer.clientId },
                  { field: "referenceId", value: answer.referenceId },
                  { field: "scopes", value: held.scopes },
                ],
              });
              if (updated === null) {
                return valueOrThrow<never>(unavailable());
              }
              return updated;
            });
          }
        }
        const update = await Result.tryPromise({
          try: async () => await adapter.update<T>(args),
          catch: mapMembershipInvariantError,
        });
        if (Result.isError(update)) {
          if (
            !(update.error instanceof APIError) ||
            update.error.statusCode >= 500
          ) {
            observeFailure(update.error, {
              sink: MEMBERSHIP_UPDATE_FAILED,
              ctx: { operation: args.model },
            });
          }
          throw update.error;
        }
        return update.value;
      },
    };
  };

  const organizationLifecycleHooks = createOrganizationLifecycleHooks({
    analytics: getServerAnalytics(),
    // Insert-once on the owner connection, like the seeds below.
    recordAccessState: async (organizationId: SafeId<"organization">) => {
      const tx = currentOrganizationCreationTransaction();
      if (tx !== undefined) {
        await recordNewOrganizationAccessState(tx, {
          organizationId,
          now: new Date(),
        });
        return;
      }
      await recordNewOrganizationAccessStateOnOwner(organizationId);
    },
    // Insert-once on the owner connection, audited in the same transaction.
    // A creator who has not accepted yet records nothing here; the
    // organization is recorded when an owner accepts.
    recordProfessionalUse: async ({
      organizationId,
      userId,
    }: NewMembership) => {
      const current = currentOrganizationCreationTransaction();
      if (current !== undefined) {
        await recordOrganizationProfessionalUse({
          tx: current,
          organizationId,
          userId,
        });
        return;
      }
      await withAggregateTransaction(
        rootDb,
        async (tx) =>
          await recordOrganizationProfessionalUse({
            tx,
            organizationId,
            userId,
          }),
      );
    },
    // Idempotent via the (organization_id, key) unique. Runs on the owner
    // connection (`rootDb`), which bypasses RLS the same way the org row's
    // own creation did.
    seedDefaultDocumentTypes: async (
      organizationId: SafeId<"organization">,
    ) => {
      const current = currentOrganizationCreationTransaction();
      if (current !== undefined) {
        await ensureDefaultDocumentTypes(organizationId, current);
        return;
      }
      await ensureDefaultDocumentTypes(organizationId, rootDb);
    },
    // Once per membership, on the owner connection that wrote the membership
    // row; the defaults are then the member's own private skills to delete.
    seedMemberDefaults: async (membership: NewMembership) => {
      const current = currentOrganizationCreationTransaction();
      if (current !== undefined) {
        await seedDefaultSkills({ ...membership, tx: current });
        return;
      }
      await rootDb.transaction(
        async (tx) => await seedDefaultSkills({ ...membership, tx }),
      );
    },
  });

  const organizationPlugin = organization({
    ...BETTER_AUTH_ORGANIZATION_OPTIONS,
    schema: { member: { additionalFields: BILLING_ACCESS_MEMBER_FIELDS } },
    ac,
    roles,
    organizationHooks: {
      ...organizationLifecycleHooks,
      async beforeUpdateOrganization(update) {
        requireOrganizationLogo(update.organization.logo);
        await beforeOrganizationSlugUpdate(update);
      },
      async beforeCreateOrganization({ user, organization: org }) {
        requireOrganizationLogo(org.logo);
        await beforeOrganizationSlugCreation({ slug: org.slug });
        requireDemoAccountAccess(
          checkConfiguredDemoAccountAccess({
            email: user.email,
            operation: "growth",
          }),
        );
        requireReviewAccountAccess(
          checkConfiguredReviewAccountAccess({
            email: user.email,
            operation: REVIEW_ACCOUNT_OPERATION.createOrganization,
          }),
        );
        await Promise.resolve();
      },
      async beforeDeleteOrganization({ organization: org, user: deletedBy }) {
        // Complete the deletion here, before the plugin's adapter runs.
        // Everything that names the organization cascades away with it, and
        // those rows are the only description of the objects it owns:
        // object erasure is key-driven from database rows, nothing lists a
        // storage prefix, and the bucket expires only staging and export
        // keys. So the erasure instructions and the cascade have to reach
        // durable storage together, which is what this single transaction
        // gives — it records the instructions into the reference-free
        // tombstone tables, clears the chat rows that own storage, and
        // deletes the organization row itself. The adapter's own delete
        // then finds nothing left and returns the organization it read
        // before this hook, so the endpoint's response is unchanged.
        //
        // Deleting the row here, rather than letting it commit separately,
        // is the point: instructions committed ahead of a cascade that then
        // failed would name a live organization's documents.
        //
        // The audit trail cascades with the organization; the teardown owner
        // keeps the deleting owner's archive of it when they hold one.
        //
        // `org.id` is read off the row the plugin already loaded, so this is
        // where it becomes the ownership id. `rootDb` bypasses row-level
        // security exactly as the plugin's own adapter does.
        const organizationId = brandPersistedOrganizationId(org.id);
        const teardown = await Result.tryPromise({
          try: async () =>
            await rootDb.transaction(async (tx) => {
              // The provider bills a renewing subscription after the
              // organization is gone, so its owner cancels it first. The
              // check holds the entitlement row until the deletion commits.
              if (await hasRenewingHostedSubscription(tx, organizationId)) {
                return { type: "subscription_renews" } as const;
              }
              return await completeOrganizationDeletion({
                deletedBy: brandPersistedUserId(deletedBy.id),
                organizationId,
                tx,
              });
            }),
          catch: (cause) => cause,
        });
        if (Result.isError(teardown)) {
          // An active legal hold is a refusal the caller acts on, not a fault.
          if (!LegalHoldActiveError.is(teardown.error)) {
            captureError(
              teardown.error,
              handlerErrorContext(
                "lib.beforeDeleteOrganization.teardown_error",
                {
                  organizationId,
                },
              ),
            );
          }
          throw organizationTeardownRefusal(teardown.error);
        }

        if (teardown.value.type === "subscription_renews") {
          throw new APIError("CONFLICT", {
            error: ORGANIZATION_DELETION_REFUSAL_CODE.subscriptionRenews,
            message:
              "Cancel the organization's subscription before deleting the organization.",
          });
        }

        const { requestIds, tokenRevocations } = teardown.value;
        if (tokenRevocations.length > 0) {
          // loss-ok: nothing of a deleted organization is kept, its tokens
          // included, so this is their one attempt; the response does not wait.
          detached(
            async () =>
              await revokeOrganizationTokens({
                organizationId,
                revocations: tokenRevocations,
              }),
            "organization-deletion.revoke-tokens",
          );
        }

        // Redis is not part of the durability contract: the request rows
        // are committed and the cleanup reconciler claims every pending one
        // on its own schedule. Accelerating a bounded prefix keeps a large
        // organization from fanning out an unbounded number of queue calls
        // or holding the response open behind the slowest of them.
        await handoffCommittedEntityDeletionCleanupBatch({
          captureDeliveryError: captureError,
          enqueueCleanup: enqueueEntityDeletionCleanup,
          requestIds,
        });
      },
      // A readable refusal before the plugin writes anything; the
      // `member_organization_capacity` trigger is what holds the bound
      // under concurrent additions.
      async beforeCreateInvitation({ organization: org, invitation, inviter }) {
        await requireAssignableMemberRole(
          brandPersistedOrganizationId(org.id),
          invitation.role,
        );
        requireDemoAccountAccess(
          checkConfiguredDemoAccountAccess({
            email: inviter.email,
            operation: "growth",
          }),
        );
        requireDemoAccountAccess(
          checkConfiguredDemoAccountAccess({
            email: invitation.email,
            operation: "growth",
          }),
        );
        requireReviewAccountAccess(
          checkConfiguredReviewAccountAccess({
            email: inviter.email,
            operation: REVIEW_ACCOUNT_OPERATION.sendInvitation,
          }),
        );
        requireReviewAccountAccess(
          checkConfiguredReviewAccountAccess({
            email: invitation.email,
            operation: REVIEW_ACCOUNT_OPERATION.joinOrganization,
          }),
        );
        await reviewDatabaseHooks.invitationCreateBefore({
          organizationId: org.id,
        });
        await refuseBeyondMemberCapacity(
          brandPersistedOrganizationId(org.id),
          "invitation",
        );
      },
      async beforeAcceptInvitation({ invitation, organization: org, user }) {
        requireDemoAccountAccess(
          checkConfiguredDemoAccountAccess({
            email: user.email,
            operation: "growth",
          }),
        );
        requireReviewAccountAccess(
          checkConfiguredReviewAccountAccess({
            email: user.email,
            operation: REVIEW_ACCOUNT_OPERATION.acceptInvitation,
          }),
        );
        await reviewDatabaseHooks.memberCreateBefore({
          organizationId: org.id,
          userId: user.id,
        });
        // Last: the person and the organization stay held from here on.
        await holdAcceptance({
          invitationId: invitation.id,
          role: isMemberRole(invitation.role)
            ? invitation.role
            : panic("The database stores one product role per invitation"),
          organizationId: brandPersistedOrganizationId(org.id),
          userId: brandPersistedUserId(user.id),
        });
      },
      async beforeAddMember({ organization: org, user, member: addedMember }) {
        const endpoint = tryGetCurrentAuthEndpointContext();
        if (
          endpoint?.path === "/organization/create" ||
          currentOrganizationCreationTransaction() !== undefined
        ) {
          // Better Auth supplies the creator role, before a membership or
          // browser session exists on the system provisioning path.
          if (
            addedMember.role !== BETTER_AUTH_ORGANIZATION_OPTIONS.creatorRole
          ) {
            throw new APIError("BAD_REQUEST", {
              code: "invalid_member_role",
              message: "Select one product membership role.",
            });
          }
          // Better Auth creates the owner membership before its
          // afterCreateOrganization hook. Initialize the fail-closed access
          // row before capacity admission; the lifecycle hook repeats this
          // insert after creation and the owner is idempotent.
          const tx = currentOrganizationCreationTransaction();
          if (tx !== undefined) {
            await recordNewOrganizationAccessState(tx, {
              organizationId: brandPersistedOrganizationId(org.id),
              now: new Date(),
            });
          } else {
            await recordNewOrganizationAccessStateOnOwner(
              brandPersistedOrganizationId(org.id),
            );
          }
        } else {
          await requireAssignableMemberRole(
            brandPersistedOrganizationId(org.id),
            addedMember.role,
          );
        }
        requireDemoAccountAccess(
          checkConfiguredDemoAccountAccess({
            email: user.email,
            operation: "growth",
          }),
        );
        // The review organization holds the review account alone.
        await reviewDatabaseHooks.memberCreateBefore({
          organizationId: org.id,
          userId: user.id,
        });
        // The review account belongs to its own organization only.
        if (org.id !== reviewConfig.organizationId) {
          requireReviewAccountAccess(
            checkConfiguredReviewAccountAccess({
              email: user.email,
              operation: REVIEW_ACCOUNT_OPERATION.joinOrganization,
            }),
          );
        }
        await refuseBeyondMemberCapacity(
          brandPersistedOrganizationId(org.id),
          "membership",
        );
      },
      async beforeUpdateMemberRole({
        member: updatedMember,
        newRole,
        organization: org,
      }) {
        await requireAssignableMemberRole(
          brandPersistedOrganizationId(org.id),
          newRole,
        );
        if (newRole !== "owner") {
          await requireRemainingOwner(
            brandPersistedOrganizationId(org.id),
            updatedMember.role,
          );
        }
      },
      async afterUpdateMemberRole({
        member: updatedMember,
        previousRole,
        user: updatedUser,
        organization: org,
      }) {
        // A role that leaves the member refused by the organization's AI
        // assistant policy (an admin demoted to a member nobody allowed)
        // ends their assistants' connections, as disallowing them would.
        // A role may reach matters the next one does not.
        endRunsWithoutAccessSoon({
          organizationId: brandPersistedOrganizationId(org.id),
          userId: brandPersistedUserId(updatedMember.userId),
        });
        const roleChangeEndpoint = tryGetCurrentAuthEndpointContext();
        await endOrgMemberAiClientsAfterRoleChange({
          organizationId: brandPersistedOrganizationId(org.id),
          memberId: updatedMember.id,
          previousRole,
          exemptClientIds: getAiClientPolicyExemptClientIds(),
          recordAuditEvent: memberChangeAuditRecorder({
            organizationId: brandPersistedOrganizationId(org.id),
            actorUserId: roleChangeEndpoint?.context.session?.user.id,
            changedUserId: brandPersistedUserId(updatedMember.userId),
            request: roleChangeEndpoint?.request,
          }),
        });
        const event = organizationRoleElevationAlertEvent({
          organizationName: org.name,
          previousRole,
          newRole: updatedMember.role,
        });
        const endpoint = tryGetCurrentAuthEndpointContext();
        const pendingDelivery = dispatchAccountSecurityAlert({
          email: updatedUser.email,
          event,
          dependencies: {
            isLocalDev: isLocalDevOpen,
            isTransactionalEmailConfigured,
            sendAlert: async (recipient, alertEvent) =>
              await sendAccountSecurityAlertNow({
                userId: brandPersistedUserId(updatedUser.id),
                email: recipient,
                event: alertEvent,
                request: endpoint?.request,
              }),
          },
        });
        if (pendingDelivery !== undefined) {
          await pendingDelivery;
        }
      },
      async beforeRemoveMember({ member: removedMember, organization: org }) {
        // Branded here, at the boundary: both ids are read off persisted
        // rows by the plugin, not supplied by the caller, so these become ownership
        // ids for the tenant predicates the helper applies.
        const organizationId = brandPersistedOrganizationId(org.id);
        const userId = brandPersistedUserId(removedMember.userId);
        await requireRemainingOwner(organizationId, removedMember.role);
        const endpoint = tryGetCurrentAuthEndpointContext();
        const headers =
          endpoint?.headers instanceof Headers
            ? endpoint.headers
            : endpoint?.request?.headers;
        const session = headers
          ? await getAuth().api.getSession({
              headers,
              query: { disableCookieCache: true, disableRefresh: true },
            })
          : null;
        if (!session) {
          throw new APIError("UNAUTHORIZED", { message: "Unauthorized" });
        }
        const input =
          endpoint && isRecord(endpoint.body)
            ? endpoint.body["reassign_to"]
            : undefined;
        if (
          input !== undefined &&
          (typeof input !== "string" ||
            parseAuthProviderId<"user">(input) === null)
        ) {
          throw new APIError("BAD_REQUEST", {
            message: "User is not a member of this organization",
          });
        }
        const reassignTo =
          typeof input === "string" ? brandPersistedUserId(input) : undefined;
        const removal = await Result.tryPromise({
          try: async () =>
            await rootDb.transaction(async (tx) => {
              await removeOrganizationMemberInTransaction(tx, {
                organizationId,
                memberId: removedMember.id,
                userId,
                actor: {
                  type: "user",
                  userId: brandPersistedUserId(session.user.id),
                },
                reassignTo,
              });
            }),
          catch: (error) =>
            HandlerError.is(error)
              ? new APIError(
                  error.status === 409 ? "CONFLICT" : "BAD_REQUEST",
                  {
                    message: error.message,
                    ...(error.code === undefined ? {} : { code: error.code }),
                    ...(error.retryable === undefined
                      ? {}
                      : { retryable: error.retryable }),
                  },
                )
              : mapMembershipInvariantError(error),
        });
        if (Result.isError(removal)) {
          if (
            !(removal.error instanceof APIError) ||
            removal.error.statusCode >= 500
          ) {
            observeFailure(removal.error, {
              sink: MEMBERSHIP_REMOVAL_FAILED,
              ctx: { organizationId },
            });
          }
          throw removal.error;
        }
        await completeMembershipEnd({ organizationId, userId });
        broadcastOrganizationResourceSetUpdated(
          organizationId,
          RESOURCE_TYPE.ORGANIZATION,
        );
      },
    },
    async sendInvitationEmail(data, request) {
      const inviteLink = `${env.FRONTEND_URL}/auth/accept-invitation/${data.id}`;
      if (isLocalDevOpen()) {
        // oxlint-disable-next-line no-console -- dev-only invitation-link echo for local testing
        console.log(`[DEV] Org invitation for ${data.email}: ${inviteLink}`);
        return;
      }

      const lang = extractLangFromRequest(request);
      await sendOrganizationInvitation({
        email: data.email,
        inviteLink,
        invitedByUsername: data.inviter.user.name,
        organizationName: data.organization.name,
        lang,
      });
    },
  });
  // The plugin marks the invitation accepted before it opens a transaction for
  // the membership; run whole, a refused acceptance leaves it open.
  organizationPlugin.endpoints.acceptInvitation = new Proxy(
    organizationPlugin.endpoints.acceptInvitation,
    {
      apply: async (accept, thisArgument, args): Promise<unknown> => {
        const { adapter } = await auth.$context;
        return await runWithTransaction(
          adapter,
          async () =>
            await withAcceptance(
              async (): Promise<unknown> =>
                await Reflect.apply(accept, thisArgument, args),
            ),
        );
      },
    },
  );
  const removalBody = organizationPlugin.endpoints.removeMember.options.body;
  organizationPlugin.endpoints.removeMember.options.body = removalBody.extend({
    reassign_to: removalBody.shape.memberIdOrEmail.optional(),
  });

  const auth = betterAuth({
    // The route table mounts the handler at this path; one constant for both.
    basePath: AUTH_API_PATH,
    logger: errorOutputLogger,
    trustedOrigins: (request) =>
      withAppleFormPostOrigin(request, [
        ...frontendOrigins({
          frontendUrl: env.FRONTEND_URL,
          runtimeMode: runtimeMode(),
        }),
        ...(isLocalDevOpen() ? ["chrome-extension://*"] : []),
        ...(isLocalDevOpen() ? DEV_INSPECTOR_ORIGINS : []),
        ...(env.EXTENSION_ORIGIN ? [env.EXTENSION_ORIGIN] : []),
      ]),
    disabledPaths: [
      "/token",
      // The API key plugin ships its own HTTP CRUD, and it authorizes on
      // "is this your key" alone — any signed-in member could mint a key for
      // themselves carrying arbitrary permissions, with no org-admin check, no
      // subset validation against their role, and no audit record. Machine-key
      // lifecycle is only allowed through `handlers/api-keys/`, which enforces
      // all three.
      //
      // `disabledPaths` is applied in the HTTP router's `onRequest` hook, so it
      // 404s these routes for external callers while leaving the server-side
      // `auth.api.*` calls those handlers make completely unaffected.
      "/api-key/create",
      "/api-key/update",
      "/api-key/delete",
      "/api-key/get",
      "/api-key/list",
      // Account creation must pass the shared consent, rate-limit and receipt boundary.
      // Internal auth.api.createOrganization remains available to that boundary.
      "/organization/create",
      "/organization/leave",
      // OAuth client management Stella has no use for; see
      // `OAUTH_ENDPOINT_POLICY`.
      ...OAUTH_DISABLED_PATHS,
      // Addresses are confirmed with emailed codes; no verification link is
      // ever sent.
      "/send-verification-email",
      "/verify-email",
      ...(isSelfhostLocalPasswordAuthEnabled()
        ? []
        : LOCAL_PASSWORD_EMAIL_OTP_PATHS),
    ],
    user: {
      additionalFields: AUTH_USER_ADDITIONAL_FIELDS,
      validateUserInfo: createSocialIdentityValidation({
        tenantId: env.MICROSOFT_AUTH_TENANT_ID,
        requireMicrosoftVerifiedEmailClaim:
          env.MICROSOFT_REQUIRE_VERIFIED_EMAIL_CLAIM,
        warn: (attributes) =>
          logger.warn("auth.provider_claims_unavailable", attributes),
      }),
    },
    account: {
      accountLinking: SOCIAL_ACCOUNT_LINKING_OPTIONS,
      additionalFields: SSO_ACCOUNT_FIELDS,
    },
    session: {
      additionalFields: {
        ...SESSION_LIFETIME_FIELDS,
        ...SSO_SESSION_FIELDS,
      },
      ...sessionPolicy.timing,
      ...AUTH_SESSION_STORAGE_OPTIONS,
      // A signed snapshot names the session without a database read; its
      // lifetime bounds how old the fields it carries may be. Member, matter
      // and session routes and every auth endpoint that needs a session read
      // the stored one by primary key before they answer. Startup reads
      // bypass the snapshot.
      cookieCache: {
        enabled: true,
        version: sessionLifetime.cookieCacheVersion,
        maxAge: SESSION_COOKIE_CACHE_MAX_AGE_SECONDS,
      },
      // Disable Better Auth's session-freshness gate. It defaults to 1 day
      // (`create-context.mjs`: `freshAge ?? 3600 * 24`) and compares against
      // `session.createdAt`, which `updateAge` never refreshes — so every
      // session older than a day fails it. Two endpoints use it: `list-sessions`
      // and `unlink-account`. `list-sessions` is a read (viewing your own active
      // sessions) that the account page loads eagerly, so the gate turned it
      // into a 403 for any day-old login and crashed the page; and revoking a
      // session — the actual sensitive action — is not freshness-gated anyway,
      // so gating only the read made no sense. Unlinking uses a live session,
      // fresh email code and serialized keep-one check in the before hook.
      // Sensitive flows use Stella's own controls (OTP-verified account
      // deletion, TOTP two-factor). `0` removes the footgun without
      // weakening anything real. Guarded by the freshAge invariant in
      // `auth.test.ts`.
      freshAge: 0,
    },
    advanced: {
      // server.ts resolves the client address once per request and sets this
      // header, so rate limits and session addresses use the same value.
      ipAddress: { ipAddressHeaders: [AUTH_CLIENT_ADDRESS_HEADER] },
      cookiePrefix,
      cookies: SSO_COOKIE_OVERRIDES,
      database: AUTH_DATABASE_ID_OPTIONS,
      useSecureCookies,
    },
    rateLimit: {
      enabled: rateLimitEnabled,
      window: AUTH_RATE_LIMITS.global.window,
      max: AUTH_RATE_LIMITS.global.max,
      customStorage: observeFrameworkAuthStorage(authRateLimitStorage),
      customRules: {
        ...AUTH_REQUEST_IP_RULE_OVERRIDES,
        ...AUTH_FRAMEWORK_BUDGET_RULES,
      },
    },
    verification: AUTH_VERIFICATION_STORAGE_OPTIONS,
    emailAndPassword: resolveEmailAndPasswordOptions({
      localPasswordEnabled: isSelfhostLocalPasswordAuthEnabled(),
      reviewAccountConfigured: isReviewAccountConfigured(),
    }),
    emailVerification: { autoSignInAfterVerification: false },
    databaseHooks: {
      account: {
        create: {
          before: async (account, ctx) => {
            syntheticAuthHooks.accountCreateBefore(account);
            await reviewDatabaseHooks.accountCreateBefore(account, ctx);
            const data = await ssoAccountCreateFields(
              account,
              ctx,
              async () => {
                const { accessToken, scope, userId } = account;
                if (
                  !ctx ||
                  !accessToken ||
                  !scope ||
                  !grantsProfileRead(scope)
                ) {
                  return;
                }
                // Graph must never hold the sign-up transaction open.
                await queueAfterTransactionHook(
                  async () => {
                    const photo = await readProfilePhoto({
                      accessToken,
                      permit: grantThirdPartyOutboundPermit(),
                    });
                    if (photo.type === "unavailable") {
                      logger.warn("auth.profile_photo_unavailable", {
                        reason: photo.reason,
                      });
                      return;
                    }
                    if (photo.type === "photo") {
                      // This is the newly created auth identity, before organization membership.
                      await ctx.context.adapter.updateMany({
                        model: "user",
                        where: [
                          { field: "id", value: userId },
                          { field: "image", value: null },
                        ],
                        update: { image: photo.image },
                      });
                    }
                  },
                  {
                    onError: () => {
                      logger.warn("auth.profile_photo_unavailable", {
                        reason: "import",
                      });
                    },
                  },
                );
              },
            );
            return data === undefined ? undefined : { data };
          },
        },
        update: {
          before: async (account, ctx) => {
            const data = ssoAccountUpdateFields(account, ctx);
            return await Promise.resolve(
              data === undefined ? undefined : { data },
            );
          },
        },
      },
      member: {
        create: { before: reviewDatabaseHooks.memberCreateBefore },
      },
      invitation: {
        create: { before: reviewDatabaseHooks.invitationCreateBefore },
      },
      verification: {
        create: {
          // A first-factor sign-in that leaves its second factor pending
          // writes that grant in place of a session; it is held to the same
          // linked-account check, after the insert, and records the account
          // so completing the second factor is held to it too.
          after: async (row, ctx) => {
            if (!ctx || !isPendingTwoFactorSignIn(row.identifier)) {
              return;
            }
            const requirement = firstFactorRequirement(ctx);
            const ended = await endSessionWithoutLinkedAccount({
              requirement,
              userId: toSafeId<"user">(row.value),
              hasAccount: hasAccountForProvider,
              endSession: async () => {
                await ctx.context.internalAdapter.deleteVerificationByIdentifier(
                  row.identifier,
                );
              },
            });
            if (ended) {
              throw new APIError("UNAUTHORIZED", {
                message: DISCONNECTED_SIGN_IN_MESSAGE,
              });
            }
            await recordSecondFactorRequirement(ctx, { row, requirement });
          },
        },
      },
      session: {
        create: {
          before: async (session, ctx) => {
            const access = await readAccountAccess(
              rawAuthAdapter.reader(),
              toSafeId<"user">(session.userId),
            );
            if (!access || access.pauseId !== null) {
              return false;
            }
            const accountPolicy =
              (await demoSessionPolicy(session)) ??
              (await reviewSessionPolicy(session)) ??
              (await syntheticSessionPolicy(session));
            const data = accountPolicy?.data ?? session;
            const lifetime = decidePinnedSessionLifetime(data);
            // Every session is created with its SSO provenance decided:
            // the verified provider on its own callback, the signed-in
            // session's when it replaces that session, null elsewhere.
            const provenance = await ssoSessionProvenance(
              ctx,
              toSafeId<"user">(session.userId),
            );
            return { data: { ...data, ...lifetime, ...provenance } };
          },
          // Aborting here, before Better Auth sets any cookie, issues neither
          // a session token nor a cached session snapshot for the session.
          // Better Auth runs create.after hooks once the transaction that
          // wrote the row commits, so the owner connection sees the account
          // an SSO callback created with the session in that transaction.
          after: async (session, ctx) => {
            const ended = await endSessionWithoutLinkedAccount({
              requirement: await sessionLinkedAccountRequirement(ctx),
              userId: toSafeId<"user">(session.userId),
              hasAccount: hasAccountForProvider,
              endSession: async () => {
                await ctx?.context.internalAdapter.deleteSession(session.token);
              },
            });
            if (ended) {
              throw new APIError("UNAUTHORIZED", {
                message: DISCONNECTED_SIGN_IN_MESSAGE,
              });
            }
            const ssoProviderRecordId = session["ssoProviderId"];
            if (
              typeof ssoProviderRecordId === "string" &&
              ssoProviderRecordId.length > 0
            ) {
              const outcome = await provisionOrgSsoMemberByProviderRecord({
                ssoProviderRecordId,
                userId: toSafeId<"user">(session.userId),
              });
              switch (outcome.status) {
                case "activated":
                case "already_member":
                  break;
                // Signed in, but not into this organization: the session
                // reaches nothing of it.
                case "pending":
                case "invite_only":
                case "provider_removed":
                  logger.info("auth.company_sign_in_not_admitted", {
                    "sso.admission_status": outcome.status,
                  });
                  break;
                default:
                  outcome satisfies never;
                  panic("Unhandled company sign-in outcome");
              }
            }
            // Where the session signed in from, recorded only when the request
            // proved it came through CloudFront; otherwise `unknown`.
            await sessionSignInStore().record({
              sessionId: session.id,
              location: readViewerLocation({
                headers: ctx?.request?.headers ?? ctx?.headers,
                clientAddress: sealedRequestClientAddress(),
              }),
            });
          },
        },
      },
      user: {
        create: {
          before: async (user, ctx) => {
            // Refuses a creation path that has not decided whether it shows
            // the professional-use statement, before the row is written.
            requireUserCreationOrigin(ctx?.path);
            await refuseScimUserOutsideVerifiedDomains(user, ctx);
            syntheticAuthHooks.userCreateBefore(user);
            await reviewDatabaseHooks.userCreateBefore(user, ctx);
            const data = Result.gen(function* () {
              yield* checkNewAccountEmailAllowedForCreation(user.email);
              yield* validateTimezoneId(user["timezoneId"]);
              yield* validateUserLocale(user["locale"]);
              // Email-OTP and some social providers leave `name` blank.
              // The `notNull` schema constraint allows empty strings, which
              // surfaces as a blank "Author" everywhere the user is shown.
              // Default to the email local-part so the column is never empty.
              // Then trim `preferredName` / `wordEditShortcut` (Word author /
              // initials prefs) before persisting.
              return normalizeUserPreferences(ensureDisplayName(user));
            });
            // Better Auth rejects a database hook by the APIError it throws.
            if (Result.isError(data)) {
              throw data.error;
            }
            // Suggests practice jurisdictions during onboarding; recorded only
            // when the request proved it came through CloudFront.
            const viewerLocation = readViewerLocation({
              headers: ctx?.request?.headers ?? ctx?.headers,
              clientAddress: sealedRequestClientAddress(),
            });
            const ssoFields = await ssoUserCreateFields(ctx);
            return {
              data: {
                ...data.value,
                ...(viewerLocation.type === "known"
                  ? { detectedCountry: viewerLocation.countryCode }
                  : {}),
                ...ssoFields,
              },
            };
          },
          // Creating the account where the professional-use statement is
          // shown, from a request naming the current version, is the
          // acceptance; otherwise the account accepts on its first
          // interactive sign-in. Insert-once on the owner connection that
          // wrote the user row.
          after: async (user, ctx) => {
            await recordUserProfessionalUseAtCreation(rootDb, {
              userId: brandPersistedUserId(user.id),
              acceptance: await readCreationAcceptance(ctx, getOAuthState),
            });
          },
        },
        update: {
          before: async (user, ctx) => {
            const data = validateTimezoneId(user["timezoneId"])
              .andThen(() => validateUserLocale(user["locale"]))
              .andThen(() => normalizeUserPreferences(ensureDisplayName(user)));
            if (Result.isError(data)) {
              throw data.error;
            }
            await refuseScimEmailChangeOutsideOrganization(user, ctx);
            const proof = await addressProof(user, ctx);
            if (ctx && proof !== undefined) {
              await revokeUnprovenCredentials(proof);
            }
            return { data: data.value };
          },
          after: createUserProjectionUpdateHook(),
        },
      },
    } satisfies StellaDatabaseHooks,
    database: membershipAuthAdapter,
    socialProviders: createSocialProviders({
      googleClientId: env.GOOGLE_AUTH_CLIENT_ID,
      googleClientSecret: env.GOOGLE_AUTH_CLIENT_SECRET,
      microsoftClientId: env.MICROSOFT_AUTH_CLIENT_ID,
      microsoftClientSecret: env.MICROSOFT_AUTH_CLIENT_SECRET,
      microsoftTenantId: env.MICROSOFT_AUTH_TENANT_ID,
      apple: configuredAppleSignIn(),
    }),
    plugins: [
      {
        id: "sign-in-method-confirmation",
        endpoints: {
          sendSignInMethodConfirmation: createAuthEndpoint(
            "/sign-in-methods/send-otp",
            { method: "POST" },
            async (ctx) => {
              const session = await getAuthoritativeSessionFromCtx(ctx);
              if (!session) {
                throw new APIError("UNAUTHORIZED", { message: "Unauthorized" });
              }
              const sent = await sendManageOtp({
                purpose: "unlink-account",
                email: session.user.email,
                request: ctx.request,
              });
              if (Result.isError(sent)) {
                observeFailure(sent.error, {
                  sink: SIGN_IN_METHOD_CONFIRMATION_FAILED,
                });
                throw new APIError(
                  sent.error.status >= 500
                    ? "INTERNAL_SERVER_ERROR"
                    : "BAD_REQUEST",
                  {
                    message: "Could not send confirmation code",
                    cause: sent.error,
                  },
                );
              }
              return ctx.json(sent.value);
            },
          ),
        },
      },
      REGISTRATION_RETENTION_SCHEMA_PLUGIN,
      CLIENT_METADATA_VALIDATION_SCHEMA_PLUGIN,
      sessionLifetime.plugin,
      createMcpWebHandoffPlugin({ service: getWebHandoffService }),
      createSessionSignInsPlugin(sessionSignInStore),
      createAgentUserPlugin(),
      createAutoConnectUserPlugin(),
      createReviewAccountUserPlugin(reviewConfig),
      createReviewAccountPlugin({
        id: "restricted-monitoring-account",
        config: syntheticPrincipalAuthConfig,
        localPasswordEnabled: true,
        checkAccess: checkSyntheticPrincipalAccess,
        authorizeSession: bindOwnerSyntheticSessionAuthorizer(
          authorizeSyntheticSession,
        ),
      }),
      createDemoSessionFilter(demoConfig),
      createOtpAccountLimitPlugin({
        enabled: rateLimitEnabled,
        context: new RedisRateLimitContext({
          failurePolicy: "fail_open_local",
        }),
        demoAccountEmail: demoConfig.email,
        preflight: requireEmailOtpResetConfirmation,
      }),
      createOtpSendLimitPlugin({
        enabled: rateLimitEnabled,
        context: new RedisRateLimitContext({
          failurePolicy: "fail_open_local",
        }),
      }),
      createReviewAccountPlugin({
        config: reviewConfig,
        localPasswordEnabled: isSelfhostLocalPasswordAuthEnabled(),
        signInBudget: !rateLimitEnabled
          ? undefined
          : createAccountAttemptBudget(
              new RedisRateLimitContext({ failurePolicy: "fail_open_local" }),
              {
                counterPrefix: "password-account",
                nameFor: () => "auth.password.account",
                budgetsFor: () => [REVIEW_ACCOUNT_SIGN_IN_BUDGET],
              },
            ),
      }),
      // The after-hook on /get-session signs a `set-auth-jwt` response
      // header on every session resolution by reading the jwks table.
      // Nothing in the repo consumes that header: JWT issuance already
      // goes through the disabled `/token` path above, and bearer
      // verification (lib/auth/oauth-token-verification.ts) reads this
      // plugin's keys in process, unaffected by this flag. better-auth
      // recommends disabling
      // it when running alongside an oauth provider plugin.
      jwt({
        disableSettingJwtHeader: true,
        // Browser auth is mounted on the web origin, but machine clients use
        // the stable public API issuer. Keep existing MCP/CLI tokens valid
        // across the browser transport cutover.
        jwt: { issuer: getAuthIssuerUrl() },
        jwks: { keyPairConfig: AUTH_JWT_KEY_PAIR },
      }),
      lastLoginMethod(),
      apiKey([...API_KEY_PLUGIN_CONFIGS]),
      emailOTP({
        // Pin the code parameters explicitly rather than inheriting library
        // defaults, so a dependency upgrade cannot change them: 8 digits,
        // 5-minute expiry, 3 attempts before the code is invalidated, and
        // only a hash of the code stored. Codes stored before the hashed form
        // no longer verify; they expire within the 5-minute lifetime.
        otpLength: AUTH_EMAIL_CODE_LENGTH,
        expiresIn: EMAIL_OTP_LIFETIME_SECONDS,
        allowedAttempts: EMAIL_OTP_ALLOWED_ATTEMPTS,
        storeOTP: EMAIL_OTP_STORAGE,
        // Returning undefined falls back to the plugin's random generator
        // (`opts.generateOTP(...) || defaultOTPGenerator`), so every account
        // except the configured demo account keeps random codes.
        generateOTP: ({ email, type }) =>
          getDemoAccountOtpOverride({ email, type }),
        async sendVerificationOTP({ email, otp, type }, ctx) {
          await runEmailOtpRequestOnResponseSchedule({
            responseDelayMs: getEmailOtpMinimumResponseDuration({
              path: ctx?.path,
              runtimeMode: runtimeMode(),
              type,
            }),
            runRequest: async () => {
              const newAccountOtpAction = await getNewAccountEmailOtpAction({
                body: { email, type },
                path: ctx?.path ?? "",
                request: ctx?.request,
              });
              let audience: SignInCodeAudience;
              let lang: UiLocale;
              switch (newAccountOtpAction.type) {
                case NEW_ACCOUNT_EMAIL_OTP_ACTION.continue:
                  ({ audience, lang } = newAccountOtpAction);
                  break;
                case NEW_ACCOUNT_EMAIL_OTP_ACTION.suppressOtp:
                  // The endpoint still returns its ordinary success response.
                  // The shared response schedule avoids a fast-return timing
                  // signal when delivery is suppressed.
                  return;
                default:
                  newAccountOtpAction satisfies never;
                  panic(
                    `Unhandled new account otp action: ${String(newAccountOtpAction)}`,
                  );
              }

              if (isLocalDevOpen()) {
                // oxlint-disable-next-line no-console -- local development OTP echo (gated on the runtime opt-in; value printed verbatim by design)
                console.log(`[DEV] OTP for ${email}: ${otp} (type: ${type})`);
                stashDevOtp(email, otp);
                return;
              }

              if (getDemoAccountOtpOverride({ email, type }) !== undefined) {
                // The demo account's fixed code is shared out-of-band;
                // nothing to deliver. The shared response schedule above
                // keeps the timing indistinguishable from a real send.
                return;
              }

              if (!isTransactionalEmailConfigured()) {
                throw new APIError("BAD_REQUEST", {
                  message: "Email sign-in is not configured for this instance.",
                });
              }

              const outcome = await sendOTPEmail({ email, otp, type, lang });
              // Only the public code request is answered about its bounce.
              if (
                type === "sign-in" &&
                ctx?.path === SEND_VERIFICATION_OTP_PATH
              ) {
                await rememberSignInCodeSend({
                  store: getSignInCodeDeliveryStore(),
                  headers: ctx.headers,
                  outcome,
                  audience,
                });
              }
            },
          });
        },
      }),
      twoFactorWithSignInGate,
      // Must be registered after `twoFactorWithSignInGate` so its after-hook
      // runs after the two-factor hook has set the pending-challenge response.
      socialSignInTwoFactorRedirectPlugin,
      // Before the outcome log, so the log counts the redirect it settles.
      socialTokenExchangePlugin,
      // After the two-factor redirect, so it counts the response the browser
      // actually receives.
      socialSignInOutcomePlugin,
      organizationPlugin,
      createSsoSignInPlugin(),
      createScimProvisioningPlugin({
        credentialHashSecret: scimCredentialHashSecret(),
      }),
      scimRemovalAddressPlugin,
      // Holds the organization endpoints to the same SSO decision.
      createSsoOrganizationGuardPlugin(),
      createMemberInvitationSectionsPlugin(
        createAuthMiddleware,
        () => new Date(),
      ),
      createSignInCodeDeliveryPlugin(getSignInCodeDeliveryStore()),
      createOAuthConsentInfoPlugin([env.FRONTEND_URL, getAuthIssuerUrl()]),
      createStellaOAuthProvider(
        {
          loginPage: OAUTH_UI_LOGIN_PATH,
          consentPage: OAUTH_UI_CONSENT_PATH,
          scopes: [...MCP_OAUTH_SCOPES],
          resources: oauthResources,
          // The additive bridge/backfill owns resource creation and proves its
          // fixed point before this candidate runs. Runtime seeding would hide
          // a missed migration and add an owner-DB write to auth startup.
          resourceSeedMode: "none",
          enforcePerClientResources: true,
          // The agent clients' code sink is read server-side and never
          // navigated to. A local or test issuer serves it over loopback
          // `http:`, which the provider refuses for web clients unless this
          // accepts it; deployed issuers are https and never reach here.
          allowInsecureRedirectUri: (url) => url.href === getAgentRedirectUri(),
          clientRegistrationDefaultResources:
            getDefaultClientResourceIdentifiers(),
          clientRegistrationAllowedResources:
            getAllowedClientResourceIdentifiers(),
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,
          rateLimit: {
            token: AUTH_RATE_LIMITS.oauthToken,
            authorize: AUTH_RATE_LIMITS.oauthAuthorization,
            register: AUTH_RATE_LIMITS.oauthClientRegistration,
          },
          // Hosted MCP clients identify themselves by an https URL `client_id`
          // and skip per-user registration entirely. The transport resolves the
          // host once, refuses any non-public-routable answer, pins that address
          // for the connection, and never follows a redirect; resources and
          // scopes stay bound by the `clientMetadataDocument` registration rules
          // above, so such a client gets no more reach than a registered one.
          extensions: [
            {
              claims: {
                accessToken: async (input) => {
                  // Opaque access and refresh tokens decide SSO when their
                  // rows are written; a signed access token has no row, so
                  // the grant that signs one decides here. A refresh always
                  // writes the rotated refresh token, which decides in the
                  // transaction that ends the presented one, so a refused
                  // refresh leaves the grant ended. Introspection re-derives
                  // an opaque token's claims with no grant type.
                  let recorded:
                    | {
                        grant: Awaited<
                          ReturnType<typeof recordOAuthGrantingSession>
                        >;
                      }
                    | undefined;
                  let autoConnectClaims: Record<string, string> = {};
                  if (
                    input.grantType !== undefined &&
                    input.grantType !== "refresh_token" &&
                    input.user &&
                    input.referenceId !== undefined
                  ) {
                    const grantLookup = {
                      organizationId: brandPersistedOrganizationId(
                        input.referenceId,
                      ),
                      userId: brandPersistedUserId(input.user.id),
                      sessionId: input.sessionId ?? null,
                    };
                    // Claude auto-connect is the one grant an organization
                    // can exempt from its SSO and two-factor rules, by
                    // trusting the issuer; its token names that issuer, so
                    // each request with it is decided against the issuer's
                    // trust again. Who may connect an AI assistant has no
                    // exemption.
                    const rules = organizationGrantRules({
                      endpoint: input.ctx,
                      grantType: input.grantType,
                      organizationId: grantLookup.organizationId,
                      userId: grantLookup.userId,
                    });
                    const target = input.scopes.some(isAccountScope)
                      ? "account"
                      : "organization";
                    switch (rules.kind) {
                      case "enforced":
                        await refuseSignedAccessTokenUnlessSsoAdmits({
                          ...grantLookup,
                          authority:
                            input.grantType !== "authorization_code"
                              ? "service"
                              : target,
                        });
                        break;
                      case "auto_connect_exempt":
                        autoConnectClaims = {
                          [AUTO_CONNECT_ISSUER_CLAIM]: rules.trustedIssuerId,
                        };
                        break;
                      default:
                        rules satisfies never;
                        return panic("Unhandled organization grant rules");
                    }
                    await refuseGrantUnlessOrganizationAdmits(
                      { ...grantLookup, clientId: input.client.clientId },
                      tryGetCurrentAuthEndpointContext()?.request ?? null,
                      rules,
                    );
                    if (input.sessionId !== undefined) {
                      recorded = {
                        grant: await recordOAuthGrantingSession({
                          requiredScopes:
                            input.grantType === "authorization_code" &&
                            input.client.skipConsent !== true
                              ? input.scopes
                              : [],
                          clientId: input.client.clientId,
                          userId: input.user.id,
                          referenceId: input.referenceId,
                          sessionId: input.sessionId,
                        }),
                      };
                    }
                    if (input.grantType === "authorization_code") {
                      valueOrThrow(
                        admitOAuthCode({
                          granted: recorded?.grant?.scopes ?? null,
                          scopes: input.scopes,
                          skipConsent: input.client.skipConsent === true,
                        }),
                      );
                    }
                  }
                  const claims = await getServiceOAuthClaims(input);
                  if (Result.isError(claims)) {
                    const error = new APIError("FORBIDDEN", {
                      error: "unauthorized_client",
                      message: claims.error.message,
                    });
                    throw error;
                  }
                  return {
                    ...claims.value,
                    ...(await getOAuthGrantIdentityClaims(
                      input,
                      recorded,
                      findFirstPartyOAuthClient(
                        input.client.clientId,
                        getDeploymentVerifiedOAuthOrigins(),
                      )?.entry.brand === "stella_cli"
                        ? appSignInMethod
                        : undefined,
                    )),
                    ...autoConnectClaims,
                  };
                },
              },
            },
            {
              clientDiscovery: withStaleIfError(
                createCimdClientDiscovery({
                  fetchClientMetadataResource: withOwnClientDocuments(
                    fetchClientMetadataResource,
                  ),
                  onClientCreated: recordClientMetadataValidated,
                  onClientRefreshed: recordClientMetadataValidated,
                }),
              ),
            },
            // Claude auto-connect: a Claude organization's identity
            // assertion for a member, at the token endpoint.
            createAutoConnectGrantExtension({
              // Annotated: its body reads the auth instance this
              // configuration builds, so its type cannot be inferred.
              createAccount: async (
                email: NormalizedEmail,
              ): Promise<SafeId<"user">> =>
                brandPersistedUserId(
                  (
                    await getAuth().api.createAutoConnectUser({
                      body: { email },
                    })
                  ).id,
                ),
            }),
          ],
          customTokenResponseFields: async ({ scopes, verificationValue }) => {
            valueOrThrow(
              await admitStoredTokenCode({
                body: tryGetCurrentAuthEndpointContext()?.body,
                code: verificationValue,
                scopes,
              }),
            );
            return {};
          },
          accessTokenExpiresIn: ACCESS_TOKEN_EXPIRES_IN_SECONDS,
          refreshTokenExpiresIn: REFRESH_TOKEN_EXPIRES_IN,
          refreshTokenReuseInterval: REFRESH_TOKEN_REUSE_INTERVAL,
          clientReference: ({ session }) =>
            getSessionActiveOrganizationId(session),
          // `prompt=select_account` opens the organization step, which names
          // the signed-in account, offers to switch it and lists the
          // memberships to pick from; its continue step clears the prompt.
          // Without the prompt, account selection is never forced.
          selectAccount: {
            page: OAUTH_UI_ORGANIZATION_PATH,
            shouldRedirect: () => false,
          },
          postLogin: {
            page: OAUTH_UI_ORGANIZATION_PATH,
            shouldRedirect: async ({
              scopes,
              session,
              user,
            }): Promise<boolean> => {
              const needsOrganization = scopes.some(isMcpResourceScope);
              if (!needsOrganization) {
                return false;
              }

              const activeOrganizationId =
                getSessionActiveOrganizationId(session);
              // The organization page continues the authorization once the user
              // has picked; the provider asks this predicate again on that step,
              // so the pick itself has to end the redirect.
              if (activeOrganizationId && isOrganizationPageContinuation()) {
                return false;
              }

              // Read the memberships directly: an internal call to the
              // organization list endpoint carries no request method, so the
              // account plugins' organization rules cannot tell it is a read.
              // Only memberships the browser can open belong in the picker.
              const memberships = await readBounded(
                rootDb
                  .select({ organizationId: member.organizationId })
                  .from(member)
                  .innerJoin(
                    authSession,
                    and(
                      eq(authSession.id, session.id),
                      eq(authSession.userId, member.userId),
                    ),
                  )
                  .where(
                    and(
                      eq(member.userId, user.id),
                      sessionScopeAllowsOrganization(member.organizationId),
                    ),
                  ),
                1,
              );

              return (
                memberships.type === "overflow" ||
                memberships.rows.length !== 1 ||
                memberships.rows.at(0)?.organizationId !== activeOrganizationId
              );
            },
            consentReferenceId: async ({ scopes, session }) => {
              const needsOrganization = scopes.some(isMcpResourceScope);
              if (!needsOrganization) {
                return undefined;
              }

              const activeOrganizationId =
                getSessionActiveOrganizationId(session);
              if (!activeOrganizationId) {
                throw new APIError("BAD_REQUEST", {
                  error: "set_organization",
                  message:
                    "An organization must be selected before granting stella MCP access",
                });
              }
              const consentLookup = {
                organizationId:
                  brandPersistedOrganizationId(activeOrganizationId),
                userId: brandPersistedUserId(session.userId),
                sessionId: session.id,
              };
              await refuseConsentUnlessSsoAdmits({
                ...consentLookup,
                authority: scopes.some(isAccountScope)
                  ? "account"
                  : "organization",
              });
              await refuseConsentUnlessOrganizationAdmits(
                consentLookup,
                tryGetCurrentAuthEndpointContext()?.request ?? null,
              );

              return activeOrganizationId;
            },
          },
          customAccessTokenClaims: async ({ referenceId, user }) => {
            if (user) {
              requireDemoAccountAccess(
                checkConfiguredDemoAccountAccess({
                  email: user.email,
                  operation: "growth",
                }),
              );
            }
            if (!referenceId || !user) {
              return referenceId ? { org_id: referenceId } : {};
            }
            // The review account's tokens open its own organization only.
            requireReviewAccountAccess(
              checkConfiguredReviewAccountAccess({
                email: user.email,
                operation: REVIEW_ACCOUNT_OPERATION.session,
                organizationId: referenceId,
              }),
            );
            // `member_id` pins the token to the membership row that minted it,
            // so a later membership of the same user in the same organization
            // (removal followed by re-invitation) is a different identity.
            const row = await rootDb
              .select({ id: member.id })
              .from(member)
              .where(
                and(
                  eq(member.userId, user.id),
                  eq(member.organizationId, referenceId),
                ),
              )
              .limit(1)
              .then((rows) => rows.at(0));
            if (!row) {
              throw new APIError("FORBIDDEN", {
                message: "The user is not a member of this organization",
              });
            }
            return { org_id: referenceId, [MCP_MEMBER_ID_CLAIM]: row.id };
          },
        },
        {
          requestBudget: {
            storage: authRateLimitStorage,
            enabled: rateLimitEnabled,
            frameworkApi: requestBudgetFrameworkApi,
          },
          verifiedOrigins: getDeploymentVerifiedOAuthOrigins(),
          partnerResource: {
            url: getMcpResourceUrl(),
            isPartnerClient: isPartnerOAuthClient,
          },
        },
      ),
      // After the provider, whose own hook checks the request's signature.
      createOAuthConsentAnswerPlugin(
        [env.FRONTEND_URL, getAuthIssuerUrl()],
        valueOrThrow,
      ),
      oauthUiFragmentBridgePlugin,
      createSocialLinkHintPlugin(getOAuthState),
      createSessionTokenRedactionPlugin(createAuthMiddleware),
      createLapsedSignInAnswerPlugin(
        createAuthMiddleware,
        lapsedGrantStillAdmitted,
      ),
      // Last, so it records the answer every other hook has settled on.
      createAuthRefusalLogPlugin(createAuthMiddleware),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        markAuthRequestRoute(ctx);
        await signInRequestBudget(ctx);
        sessionLifetime.prepare(ctx.context);
        // Better Call gives pathless server-only operations the middleware path "/".
        if (!ctx.path || ctx.path === "/") {
          return undefined;
        }
        // First, so a refused request has reached nothing else.
        const consent = consentSessionLookup(ctx);
        valueOrThrow(
          await requireStoredSession({
            ctx,
            hasLiveSession: consent
              ? checkSessionForConsent(consent)
              : async (lookup) => {
                  const scope = await readLiveSessionScope(lookup);
                  if (!scope) {
                    return false;
                  }
                  rememberOrganizationSession(ctx, scope);
                  return true;
                },
          }),
        );
        valueOrThrow(await requirePageMember(ctx));
        if (demoConfig.email) {
          const body: unknown = ctx.body;
          const email = isRecord(body) ? body["email"] : undefined;
          if (
            typeof email === "string" &&
            isSessionCreatingAuthPath(ctx.path)
          ) {
            requireDemoAccountAccess(
              checkConfiguredDemoAccountAccess({ email, operation: "sign-in" }),
            );
          }
          if (
            ctx.path !== "/get-session" &&
            !isSessionCreatingAuthPath(ctx.path) &&
            ctx.path !== SEND_VERIFICATION_OTP_PATH
          ) {
            const { request, ...middlewareContext } = ctx;
            await demoSessionGuard({
              ...middlewareContext,
              ...(request ? { request } : {}),
            });
          }
          const requestedUserId = isRecord(body) ? body["userId"] : undefined;
          if (
            ctx.path === "/api-key/create" &&
            typeof requestedUserId === "string"
          ) {
            const account =
              await ctx.context.internalAdapter.findUserById(requestedUserId);
            if (!account) {
              throw new APIError("UNAUTHORIZED", { message: "Unauthorized" });
            }
            const access = checkDemoAccountOperation(account.email);
            if (Result.isError(access)) {
              throw new APIError("FORBIDDEN", {
                code: "account_access_unavailable",
                message: "This operation is unavailable for this account.",
              });
            }
          }
        }
        // Better Call supplies `/` to hooks for server-only, pathless helpers.
        if (ctx.path !== "/" && requiresHandoffStepUpForAuthPath(ctx.path)) {
          const current = await getAuthoritativeSessionFromCtx(ctx);
          if (typeof current?.session["originConsentId"] === "string") {
            refuseUntilSignIn();
          }
        }
        await assertSelfhostEmailOtpAllowed(ctx.path);
        if (ctx.path === "/unlink-account") {
          const session = await getAuthoritativeSessionFromCtx(ctx);
          valueOrThrow(
            await unlinkAccountWithConfirmation({
              session,
              body: ctx.body,
              request: ctx.request,
            }),
          );
          if (session) {
            dispatchAccountSecurityAlert({
              email: session.user.email,
              event: { type: "sign-in-method-unlinked" },
              dependencies: {
                isLocalDev: isLocalDevOpen,
                isTransactionalEmailConfigured,
                sendAlert: (recipient, alertEvent) => {
                  ctx.context.runInBackground(
                    sendAccountSecurityAlertNow({
                      userId: brandPersistedUserId(session.user.id),
                      email: recipient,
                      event: alertEvent,
                      request: ctx.request,
                    }),
                  );
                },
              },
            });
          }
          return ctx.json({ status: true });
        }
        const loopbackRegistration =
          resolveLoopbackClientRegistrationOverride(ctx);
        if (loopbackRegistration) {
          return loopbackRegistration;
        }

        const authoritative = valueOrThrow(
          await resolveAuthoritativeSessionForSensitiveAuthPath({
            ctx,
            resolveSession: async ({ path, request }) =>
              await getAuthoritativeSessionFromCtx({ ...ctx, path, request }),
          }),
        );
        // The endpoint goes by the session just read from storage, whose
        // organization can be newer than the browser's snapshot.
        valueOrThrow(await requirePageMember(ctx));
        // A change between the two session reads must stop before storage.
        if (consent) {
          valueOrThrow(consent.admit(ctx.context.session));
        }
        if (authoritative) {
          return authoritative;
        }

        if (!shouldHandleSelfhostBootstrapPath(ctx.path)) {
          return undefined;
        }

        await assertSelfhostBootstrapSignUp(ctx.body);
        return undefined;
      }),
      after: createAuthMiddleware(async (ctx) => {
        const twoFactorAlert = twoFactorCompletionAlertEvent(ctx.path);
        const activeSession = ctx.context.session;
        if (
          twoFactorAlert !== null &&
          activeSession !== null &&
          !(ctx.context.returned instanceof Error)
        ) {
          dispatchAccountSecurityAlert({
            email: activeSession.user.email,
            event: twoFactorAlert,
            dependencies: {
              isLocalDev: isLocalDevOpen,
              isTransactionalEmailConfigured,
              sendAlert: (recipient, alertEvent) => {
                ctx.context.runInBackground(
                  sendAccountSecurityAlertNow({
                    userId: brandPersistedUserId(activeSession.user.id),
                    email: recipient,
                    event: alertEvent,
                    request: ctx.request,
                  }),
                );
              },
            },
          });
        }
        const newSession = ctx.context.newSession;
        await sendNewDeviceNotice({
          path: ctx.path,
          newSession: newSession
            ? {
                user: {
                  id: toSafeId<"user">(newSession.user.id),
                  email: newSession.user.email,
                },
                session: {
                  id: newSession.session.id,
                  ipAddress: newSession.session.ipAddress,
                  userAgent: newSession.session.userAgent,
                  createdAt: newSession.session.createdAt,
                },
              }
            : null,
          dependencies: {
            findPreviousSessions: findOtherSessionDevices,
            requestReview: async (signIn) =>
              await sessionSignInStore().requestReview(signIn),
            sendNotice: ({
              userId,
              email,
              sessionId,
              device,
              ipAddress,
              createdAt,
            }: {
              userId: SafeId<"user">;
              email: string;
              sessionId: string;
              device: Parameters<typeof sendNewDeviceLoginEmail>[0]["device"];
              ipAddress: Parameters<
                typeof sendNewDeviceLoginEmail
              >[0]["ipAddress"];
              createdAt: Date;
            }) => {
              const lang = extractLangFromRequest(ctx.request);
              const formattedTime =
                getNewDeviceLoginDateTimeFormat(lang).format(createdAt);

              ctx.context.runInBackground(
                (async () => {
                  const delivered = await Result.tryPromise({
                    try: async () =>
                      await sendNewDeviceLoginEmail({
                        email,
                        device,
                        ipAddress,
                        location: readViewerLocation({
                          headers: ctx.request?.headers,
                          clientAddress: sealedRequestClientAddress(),
                        }),
                        time: formattedTime,
                        sessionsUrl: signInReviewUrl(sessionId),
                        lang,
                      }),
                    catch: (error) => error,
                  });
                  if (Result.isError(delivered)) {
                    await recordSecurityEmailDispatch({
                      userId,
                      kind: "new_device_sign_in",
                      outcome: "failed",
                    });
                    captureError(
                      delivered.error,
                      handlerErrorContext("lib.notified", {
                        source: "new-device-login-email",
                      }),
                    );
                    return;
                  }
                  const { outcome, providerMessageId } =
                    securityEmailOutcomeFromSend(delivered.value);
                  await recordSecurityEmailDispatch({
                    userId,
                    kind: "new_device_sign_in",
                    outcome,
                    providerMessageId,
                  });
                })(),
              );
            },
            isTransactionalEmailConfigured,
            isLocalDev: isLocalDevOpen,
            onError: (error) =>
              captureError(
                error,
                handlerErrorContext("lib.auth.notified_error", {
                  source: "new-device-login-hook",
                }),
              ),
          },
        });
      }),
    },
  });
  const instrumentedAuth = isLocalDevOpen()
    ? instrumentQueryOrigins(auth)
    : auth;
  return {
    ...instrumentedAuth,
    readLiveSessionScope,
    organizationCreateEndpoint: organizationPlugin.endpoints.createOrganization,
    organizationUpdateEndpoint: organizationPlugin.endpoints.updateOrganization,
  };
};

let _auth: ReturnType<typeof createAuth> | undefined;

export const getAuth = (): ReturnType<typeof createAuth> => {
  if (_auth) {
    return _auth;
  }
  _auth = createAuth();
  return _auth;
};

/** Read the rate-limit subject at the session validation boundary. */
export const resolveRateLimitSessionUserId = async (headers: Headers) => {
  const session = await getAuth().api.getSession({
    headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });
  return session ? toSafeId<"user">(session.user.id) : null;
};

export type { MemberRole } from "@/api/lib/member-roles";

type AuthSessionReadOptions = {
  headers: Headers | Record<string, string>;
  query?: {
    disableCookieCache: true;
    disableRefresh: true;
  };
  returnHeaders: true;
};
/** The caller's session; a request without a session credential skips the lookup. */
const readAuthSession = async (options: AuthSessionReadOptions) => {
  const auth = getAuth();
  const headers =
    options.headers instanceof Headers
      ? options.headers
      : new Headers(options.headers);
  const sessionCookie = await skippableSessionCookieOf(auth);
  if (
    sessionCookie !== null &&
    !carriesSessionCredential(headers, sessionCookie)
  ) {
    return { headers: new Headers(), response: null };
  }
  return await auth.api.getSession(options);
};
type AuthSessionReader = typeof readAuthSession;

const requestSessions = new WeakMap<Request, ReturnType<AuthSessionReader>>();

/**
 * The session a request carries, looked up once per request: the rate limit
 * reads it before the route's access check does. Nothing is kept for the next
 * request, and the access check still reads the stored row behind it.
 */
const readRequestSession = async (request: Request) =>
  await memoizePerRequest(
    requestSessions,
    request,
    async () =>
      await readAuthSession({ headers: request.headers, returnHeaders: true }),
  );

const requestAccessTokens = new WeakMap<
  Request,
  ReturnType<typeof authenticateApiAccessToken>
>();

/** The access token a request carries, verified once per request. */
const authenticateRequestAccessToken = async (
  request: Request,
  token: string,
) =>
  await memoizePerRequest(
    requestAccessTokens,
    request,
    async () =>
      await authenticateApiAccessToken(token, {
        reviewAccount: getReviewAccountConfig(),
        authServer: getAuth,
      }),
  );

/** Whether a request carries a session or an access token; nothing is checked. */
export const carriesUserCredential = async (
  request: Request,
): Promise<boolean> => {
  if (readAccessTokenBearer(request.headers) !== undefined) {
    return true;
  }
  if (!request.headers.has("cookie")) {
    return false;
  }
  const sessionCookie = await skippableSessionCookieOf(getAuth());
  return (
    sessionCookie === null ||
    carriesSessionCredential(request.headers, sessionCookie)
  );
};

/**
 * The user a request's credential proves, for budgets and never for access: a
 * signed session snapshot counts until it expires, also when its session was
 * ended meanwhile. A request with an access token is judged on it alone.
 */
export const readVerifiedUserId = async (
  request: Request,
): Promise<Result<SafeId<"user"> | null, unknown>> =>
  await Result.tryPromise(async () => {
    const token = readAccessTokenBearer(request.headers);
    if (token !== undefined) {
      const authenticated = await authenticateRequestAccessToken(
        request,
        token,
      );
      return authenticated.isOk()
        ? toSafeId<"user">(authenticated.value.userId)
        : null;
    }
    const { response } = await readRequestSession(request);
    return response === null ? null : toSafeId<"user">(response.user.id);
  });

/** What a member lookup needs of a session. */
type SessionOfMember = {
  readonly session: {
    readonly id: string;
    readonly activeOrganizationId?: string | null | undefined;
  };
  readonly user: { readonly id: string };
};

type GetSessionAndMemberAuthorizationOptions<TSession> = {
  getSession: (
    options: AuthSessionReadOptions,
  ) => Promise<{ headers: Headers; response: TSession | null }>;
  headers: Headers | Record<string, string>;
  responseHeaders: ResponseHeaders;
  workspaceId?: SafeId<"workspace"> | undefined;
};

const getSessionAndMemberAuthorization = async <
  TSession extends SessionOfMember,
>({
  getSession,
  headers,
  responseHeaders,
  workspaceId,
}: GetSessionAndMemberAuthorizationOptions<TSession>) => {
  const sessionResult = await Result.tryPromise(async () => {
    const resolved = await getSession({
      headers,
      returnHeaders: true,
    });
    appendSetCookieHeaders(responseHeaders, resolved.headers);
    return {
      current: resolved.response,
      refused: resolved.headers.has(SESSION_REFUSED_HEADER)
        ? ("ended_session" as const)
        : ("no_session" as const),
    };
  });

  const current = Result.isOk(sessionResult)
    ? sessionResult.value.current
    : null;
  const session = current?.session;
  const user = current?.user;
  const activeOrganizationId = getSessionActiveOrganizationId(session);

  const memberAuthorizationResult =
    session && user && activeOrganizationId
      ? await Result.tryPromise(async () => {
          const authorization = await resolveMemberAuthorization(
            {
              userId: toSafeId<"user">(user.id),
              organizationId: toSafeId<"organization">(activeOrganizationId),
              workspaceId,
              authentication: {
                kind: "browser_session",
                sessionId: session.id,
              },
            },
            rootDb,
          );

          if (!authorization || !isMemberRole(authorization.role)) {
            return null;
          }

          return {
            role: authorization.role,
            billingAccess: authorization.billingAccess,
            workspace: authorization.workspace,
            email: authorization.email,
            emailVerified: authorization.emailVerified,
            userDeleted: authorization.userDeleted,
            enrolledFeatureIds: authorization.enrolledFeatureIds,
            professionalUse: authorization.professionalUse,
            ssoAccess: authorization.ssoAccess,
            twoFactorAccess: authorization.twoFactorAccess,
            aiClientAccess: authorization.aiClientAccess,
          };
        })
      : Result.ok(null);

  return {
    sessionResult,
    memberAuthorizationResult,
  };
};

type AuthRejectionStatus = 401 | 403 | 404 | 500;

// Every access rejection carries the shared JSON error body, so a client can
// tell why it was refused and what to do next.
export const AUTH_REJECTION_BODY = {
  401: { code: "permission_denied", message: "Sign in to continue." },
  403: {
    code: "permission_denied",
    message: "Your role does not allow this action.",
  },
  404: { code: "not_found", message: "Matter not found." },
  500: { code: "internal_error", message: "Could not verify your session." },
} as const satisfies Record<
  AuthRejectionStatus,
  { code: string; message: string }
>;

const SESSION_READ_FAILED = failureSink({
  event: "auth.session_read_failed",
  expected: [],
});

/**
 * The 500 a request gets when its session or membership could not be read,
 * built from the read's failure so the request records why.
 */
export const authUnavailableAnswer = (cause: unknown) =>
  observedStatus(
    { sink: SESSION_READ_FAILED, cause },
    500,
    AUTH_REJECTION_BODY[500],
  );

/**
 * The rejection a signed-in account gets until it accepts the
 * professional-use statement; the web app answers it with the prompt.
 */
const PROFESSIONAL_USE_REJECTION_BODY = {
  code: PROFESSIONAL_USE_REQUIRED_CODE,
  message: "Accept the professional-use statement in stella to continue.",
} as const;

/**
 * The rejection a session gets from an organization that requires SSO when
 * none of its providers created the session. It refuses that organization
 * only: the session stays valid, and the web app offers SSO sign-in.
 */
const SSO_SIGN_IN_REJECTION_BODY = {
  code: SSO_SIGN_IN_REQUIRED_CODE,
  message: "This organization requires signing in with its SSO provider.",
} as const;

/**
 * The rejection a member gets from an organization that requires two-factor
 * until they set it up. It refuses that organization only: the session
 * stays valid, and the clients send the person to set it up.
 */
export const TWO_FACTOR_SETUP_REJECTION_BODY = {
  code: TWO_FACTOR_SETUP_REQUIRED_CODE,
  message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
} as const;

/**
 * Records a change to an organization's members or invitations, and what a
 * role change ended: by whoever made it, from their request; a change no
 * signed-in request made (provisioning) is the server's, with the changed
 * person accountable.
 */
const memberChangeAuditRecorder = ({
  organizationId,
  actorUserId,
  changedUserId,
  request,
}: {
  organizationId: SafeId<"organization">;
  actorUserId: string | undefined;
  changedUserId: SafeId<"user">;
  request: Request | undefined;
}): AuditRecorder => {
  if (actorUserId !== undefined && request !== undefined) {
    return createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId: brandPersistedUserId(actorUserId),
      request,
      server: null,
    });
  }
  // A session's change made without an HTTP request (a server-side call)
  // still names the administrator; only a change with no session at all is
  // the service's.
  const actor =
    actorUserId === undefined ? null : brandPersistedUserId(actorUserId);
  return async (tx, events) => {
    await recordAuditGroups({
      tx,
      groups: [
        {
          bindings: {
            organizationId,
            workspaceId: null,
            userId: actor ?? changedUserId,
            execution: {
              performer:
                actor === null
                  ? {
                      type: "service",
                      id: "organization_member_change",
                      name: null,
                    }
                  : { type: "user", id: actor },
              trigger: { type: "direct" },
            },
          },
          events: Array.isArray(events) ? events : [events],
        },
      ],
    });
  };
};

export const AI_CLIENT_ACCESS_REJECTION_BODY = {
  code: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  message: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
} as const;

const refusedCredentialOf = ({
  execution,
  grantedScopes,
}: {
  execution: AuditExecutionContext | undefined;
  grantedScopes: readonly string[] | undefined;
}): OrganizationRefusal["credential"] => {
  if (execution !== undefined) {
    return "server";
  }
  return grantedScopes === undefined ? "session" : "app_token";
};

/**
 * How validateAuth refuses a request. Only the professional-use, SSO and
 * two-factor refusals have bodies of their own; an app token refused a
 * route gets the shared 403, never a prompt.
 */
type ValidateAuthRefusal =
  | {
      statusCode: 401;
      /**
       * What did not hold: an app's access token, or the browser session. An
       * ended one is a session this server signed that is no longer stored,
       * or no longer a member's.
       */
      refused: "token" | "no_session" | "ended_session";
      body?: undefined;
    }
  | {
      statusCode: 403;
      body?:
        | typeof PROFESSIONAL_USE_REJECTION_BODY
        | typeof SSO_SIGN_IN_REJECTION_BODY
        | typeof ORGANIZATION_SCOPE_REFUSAL
        | typeof TWO_FACTOR_SETUP_REJECTION_BODY
        | typeof AI_CLIENT_ACCESS_REJECTION_BODY;
    }
  /** The page behind the request shows another member than the session. */
  | { statusCode: 412 }
  | { statusCode: 500; cause: unknown };

type ValidateAuthRejection = { ok: false } & ValidateAuthRefusal;

const rejectValidateAuth = (
  rejection: ValidateAuthRefusal,
): ValidateAuthRejection => ({
  ok: false,
  ...rejection,
});

/** The answer to a browser without a live session, before anything ran. */
export const refuseSession = (headers: ResponseHeaders) => {
  headers[SESSION_REFUSED_HEADER] = SESSION_REFUSED;
  return status(401, AUTH_REJECTION_BODY[401]);
};

/** A caller an access step admitted, or the answer refusing it. */
export type CallerOutcome<TCaller> =
  | { readonly ok: true; readonly caller: TCaller }
  | {
      readonly ok: false;
      readonly answer: HttpStatusResponse<
        number,
        { readonly code: string; readonly message: string }
      >;
    };

/** The organization open in the session of an account route's caller. */
export type ActiveOrganizationScope = {
  readonly signInScope: SessionScope;
  readonly type: "active-organization";
  readonly sessionId: string;
  /** Null for an account outside any organization. */
  readonly organizationId: SafeId<"organization"> | null;
};

export type SessionCaller = {
  readonly user: { readonly id: SafeId<"user">; readonly email: string };
  /** Only for a route whose config declares it: such a route is held to the
   *  organization its page shows, any other to the account alone. */
  readonly sessionScope?: ActiveOrganizationScope | undefined;
};

/** The scope of a route whose config declares it. */
export const declaredOrganizationScope = (
  scope: SessionCaller["sessionScope"],
): ActiveOrganizationScope =>
  scope ?? panic("The route does not declare the active organization");

export type SessionRouteAccess = HandoffAccessMetadata & {
  readonly sessionScope?: ActiveOrganizationScope["type"] | undefined;
};

/**
 * The caller's session while its stored row holds, or null, for a request no
 * member lookup follows (an account route). The cached snapshot supplies the
 * session itself; one indexed read checks the row behind it, instead of a
 * full uncached session load. A failed read rejects.
 */
const readLiveSession = async ({
  request,
  set,
}: Pick<RequestContext, "request" | "set">) => {
  const auth = getAuth();
  const { headers, response } = await readRequestSession(request);
  appendSetCookieHeaders(set.headers, headers);
  if (response === null) {
    return null;
  }
  const signInScope = await auth.readLiveSessionScope({
    sessionId: response.session.id,
    userId: toSafeId<"user">(response.user.id),
  });
  return signInScope ? { ...response, signInScope } : null;
};

export const authenticateSession = async (
  ctx: Pick<RequestContext, "request" | "routeEntry" | "set">,
  access: SessionRouteAccess,
): Promise<CallerOutcome<SessionCaller>> => {
  const { request, set } = ctx;
  const sessionResult = await Result.tryPromise(
    async () => await readLiveSession({ request, set }),
  );
  if (Result.isError(sessionResult)) {
    return { ok: false, answer: authUnavailableAnswer(sessionResult.error) };
  }
  if (sessionResult.value === null) {
    return { ok: false, answer: refuseSession(set.headers) };
  }
  const { session, user } = sessionResult.value;
  const userId = toSafeId<"user">(user.id);
  const activeOrganizationId = getSessionActiveOrganizationId(session);
  const sessionScope: SessionCaller["sessionScope"] =
    access.sessionScope === undefined
      ? undefined
      : {
          type: access.sessionScope,
          signInScope: sessionResult.value.signInScope,
          sessionId: session.id,
          organizationId:
            activeOrganizationId === undefined
              ? null
              : brandPersistedOrganizationId(activeOrganizationId),
        };
  const isPageElsewhere =
    sessionScope === undefined
      ? pageShowsAnotherUser(request.headers, { userId })
      : pageShowsAnotherMember(request.headers, {
          userId,
          organizationId: sessionScope.organizationId,
        });
  if (isPageElsewhere) {
    return { ok: false, answer: refusePageMember(ctx) };
  }
  if (
    sessionScope?.organizationId &&
    !admitsOrganization(sessionScope.signInScope, sessionScope.organizationId)
  ) {
    return { ok: false, answer: status(403, ORGANIZATION_SCOPE_REFUSAL) };
  }

  const stepUp = handoffStepUpRefusal({
    originConsentId: session.originConsentId ?? null,
    request,
    access,
  });
  if (stepUp !== undefined) {
    return { ok: false, answer: stepUp };
  }

  enrichRequestContext({
    posthogDistinctId: userId,
  });

  return {
    ok: true,
    caller: {
      user: {
        id: userId,
        email: user.email,
      },
      sessionScope,
    },
  };
};

/**
 * Structural subset of `rootDb` the bounded membership query needs. Tests can
 * pass their PGlite database without importing a test-only type here.
 */
type MemberAuthorizationDb = Pick<typeof rootDb, "select">;

const featureAccessColumns = (organizationId: SafeId<"organization">) => {
  const { enrolmentFeatureIds } = featureAccessReadPlan({ organizationId });
  return {
    emailVerified: authUser.emailVerified,
    userDeleted: sql<boolean>`${authUser.deletedAt} is not null`,
    // Fold enrolments into the member read only when a self-serve decision needs them.
    enrolledFeatureIds:
      enrolmentFeatureIds.length === 0
        ? sql<string[]>`'{}'::text[]`
        : sql<
            string[]
          >`coalesce((select array_agg(${featureEnrolments.featureId}) from ${featureEnrolments} where ${featureEnrolments.organizationId} = ${member.organizationId} and ${featureEnrolments.userId} = ${member.userId} and ${featureEnrolments.featureId} = ANY(${typedPgArray(enrolmentFeatureIds, "text")})), '{}')`,
  };
};

const resolveOrgMemberAuthorization = async (
  {
    organizationId,
    userId,
    authentication,
    aiClient = "not_ai_client",
    caseLawVisibility,
  }: Omit<MemberAuthorizationLookup, "workspaceId">,
  db: MemberAuthorizationDb,
): Promise<MemberAuthorization | null> => {
  const row = await db
    .select({
      memberId: member.id,
      role: member.role,
      billingAccess: member.billingAccess,
      email: authUser.email,
      image: authUser.image,
      name: authUser.name,
      ...featureAccessColumns(organizationId),
      ...professionalUseColumns,
      ...(caseLawVisibility === "local"
        ? { caseLawVisibilityRevision: caseLawVisibilityRevisionProjection() }
        : {}),
      ssoAccess: ssoAccessColumn(authentication),
      twoFactorAccess: twoFactorAccessColumn(authentication),
      aiClientAccess: aiClientAccessColumn(aiClient),
    })
    .from(member)
    .innerJoin(
      authUser,
      and(eq(authUser.id, member.userId), isNull(authUser.accessPauseId)),
    )
    .leftJoin(
      userProfessionalUseAcceptances,
      eq(userProfessionalUseAcceptances.userId, member.userId),
    )
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, organizationId),
        memberSessionCondition(authentication),
      ),
    )
    .limit(1)
    .then((rows) => rows.at(0));

  return row
    ? {
        memberId: row.memberId,
        email: row.email,
        image: row.image,
        name: row.name,
        role: row.role,
        billingAccess: row.billingAccess,
        workspace: null,
        emailVerified: row.emailVerified,
        userDeleted: row.userDeleted,
        enrolledFeatureIds: row.enrolledFeatureIds,
        ...(caseLawVisibility === "local"
          ? {
              caseLawVisibilityRevision:
                row.caseLawVisibilityRevision ??
                panic("Missing local case-law visibility revision"),
            }
          : {}),
        professionalUse: professionalUseStateOf(row),
        ssoAccess: ssoAccessOf(row.ssoAccess),
        twoFactorAccess: twoFactorAccessOf(row.twoFactorAccess),
        aiClientAccess: aiClientAccessOf(row.aiClientAccess),
      }
    : null;
};

export const resolveMemberAuthorization = async (
  {
    organizationId,
    userId,
    workspaceId,
    authentication,
    aiClient = "not_ai_client",
    caseLawVisibility,
  }: MemberAuthorizationLookup,
  db: MemberAuthorizationDb,
): Promise<MemberAuthorization | null> => {
  if (!workspaceId) {
    return await resolveOrgMemberAuthorization(
      {
        organizationId,
        userId,
        authentication,
        aiClient,
        ...(caseLawVisibility === undefined ? {} : { caseLawVisibility }),
      },
      db,
    );
  }

  const row = await db
    .select({
      memberId: member.id,
      email: authUser.email,
      image: authUser.image,
      name: authUser.name,
      role: member.role,
      billingAccess: member.billingAccess,
      workspaceId: workspaces.id,
      workspaceStatus: workspaces.status,
      ...featureAccessColumns(organizationId),
      ...professionalUseColumns,
      ssoAccess: ssoAccessColumn(authentication),
      twoFactorAccess: twoFactorAccessColumn(authentication),
      aiClientAccess: aiClientAccessColumn(aiClient),
    })
    .from(member)
    .innerJoin(
      authUser,
      and(eq(authUser.id, member.userId), isNull(authUser.accessPauseId)),
    )
    .leftJoin(
      userProfessionalUseAcceptances,
      eq(userProfessionalUseAcceptances.userId, member.userId),
    )
    .leftJoin(
      workspaces,
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.organizationId, member.organizationId),
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaces.id,
        ),
      ),
    )
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, organizationId),
        memberSessionCondition(authentication),
      ),
    )
    .limit(1)
    .then((rows) => rows.at(0));

  if (!row) {
    return null;
  }

  const featureFacts = {
    emailVerified: row.emailVerified,
    userDeleted: row.userDeleted,
    enrolledFeatureIds: row.enrolledFeatureIds,
    professionalUse: professionalUseStateOf(row),
    ssoAccess: ssoAccessOf(row.ssoAccess),
    twoFactorAccess: twoFactorAccessOf(row.twoFactorAccess),
    aiClientAccess: aiClientAccessOf(row.aiClientAccess),
  };
  if (row.workspaceId === null || row.workspaceStatus === null) {
    return {
      memberId: row.memberId,
      email: row.email,
      image: row.image,
      name: row.name,
      role: row.role,
      billingAccess: row.billingAccess,
      workspace: null,
      ...featureFacts,
    };
  }

  return {
    memberId: row.memberId,
    email: row.email,
    image: row.image,
    name: row.name,
    role: row.role,
    billingAccess: row.billingAccess,
    workspace: { id: row.workspaceId, status: row.workspaceStatus },
    ...featureFacts,
  };
};

type CredentialTwoFactorRefusal =
  /** A refused member resolves as no member, and the refusal is audited. */
  | "resolve_as_none"
  /** The authorization comes back refused; the caller answers the refusal. */
  | "caller_answers";

/**
 * Reads a credential's member and resolves one the two-factor requirement
 * refuses as none, audited.
 */
const answerCredentialTwoFactorRefusal = async (
  readAuthorization: () => Promise<MemberAuthorization | null>,
  {
    lookup,
    appToken,
    twoFactorRefusal,
  }: {
    lookup: Pick<
      CredentialMemberAuthorizationLookup,
      "organizationId" | "userId"
    >;
    appToken: boolean;
    twoFactorRefusal: CredentialTwoFactorRefusal;
  },
): Promise<MemberAuthorization | null> => {
  const authorization = await readAuthorization();
  if (
    authorization === null ||
    twoFactorRefusal === "caller_answers" ||
    !twoFactorRefuses(authorization.twoFactorAccess)
  ) {
    return authorization;
  }
  await recordTwoFactorRefusal({
    organizationId: lookup.organizationId,
    userId: lookup.userId,
    surface: "credential_lookup",
    // An app token names its grant whether or not a session granted it.
    credential: appToken ? "app_token" : "credential",
    request: null,
    server: null,
  });
  return null;
};

/**
 * {@link resolveMemberAuthorization} for a credential boundary (a registry
 * key, a desktop or phone action, an app's token, work the server started)
 * that resolves an identity before any request scope exists. By default a
 * member the organization's two-factor requirement refuses resolves as no
 * member, so no such boundary can admit them by not asking.
 */
export const resolveCredentialMemberAuthorization = async (
  { appGrant, ...lookup }: CredentialMemberAuthorizationLookup,
  {
    twoFactorRefusal = "resolve_as_none",
  }: { twoFactorRefusal?: CredentialTwoFactorRefusal } = {},
): Promise<MemberAuthorization | null> =>
  await answerCredentialTwoFactorRefusal(
    async () =>
      await resolveMemberAuthorization(
        {
          ...lookup,
          authentication:
            appGrant === undefined
              ? { kind: "credential" }
              : { kind: "app_grant", ...appGrant },
        },
        rootDb,
      ),
    { lookup, appToken: appGrant !== undefined, twoFactorRefusal },
  );

/**
 * {@link resolveCredentialMemberAuthorization} for the boundaries that answer
 * the organization's two-factor refusal themselves (an app's access token on
 * a route, MCP): the authorization comes back with its `twoFactorAccess`,
 * refused or not.
 */
export const resolveCredentialMemberAdmission = async (
  lookup: CredentialMemberAuthorizationLookup,
): Promise<MemberAuthorization | null> =>
  await resolveCredentialMemberAuthorization(lookup, {
    twoFactorRefusal: "caller_answers",
  });

/**
 * The signed-in account's own professional-use state, read on the owner
 * connection: the request role has no access to acceptances.
 */
export const readAccountProfessionalUse = async (
  userId: SafeId<"user">,
): Promise<UserProfessionalUseState> =>
  await readUserProfessionalUse(rootDb, userId);

type ActiveOrganizationCaller = {
  userId: SafeId<"user">;
  scope: ActiveOrganizationScope;
};

/** The caller's membership of the organization their session has open. The
 *  route has read that session already, so it is not read again. */
const readActiveOrganizationMember = async ({
  userId,
  scope: { organizationId, sessionId },
}: ActiveOrganizationCaller) => {
  const { memberAuthorizationResult } = await getSessionAndMemberAuthorization({
    getSession: async () =>
      await Promise.resolve({
        headers: new Headers(),
        response: {
          session: { id: sessionId, activeOrganizationId: organizationId },
          user: { id: userId },
        },
      }),
    headers: new Headers(),
    responseHeaders: {},
  });
  return Result.isError(memberAuthorizationResult)
    ? await Promise.reject(memberAuthorizationResult.error)
    : memberAuthorizationResult.value;
};

/**
 * How the active organization's two-factor requirement applies to this
 * session, the same decision its organization routes get. A session with no
 * active organization, or one it no longer belongs to, has none to meet.
 * Read by the account's own status route, which no organization gates, so
 * a refused member can always learn what to do next.
 */
export const readActiveOrganizationTwoFactorAccess = async (
  caller: ActiveOrganizationCaller,
): Promise<
  TwoFactorAccess & {
    professionalUse?: UserProfessionalUseState | undefined;
    role?: MemberRole | undefined;
  }
> => {
  const authorization = await readActiveOrganizationMember(caller);
  return authorization === null
    ? { status: TWO_FACTOR_ACCESS_STATUS.notRequired }
    : {
        ...authorization.twoFactorAccess,
        professionalUse: authorization.professionalUse,
        role: authorization.role,
      };
};

/**
 * Whether the caller still belongs to the organization their session is
 * scoped to. A session with no active organization answers `true`: an account
 * still in onboarding belongs to none yet. Membership alone answers this; the
 * SSO requirement is read but refuses only organization routes, which resolve
 * it themselves.
 */
export const isActiveOrganizationMember = async (
  caller: ActiveOrganizationCaller,
): Promise<boolean> =>
  caller.scope.organizationId === null ||
  (await readActiveOrganizationMember(caller)) !== null;

/**
 * Whether a user's user-channel SSE streams may still receive events: the
 * membership every stream needs, and which browser sessions among
 * `sessionIds` are live (an app token's stream has none to check). One
 * statement answers both. Reads through the owner connection for the same
 * reason the workspace audience does: event delivery must be able to evaluate
 * a member whose access was just removed and who can no longer open an
 * RLS-scoped request of their own.
 */
export const resolveUserRealtimeAuthorization = async (
  {
    organizationId,
    sessionIds,
    userId,
  }: {
    organizationId: SafeId<"organization">;
    sessionIds: readonly string[];
    userId: SafeId<"user">;
  },
  db: MemberAuthorizationDb,
): Promise<UserConnectionAudience> => {
  const uniqueSessionIds = [...new Set(sessionIds)];

  // The member row comes back once per live session, or once with no session
  // when none is live, so a member is never lost to the join.
  const rows = await db
    .select({ sessionId: authSession.id })
    .from(member)
    .leftJoin(
      authSession,
      and(
        eq(authSession.userId, member.userId),
        inArray(authSession.id, uniqueSessionIds),
        liveSessionPredicate(new Date(), authSession),
        // A session the organization's SSO or two-factor requirement
        // refuses is not live for its streams, so they close as the
        // requirement takes effect.
        ssoAdmitsSession(member.organizationId),
        twoFactorAdmitsSession(member.organizationId),
      ),
    )
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .limit(Math.max(1, uniqueSessionIds.length));

  return {
    member: rows.length > 0,
    liveSessionIds: new Set(
      rows.flatMap(({ sessionId }) => (sessionId === null ? [] : [sessionId])),
    ),
  };
};

type WorkspaceRealtimeAudienceLookup = {
  sessionIds: readonly string[];
  workspaceId: SafeId<"workspace">;
};

/**
 * Resolve the current audience for one workspace event in a single bounded
 * authorization query. This deliberately reads through the owner connection:
 * event delivery is a system boundary that must evaluate every connected user,
 * including users whose membership was just removed and can no longer open an
 * RLS-scoped request of their own.
 */
export const resolveWorkspaceRealtimeAudience = async (
  { sessionIds, workspaceId }: WorkspaceRealtimeAudienceLookup,
  db: MemberAuthorizationDb,
) => {
  const uniqueSessionIds = [...new Set(sessionIds)];
  if (uniqueSessionIds.length === 0) {
    return new Set<string>();
  }

  const rows = await db
    .select({ sessionId: authSession.id })
    .from(member)
    .innerJoin(
      authSession,
      and(
        eq(authSession.userId, member.userId),
        inArray(authSession.id, uniqueSessionIds),
        liveSessionPredicate(new Date(), authSession),
        ssoAdmitsSession(member.organizationId),
        twoFactorAdmitsSession(member.organizationId),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.organizationId, member.organizationId),
        eq(workspaces.status, WORKSPACE_STATUS.active),
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaces.id,
        ),
      ),
    )
    .limit(uniqueSessionIds.length);

  return new Set(rows.map((row) => row.sessionId));
};

/**
 * The event stream's connection authorizers, both on the owner connection for
 * the reasons given on each resolver.
 */
export const realtimeAuthorizers = {
  sessions: readCurrentLiveSseSessions,
  user: async (
    lookup: Parameters<typeof resolveUserRealtimeAuthorization>[0],
  ) => await resolveUserRealtimeAuthorization(lookup, rootDb),
  workspace: async (lookup: WorkspaceRealtimeAudienceLookup) =>
    await resolveWorkspaceRealtimeAudience(lookup, rootDb),
};

/**
 * Per-request memoization of the member resolution.
 *
 * Gates that run ahead of a route (feature access, capability requests) and
 * the route's own access step read the same caller; memoizing per request
 * makes that one session, member-role and org-settings lookup however many
 * of them ask. The cache is a `WeakMap` keyed on the
 * raw `Request` object: it never survives past the request that created
 * it (no explicit eviction needed) and never leaks across requests, so a
 * revoked session is still re-checked in full on the very next request.
 *
 * `resolveValidateAuth`'s return type is intentionally left for TypeScript
 * to infer (no hand-written `ValidateAuthValue`/`ValidateAuthResolution`
 * annotation). `scopedDb`/`safeDb` come from the membership-scoped database
 * factories, which are generic over the concrete transaction type; annotating
 * the resolve's return type with e.g. `ReturnType<typeof createMembershipScopedDb>`
 * collapses that generic to its default constraint (a minimal structural
 * type used only so test PGlite databases satisfy it) instead of the
 * concrete transaction type this call site actually infers from `rlsDb`.
 * Letting inference flow keeps the real (wide) transaction type, which is
 * what every handler's `ctx.scopedDb`/`ctx.safeDb` callback expects.
 */
type ResolveRequestMemberOptions = {
  getSession?: AuthSessionReader | undefined;
  request: Request;
  /** The matched route pattern, which decides whether an API access token may open it. */
  route: string | undefined;
  server: Parameters<typeof createAuditRecorder>[0]["server"];
  initialWorkspaceId: SafeId<"workspace"> | null;
  responseHeaders: ResponseHeaders;
};

type FeatureAccessFacts = Pick<
  MemberAuthorization,
  "email" | "emailVerified" | "userDeleted" | "enrolledFeatureIds"
>;

/**
 * The caller's feature-access snapshot from the facts the member lookup read.
 * A deleted account keeps neither identity nor enrolments, exactly as the
 * standalone resolver treats a membership whose user is deleted.
 */
export const featureAccessSnapshotFromAuthorization = ({
  organizationId,
  userId,
  authorization,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  authorization: FeatureAccessFacts;
}) =>
  buildFeatureAccessSnapshot({
    organizationId,
    userId,
    identity: authorization.userDeleted
      ? null
      : {
          email: authorization.email,
          emailVerified: authorization.emailVerified,
        },
    enrolments: authorization.userDeleted
      ? []
      : authorization.enrolledFeatureIds.map((featureId) => ({
          featureId,
          organizationId,
          userId,
        })),
  });

// Keep the concrete transaction in named declarations without expanding the
// full database schema into every caller type.
type AuthScopedDb = ReturnType<
  typeof createMembershipScopedDb<TransactionOf<typeof rlsDb>>
>;
type AuthSafeDb = ReturnType<
  typeof createMembershipSafeDb<TransactionOf<typeof rlsDb>>
>;

/** Membership-scoped handles for one credential member's request authority. */
export const createAuthDatabases = (
  databaseIdentity: Parameters<
    typeof createMembershipScopedDb<TransactionOf<typeof rlsDb>>
  >[1],
): { scopedDb: AuthScopedDb; safeDb: AuthSafeDb } => ({
  scopedDb: createMembershipScopedDb(rlsDb, databaseIdentity),
  safeDb: createMembershipSafeDb(rlsDb, databaseIdentity),
});

type AuthWorkspaceAccessOptions = {
  initialAccess: {
    workspaceId: SafeId<"workspace">;
    workspace: AccessibleWorkspace | null;
  } | null;
  loadWorkspace: (
    workspaceId: SafeId<"workspace">,
    ownerDb: MemberAuthorizationDb,
  ) => Promise<AccessibleWorkspace | null>;
  onAuthorizedWorkspace: (workspaceId: SafeId<"workspace">) => void;
};

/** `ownerDb` is the owner connection, handed to `loadWorkspace` for target lookups. */
const createAuthWorkspaceAccess = (
  {
    initialAccess,
    loadWorkspace,
    onAuthorizedWorkspace,
  }: AuthWorkspaceAccessOptions,
  ownerDb: MemberAuthorizationDb,
) => {
  const accessPromises = new Map<
    SafeId<"workspace">,
    Promise<AccessibleWorkspace | null>
  >();
  if (initialAccess) {
    accessPromises.set(
      initialAccess.workspaceId,
      Promise.resolve(initialAccess.workspace),
    );
  }
  return async (
    workspaceId: SafeId<"workspace">,
  ): Promise<AccessibleWorkspace | null> => {
    let access = accessPromises.get(workspaceId);
    if (!access) {
      access = loadWorkspace(workspaceId, ownerDb);
      accessPromises.set(workspaceId, access);
    }
    const workspace = await access;
    if (workspace) {
      onAuthorizedWorkspace(workspace.id);
    }
    return workspace;
  };
};

const readOrganizationWorkspaces = async (
  scopedDb: AuthScopedDb,
  organizationId: SafeId<"organization">,
): Promise<AccessibleWorkspace[]> => {
  const outcome = await scopedDb(
    async (tx) => await readAuthorizedWorkspaces(tx, { organizationId }),
  );
  if (outcome.isErr()) {
    const { error } = outcome;
    throw error;
  }
  return outcome.value.workspaces;
};

const hasSyntheticSessionAuthority = async (current: {
  session: { id: string };
  user: { id: string };
}) => {
  const sessionId = current.session.id;
  const userId = brandPersistedUserId(current.user.id);
  return (
    !isSyntheticSessionPrincipal({ sessionId, principalId: userId }) ||
    (await ownerSyntheticSessionAuthorityReader({ sessionId, userId })) !== null
  );
};

/**
 * A member a credential proved. Built only here, by the request resolvers,
 * and for chat work the server starts (`lib/chat/server-started-member.ts`),
 * which proves the member from a fresh membership lookup; the
 * `server-started-member` ownership row confines both this type and
 * `resolveValidateAuth`.
 */
export type ResolvedIdentity = {
  userId: SafeId<"user">;
  email: string;
  sessionId: string;
  /** Set when the browser session came from an MCP web handoff. */
  originConsentId: string | null;
  /** Keeps a stream authorized when no browser session backs the request. */
  stream?: SseStreamBinding;
  /** The scopes an app's access token was granted; absent for a session. */
  grantedScopes?: readonly string[];
  organizationId: SafeId<"organization">;
  authorization: { role: MemberRole } & Pick<
    MemberAuthorization,
    | "workspace"
    | "billingAccess"
    | "email"
    | "image"
    | "name"
    | "emailVerified"
    | "userDeleted"
    | "enrolledFeatureIds"
    | "professionalUse"
    | "ssoAccess"
    | "twoFactorAccess"
    | "aiClientAccess"
  >;
};

type IdentityResolution =
  { ok: true; identity: ResolvedIdentity } | ValidateAuthRejection;

const resolveSessionIdentity = async ({
  request,
  getSession = async () => await readRequestSession(request),
  initialWorkspaceId,
  responseHeaders,
}: Omit<
  ResolveRequestMemberOptions,
  "route" | "server"
>): Promise<IdentityResolution> => {
  const { sessionResult, memberAuthorizationResult } =
    await getSessionAndMemberAuthorization({
      getSession,
      headers: request.headers,
      responseHeaders,
      workspaceId: initialWorkspaceId ?? undefined,
    });

  if (Result.isError(sessionResult)) {
    return {
      ok: false,
      statusCode: 500,
      cause: sessionResult.error,
    };
  }
  const { current, refused } = sessionResult.value;
  const session = current?.session;
  const user = current?.user;
  const rawOrgId = session?.activeOrganizationId;

  if (!session || !user || !rawOrgId) {
    return { ok: false, statusCode: 401, refused };
  }

  if (!(await hasSyntheticSessionAuthority({ session, user }))) {
    return { ok: false, statusCode: 401, refused: "ended_session" };
  }

  if (Result.isError(memberAuthorizationResult)) {
    return {
      ok: false,
      statusCode: 500,
      cause: memberAuthorizationResult.error,
    };
  }

  const authorization = memberAuthorizationResult.value;
  if (!authorization) {
    return { ok: false, statusCode: 401, refused: "ended_session" };
  }
  if (
    pageShowsAnotherMember(request.headers, {
      userId: user.id,
      organizationId: rawOrgId,
    })
  ) {
    return { ok: false, statusCode: 412 };
  }
  return {
    ok: true,
    identity: {
      userId: toSafeId<"user">(user.id),
      email: user.email,
      sessionId: session.id,
      originConsentId: session.originConsentId ?? null,
      organizationId: toSafeId<"organization">(rawOrgId),
      authorization,
    },
  };
};

/**
 * An API access token opens the route only when the route admits it, and
 * only on the membership it was issued under: a member removed and added
 * again does not inherit an earlier grant. Restricted accounts are held to
 * the same limits as on MCP.
 */
const resolveAccessTokenIdentity = async ({
  token,
  request,
  route,
  initialWorkspaceId,
  responseHeaders,
}: Omit<ResolveRequestMemberOptions, "getSession" | "server"> & {
  token: string;
}): Promise<IdentityResolution> => {
  const authenticated = await authenticateRequestAccessToken(request, token);
  if (Result.isError(authenticated)) {
    if (authenticated.error.reason === "unavailable") {
      return { ok: false, statusCode: 500, cause: authenticated.error };
    }
    responseHeaders["www-authenticate"] = 'Bearer error="invalid_token"';
    return { ok: false, statusCode: 401, refused: "token" };
  }
  const tokenSession = authenticated.value;
  if (!isApiResourceClient(tokenSession.clientId)) {
    responseHeaders["www-authenticate"] = 'Bearer error="invalid_token"';
    return { ok: false, statusCode: 401, refused: "token" };
  }
  enrichRequestContext({ nativeApp: true });
  const admission = admitApiAccessTokenRoute({
    client: isMobileAppClient(tokenSession.clientId) ? "mobile" : undefined,
    method: request.method,
    route,
    scopes: tokenSession.scopes,
  });
  if (!admission.admitted) {
    // A missing scope is the person's to grant; a closed route is ours.
    if (admission.reason !== "scope" && route !== undefined) {
      observeFailure(
        new NativeAppRouteClosedError({
          message: "A stella app called a route closed to its token",
        }),
        {
          sink: NATIVE_APP_ROUTE_CLOSED,
          ctx: { method: request.method, route },
          request,
          scope: {
            type: "request",
            method: request.method,
            routeTemplate: route,
          },
        },
      );
    }
    responseHeaders["www-authenticate"] = 'Bearer error="insufficient_scope"';
    return { ok: false, statusCode: 403 };
  }

  const userId = toSafeId<"user">(tokenSession.userId);
  const organizationId = toSafeId<"organization">(tokenSession.organizationId);
  // Single sign-on covers the token only through the session that granted it.
  const appGrant = {
    sessionId: tokenSession.credential.grantSessionId ?? null,
    grantId: tokenSession.credential.grantId ?? null,
    autoConnectIssuerId: tokenSession.credential.autoConnectIssuerId ?? null,
  };
  // The two-factor refusal is answered by resolveValidateAuth, with its body.
  const authorizationResult = await Result.tryPromise(
    async () =>
      await resolveCredentialMemberAdmission({
        userId,
        organizationId,
        workspaceId: initialWorkspaceId ?? undefined,
        appGrant,
        // Answered by resolveValidateAuth, with its body.
        aiClient: oauthClientAiClientLookup(tokenSession.clientId),
      }),
  );
  if (Result.isError(authorizationResult)) {
    return { ok: false, statusCode: 500, cause: authorizationResult.error };
  }
  const authorization = authorizationResult.value;
  if (
    !authorization ||
    !isMemberRole(authorization.role) ||
    authorization.memberId !== tokenSession.memberId
  ) {
    responseHeaders["www-authenticate"] = 'Bearer error="invalid_token"';
    return { ok: false, statusCode: 401, refused: "token" };
  }
  // The monitoring principal signs in through its own controlled sessions
  // only; an app grant would outlive revoking them.
  if (
    isSyntheticPrincipal({ userId, organizationId, email: authorization.email })
  ) {
    responseHeaders["www-authenticate"] = 'Bearer error="invalid_token"';
    return { ok: false, statusCode: 401, refused: "token" };
  }
  const accountAccess = checkDemoAccountOperation(authorization.email).andThen(
    () =>
      checkReviewAccountOrganization({
        email: authorization.email,
        organizationId,
      }),
  );
  if (Result.isError(accountAccess)) {
    return { ok: false, statusCode: 403 };
  }
  return {
    ok: true,
    identity: {
      userId,
      email: authorization.email,
      // No browser session exists; handlers that log a session id see which
      // app the request came from instead.
      sessionId: `oauth-client:${tokenSession.clientId}`,
      // An app's token is never a handoff session.
      originConsentId: null,
      grantedScopes: tokenSession.scopes,
      // An event stream holds while this token still authenticates on the
      // membership it was issued under: a genuine rejection ends it, an
      // outage leaves it to the next sweep.
      stream: {
        kind: "credential",
        revalidate: async () => {
          const again = await authenticateApiAccessToken(token, {
            reviewAccount: getReviewAccountConfig(),
            authServer: getAuth,
          });
          if (Result.isError(again)) {
            return again.error.reason === "rejected"
              ? false
              : await Promise.reject(again.error);
          }
          const current = await resolveCredentialMemberAuthorization({
            userId,
            organizationId,
            workspaceId: undefined,
            appGrant,
            aiClient: oauthClientAiClientLookup(tokenSession.clientId),
          });
          return (
            current?.memberId === tokenSession.memberId &&
            !aiClientRefuses(current.aiClientAccess)
          );
        },
      },
      organizationId,
      authorization: { ...authorization, role: authorization.role },
    },
  };
};

type ResolveValidateAuthOptions = {
  identity: ResolvedIdentity;
  initialWorkspaceId: SafeId<"workspace"> | null;
  request: Request;
  server: ResolveRequestMemberOptions["server"];
  /**
   * How the member's audit events say the work started, when not by the
   * member's own request (the server sending a message they queued).
   */
  execution?: AuditExecutionContext;
};

/**
 * The organization's refusals of a member it otherwise admits, recorded
 * once per window: two-factor, which admits a member only once they have
 * set it up or through its own identity provider (session and app token
 * alike; the account's other organizations are unaffected, and the account
 * security endpoints that set it up are not organization routes), and an
 * app's token when the app is an AI assistant the organization does not
 * allow this member to connect (a browser session is never one).
 */
const organizationMemberRefusal = async ({
  authorization,
  organizationId,
  userId,
  credential,
  request,
  server,
}: {
  authorization: Pick<
    MemberAuthorization,
    "twoFactorAccess" | "aiClientAccess"
  >;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  credential: OrganizationRefusal["credential"];
  request: Request;
  server: ResolveRequestMemberOptions["server"];
}): Promise<
  | typeof TWO_FACTOR_SETUP_REJECTION_BODY
  | typeof AI_CLIENT_ACCESS_REJECTION_BODY
  | null
> => {
  const refusal = {
    organizationId,
    userId,
    surface: "route",
    credential,
    request,
    server,
  } as const;
  if (twoFactorRefuses(authorization.twoFactorAccess)) {
    await recordTwoFactorRefusal(refusal);
    return TWO_FACTOR_SETUP_REJECTION_BODY;
  }
  if (aiClientRefuses(authorization.aiClientAccess)) {
    await recordAiClientRefusal(refusal);
    return AI_CLIENT_ACCESS_REJECTION_BODY;
  }
  return null;
};

const callerUserFromAuthorization = (
  userId: SafeId<"user">,
  email: string,
  authorization: Pick<MemberAuthorization, "image" | "name">,
): SessionMemberCaller["user"] => ({
  id: userId,
  email,
  ...(authorization.image === undefined ? {} : { image: authorization.image }),
  ...(authorization.name === undefined ? {} : { name: authorization.name }),
});

/**
 * The member context handlers read, from an identity a credential proved:
 * the professional-use gate, the role, feature access, organization
 * settings, the member's own scoped connections, matter access and the audit
 * recorder. Every way a member is proved builds it here, so none of them can
 * hand a handler a context the others would not.
 */
export const resolveValidateAuth = async ({
  execution,
  identity,
  initialWorkspaceId,
  request,
  server,
}: ResolveValidateAuthOptions) => {
  const {
    authorization,
    email,
    organizationId: activeOrganizationId,
    originConsentId,
    sessionId,
    stream,
    grantedScopes,
    userId,
  } = identity;
  // A signed-in account uses the product only once it has accepted the
  // professional-use statement, whether it signed in here or in the browser
  // that granted an app its token. An account created where it was not
  // shown (agent provisioning, the operator command) accepts on its first
  // interactive sign-in. MCP and machine credentials never resolve here.
  switch (authorization.professionalUse.status) {
    case PROFESSIONAL_USE_STATUS.accepted:
      break;
    case PROFESSIONAL_USE_STATUS.required:
      return rejectValidateAuth({
        statusCode: 403,
        body: PROFESSIONAL_USE_REJECTION_BODY,
      });
    default:
      authorization.professionalUse satisfies never;
      return panic("Unhandled professional-use state");
  }
  // An organization that requires SSO admits only a session one of its
  // providers created; every other organization of the account is
  // unaffected, and nothing here ends the session.
  switch (authorization.ssoAccess.status) {
    case SSO_ACCESS_STATUS.notRequired:
    case SSO_ACCESS_STATUS.satisfied:
    case SSO_ACCESS_STATUS.notEvaluated:
      break;
    case SSO_ACCESS_STATUS.outsideScope:
      return rejectValidateAuth({
        statusCode: 403,
        body: ORGANIZATION_SCOPE_REFUSAL,
      });
    case SSO_ACCESS_STATUS.signInRequired:
      return rejectValidateAuth({
        statusCode: 403,
        body: SSO_SIGN_IN_REJECTION_BODY,
      });
    default:
      authorization.ssoAccess.status satisfies never;
      return panic("Unhandled SSO access state");
  }
  const memberRefusal = await organizationMemberRefusal({
    authorization,
    organizationId: activeOrganizationId,
    userId,
    credential: refusedCredentialOf({ execution, grantedScopes }),
    request,
    server,
  });
  if (memberRefusal !== null) {
    return rejectValidateAuth({ statusCode: 403, body: memberRefusal });
  }
  const { role } = authorization;
  const memberRole = sessionMemberRole(role, authorization.billingAccess);
  // Feature access comes from the member lookup above, so gated routes and
  // handlers reuse it instead of resolving it with queries of their own.
  const featureAccessSnapshot = featureAccessSnapshotFromAuthorization({
    organizationId: activeOrganizationId,
    userId,
    authorization,
  });

  enrichRequestContext({
    posthogDistinctId: userId,
    organizationId: activeOrganizationId,
  });

  // Resolve lazily on first AI consumer so non-AI authenticated requests avoid
  // loading organization AI settings, member AI eligibility, and instance-model checks.
  const orgSettings = createOrgAISettingsGetter(
    async () =>
      await loadOrgSettingsForAuth(rootDb, {
        organizationId: activeOrganizationId,
        userId,
      }),
  );

  // Preserve the bounded workspace authorization already proved by the
  // membership lookup for the lifetime of this request's transactions. This
  // matters for operations such as self-removal: later statements must finish
  // their cleanup and audit work after the membership row is deleted.
  const serverValidatedWorkspaceIds = authorization.workspace
    ? [authorization.workspace.id]
    : [];
  const validatedWorkspaceIdSet = new Set(serverValidatedWorkspaceIds);
  const pinServerValidatedWorkspaceId = (
    workspaceId: SafeId<"workspace">,
  ): boolean => {
    if (!validatedWorkspaceIdSet.has(workspaceId)) {
      return false;
    }
    if (!serverValidatedWorkspaceIds.includes(workspaceId)) {
      serverValidatedWorkspaceIds.push(workspaceId);
    }
    return true;
  };
  const databaseIdentity = {
    featureAccessSnapshot,
    organizationId: activeOrganizationId,
    serverValidatedWorkspaceIds,
    userId,
    deadline: TRANSACTION_DEADLINE.request,
  };
  const { scopedDb, safeDb } = createAuthDatabases(databaseIdentity);

  let accessibleWorkspacesPromise: Promise<AccessibleWorkspace[]> | null = null;
  const getAccessibleWorkspaces = async (): Promise<AccessibleWorkspace[]> => {
    accessibleWorkspacesPromise ??= readOrganizationWorkspaces(
      scopedDb,
      activeOrganizationId,
    ).then((items) => {
      for (const workspace of items) {
        validatedWorkspaceIdSet.add(workspace.id);
      }
      return items;
    });
    return await accessibleWorkspacesPromise;
  };

  let activeWorkspaceIdsPromise: Promise<SafeId<"workspace">[]> | null = null;
  const getActiveWorkspaceIds = async (): Promise<SafeId<"workspace">[]> => {
    activeWorkspaceIdsPromise ??= getAccessibleWorkspaces().then((items) => {
      const activeWorkspaceIds: SafeId<"workspace">[] = [];
      for (const item of items) {
        if (workspaceIsVisible(item.status)) {
          activeWorkspaceIds.push(item.id);
        }
      }
      return activeWorkspaceIds;
    });
    return await activeWorkspaceIdsPromise;
  };

  const getWorkspaceAccess = createAuthWorkspaceAccess(
    {
      initialAccess: initialWorkspaceId
        ? {
            workspaceId: initialWorkspaceId,
            workspace: authorization.workspace,
          }
        : null,
      loadWorkspace: async (
        workspaceId: SafeId<"workspace">,
        ownerDb: MemberAuthorizationDb,
      ) => {
        if (accessibleWorkspacesPromise) {
          const items = await accessibleWorkspacesPromise;
          return items.find((item) => item.id === workspaceId) ?? null;
        }
        // The lookup that admitted this request already decided its SSO
        // access; this read answers matter access only.
        const targetAuthorization = await resolveMemberAuthorization(
          {
            organizationId: activeOrganizationId,
            userId,
            workspaceId,
            authentication: { kind: "credential" },
          },
          ownerDb,
        );
        return targetAuthorization?.workspace?.id === workspaceId
          ? targetAuthorization.workspace
          : null;
      },
      onAuthorizedWorkspace: (workspaceId: SafeId<"workspace">) => {
        // Keep only proved targets available to later transactions in this request.
        validatedWorkspaceIdSet.add(workspaceId);
        pinServerValidatedWorkspaceId(workspaceId);
      },
    },
    rootDb,
  );

  const recorderBindings = {
    organizationId: activeOrganizationId,
    workspaceId: null,
    userId,
    request,
    server,
    ...(execution === undefined ? {} : { execution }),
  };

  const caller: SessionMemberCaller = {
    templateSkills: { type: "member" },
    user: callerUserFromAuthorization(userId, email, authorization),
    session: {
      id: sessionId,
      activeOrganizationId,
      originConsentId,
      ...(stream === undefined ? {} : { stream }),
      ...(grantedScopes === undefined ? {} : { grantedScopes }),
    },
    getActiveWorkspaceIds,
    getAccessibleWorkspaces,
    getWorkspaceAccess,
    pinServerValidatedWorkspaceId,
    scopedDb,
    safeDb,
    memberRole,
    featureAccessSnapshot,
    getOrgAISettings: orgSettings,
    recordAuditEvent: createAuditRecorder(recorderBindings),
    createAuditRecorder: (opts) =>
      createAuditRecorder({
        ...recorderBindings,
        ...(opts?.execution ? { execution: opts.execution } : {}),
        workspaceId:
          opts && "workspaceId" in opts ? (opts.workspaceId ?? null) : null,
      }),
  };
  return { ok: true as const, value: caller };
};

const resolveRequestMember = async ({
  getSession,
  request,
  route,
  server,
  initialWorkspaceId,
  responseHeaders,
}: ResolveRequestMemberOptions) => {
  // Told apart by shape, never by fallback: a request carrying a JWT bearer
  // is judged on that token alone, so a rejected token cannot fall through to
  // a browser session that happens to ride along.
  const accessToken = readAccessTokenBearer(request.headers);
  const resolved =
    accessToken === undefined
      ? await resolveSessionIdentity({
          getSession,
          request,
          initialWorkspaceId,
          responseHeaders,
        })
      : await resolveAccessTokenIdentity({
          token: accessToken,
          request,
          route,
          initialWorkspaceId,
          responseHeaders,
        });
  if (!resolved.ok) {
    return resolved;
  }
  return await resolveValidateAuth({
    identity: resolved.identity,
    initialWorkspaceId,
    request,
    server,
  });
};

/** The member a browser session proved for this request. */
export type ValidateAuthValue = SessionMemberCaller;

type ValidateAuthResolution = Awaited<ReturnType<typeof resolveRequestMember>>;

const createRequestAuthResolver = (getSession?: AuthSessionReader) => {
  const validateAuthResolutionCache = new WeakMap<
    Request,
    Promise<ValidateAuthResolution>
  >();

  return async ({
    params,
    query,
    request,
    route,
    server,
    set,
  }: Pick<RequestContext, "request" | "route" | "server" | "set"> & {
    // Read only as workspace-id sources, so a pre-validation transform context fits too.
    params: unknown;
    query: unknown;
  }) =>
    await memoizePerRequest(
      validateAuthResolutionCache,
      request,
      async () =>
        await resolveRequestMember({
          getSession,
          request,
          route,
          server,
          initialWorkspaceId: readInitialWorkspaceId(params, query),
          responseHeaders: set.headers,
        }),
    );
};

/** Share the request's authorization with gates that must run before validation. */
export const resolveRequestAuth = createRequestAuthResolver();

const bindWorkspaceRecorder = (
  ctx: {
    session: { activeOrganizationId: SafeId<"organization"> };
    user: { id: SafeId<"user"> };
    request: Request;
    server: Parameters<typeof createAuditRecorder>[0]["server"];
  },
  workspaceId: SafeId<"workspace">,
) => {
  const recorderBindings = {
    organizationId: ctx.session.activeOrganizationId,
    workspaceId,
    userId: ctx.user.id,
    request: ctx.request,
    server: ctx.server,
  };

  return {
    recordAuditEvent: createAuditRecorder(recorderBindings),
    createAuditRecorder: (opts?: {
      execution?: AuditExecutionContext;
      workspaceId?: SafeId<"workspace"> | null;
    }) =>
      createAuditRecorder({
        ...recorderBindings,
        ...(opts?.execution ? { execution: opts.execution } : {}),
        workspaceId:
          opts && "workspaceId" in opts
            ? (opts.workspaceId ?? null)
            : workspaceId,
      }),
  };
};

/**
 * Member access for a request: a signed-in member of the active organization,
 * with the request-scoped databases and lookups every org handler uses.
 */
export const createMemberAuthenticator = ({
  getSession,
}: { getSession?: AuthSessionReader } = {}) => {
  const resolveAuth = getSession
    ? createRequestAuthResolver(getSession)
    : resolveRequestAuth;

  return async (
    ctx: Pick<
      RequestContext,
      "request" | "route" | "routeEntry" | "server" | "set" | "params" | "query"
    >,
    access: HandoffAccessMetadata,
  ): Promise<CallerOutcome<ValidateAuthValue>> => {
    const result = await resolveAuth(ctx);
    if (!result.ok && result.statusCode === 401 && result.refused !== "token") {
      return { ok: false, answer: refuseSession(ctx.set.headers) };
    }
    if (!result.ok && result.statusCode === 412) {
      return { ok: false, answer: refusePageMember(ctx) };
    }
    if (!result.ok) {
      return {
        ok: false,
        answer:
          result.statusCode === 500
            ? authUnavailableAnswer(result.cause)
            : status(
                result.statusCode,
                result.body ?? AUTH_REJECTION_BODY[result.statusCode],
              ),
      };
    }
    const stepUp = handoffStepUpRefusal({
      originConsentId: result.value.session.originConsentId,
      request: ctx.request,
      access,
    });
    return stepUp === undefined
      ? { ok: true, caller: result.value }
      : { ok: false, answer: stepUp };
  };
};

export const authenticateMember = createMemberAuthenticator();

export type {
  MemberCaller,
  SessionMemberCaller,
  WorkspaceCaller,
} from "@/api/lib/auth/member-caller";

/**
 * Matter access for a member: the matter the validated `:workspaceId` names
 * must be one the member may use, in a status the route admits. Its audit
 * recorder defaults to that matter.
 */
export const authorizeWorkspace = async (
  memberCaller: MemberCaller,
  { request, server }: Pick<RequestContext, "request" | "server">,
  workspaceId: SafeId<"workspace">,
  admitted: WorkspaceStatusAccess,
): Promise<CallerOutcome<WorkspaceCaller>> => {
  const workspace = await memberCaller.getWorkspaceAccess(workspaceId);
  if (!workspace) {
    await observeMatterMiss(
      {
        userId: memberCaller.user.id,
        organizationId: memberCaller.session.activeOrganizationId,
        workspaceId,
        surface: "http",
      },
      memberCaller.scopedDb,
    );
  }
  if (!admitsWorkspaceStatus(workspace?.status, admitted)) {
    return { ok: false, answer: status(404, AUTH_REJECTION_BODY[404]) };
  }
  return {
    ok: true,
    caller: {
      workspaceId,
      ...bindWorkspaceRecorder(
        {
          session: memberCaller.session,
          user: memberCaller.user,
          request,
          server,
        },
        workspaceId,
      ),
    },
  };
};

export const issueDesktopAccountGrant = async (
  options: Omit<CreateDesktopLinkGrantOptions, "db">,
) => await createDesktopLinkGrant({ ...options, db: rootDb });

export const claimDesktopAccountGrant = async (
  options: Omit<ConsumeDesktopLinkGrantOptions, "db">,
) => await consumeDesktopLinkGrant({ ...options, db: rootDb });

type SetMemberBillingAccessOptions = {
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
  targetMemberId: string;
  /**
   * The caller's scoped transaction. The application role may update only
   * `billing_access` (and the member's own navigation state) on a membership
   * of the active organization; the actor's authority is rechecked under the
   * row locks.
   */
  safeDb: SafeDb;
  billingAccess: boolean;
  recordAuditEvent: AuditRecorder;
};

export const setMemberBillingAccess = async ({
  organizationId,
  actorUserId,
  targetMemberId,
  safeDb,
  billingAccess,
  recordAuditEvent,
}: SetMemberBillingAccessOptions) =>
  (
    await safeDb(async (tx) => {
      const rows = await lockMemberBillingAccessRows({
        tx,
        organizationId,
        actorUserId,
        targetMemberId,
      });
      const actor = rows.find((row) => row.userId === actorUserId);
      if (
        !actor ||
        !isMemberRole(actor.role) ||
        !hasManagementPermission(
          memberSessionAuthority(actor.role, actor.billingAccess),
          {
            member: ["update"],
          },
        )
      ) {
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      }
      const target = rows.find((row) => row.id === targetMemberId);
      if (!target) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: MEMBER_BILLING_ACCESS_REFUSAL_CODE.memberNotFound,
            message: "Member not found",
          }),
        );
      }
      if (target.billingAccess === billingAccess) {
        return Result.ok({ memberId: target.id, billingAccess });
      }
      await tx
        .update(member)
        .set({ billingAccess })
        .where(
          and(
            eq(member.id, target.id),
            eq(member.organizationId, organizationId),
          ),
        );
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        changes: {
          billingAccess: { old: target.billingAccess, new: billingAccess },
        },
        metadata: { field: "memberBillingAccess", memberId: target.id },
      });
      return Result.ok({ memberId: target.id, billingAccess });
    })
  ).andThen((result) => result);
