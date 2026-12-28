import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { UserProfessionalUseState } from "@/api/lib/auth/professional-use";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  AiClientAccess,
  AiClientLookup,
} from "@/api/lib/db/ai-client-access";
import type { SsoAccess } from "@/api/lib/db/sso-access";
import type { TwoFactorAccess } from "@/api/lib/db/two-factor-access";

/**
 * How the caller proved who they are. A browser session is read together
 * with its member, so a session that is no longer stored or live has none.
 * The kind also decides whether an organization's single sign-on requirement
 * is evaluated: a browser session is held to it through the provider that
 * created the session. Every other credential (an app's access token, a
 * machine key, work the server started) is not evaluated against it yet. The
 * two-factor requirement is evaluated for every kind; the kind decides only
 * what counts as single sign-on: the live browser session itself; for an
 * app's token, the session that granted it (`app_grant`, its row live or
 * expired, as when the token was issued or refreshed); for any other
 * credential, an identity the account holds from the organization's
 * provider. An app's token Claude auto-connect obtained names the trusted
 * issuer it came through (`autoConnectIssuerId`), which stands in for
 * two-factor while the organization still trusts that issuer.
 */
export type MemberAuthentication =
  | { kind: "browser_session"; sessionId: string }
  | ({ kind: "app_grant" } & AppGrantAuthentication)
  | { kind: "credential" };

/** What an app's token names about the grant behind it. */
type AppGrantAuthentication = {
  readonly sessionId: string | null;
  readonly grantId: string | null;
  readonly autoConnectIssuerId: string | null;
};

/**
 * Resolve the user's organization role and, when the route already carries a
 * workspace ID, that single workspace's status. Both branches are bounded to
 * one row; request authentication never expands the full access set.
 */
export type MemberAuthorizationLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId?: SafeId<"workspace"> | undefined;
  authentication: MemberAuthentication;
  /**
   * Whether the caller is an AI assistant the organization's policy decides
   * (`aiClientAccess`). A credential boundary must state it
   * ({@link CredentialMemberAuthorizationLookup}); left out, the lookup is
   * a browser session's, which is never one, and reads `not_evaluated` at
   * no cost.
   */
  aiClient?: AiClientLookup | undefined;
  /** Project the case-law revision when this connection owns the corpus. */
  caseLawVisibility?: "local" | undefined;
};

/**
 * The lookup a credential boundary makes; see {@link MemberAuthentication}.
 * Every credential states whether it is an AI assistant, so no new
 * credential path is exempt from the organization's policy by leaving it
 * out: `not_ai_client` is right only for stella's own surfaces (a
 * first-party app, a desktop or phone action, work the server or a stella
 * agent run started).
 */
export type CredentialMemberAuthorizationLookup = Omit<
  MemberAuthorizationLookup,
  "authentication" | "aiClient"
> & {
  aiClient: AiClientLookup;
  /** Present for an app's token: what it names about the grant behind it. */
  appGrant?: AppGrantAuthentication | undefined;
};

export type MemberAuthorization = {
  memberId: string;
  email: string;
  image?: string | null | undefined;
  name?: string | null | undefined;
  /** Raw DB value; callers validate it with isMemberRole. */
  role: string;
  billingAccess: boolean;
  workspace: AccessibleWorkspace | null;
  /**
   * Feature-access facts read in the same statement, so gated routes decide
   * feature access without a query of their own.
   */
  emailVerified: boolean;
  userDeleted: boolean;
  enrolledFeatureIds: readonly string[];
  caseLawVisibilityRevision?: string | undefined;
  /**
   * The account's professional-use state, read in the same statement: a
   * signed-in session requires `accepted`.
   */
  professionalUse: UserProfessionalUseState;
  /**
   * The organization's SSO requirement against this caller, read in the same
   * statement: `sign_in_required` refuses this organization only.
   */
  ssoAccess: SsoAccess;
  /**
   * The organization's two-factor requirement against this caller, read in
   * the same statement: `setup_required` refuses this organization only.
   */
  twoFactorAccess: TwoFactorAccess;
  /**
   * The organization's AI assistant policy against this caller, read in the
   * same statement when the lookup is made for an assistant:
   * `not_allowed` refuses that assistant this organization only.
   */
  aiClientAccess: AiClientAccess;
};

export type ResolveCredentialMemberAuthorization = (
  lookup: CredentialMemberAuthorizationLookup,
) => Promise<MemberAuthorization | null>;
