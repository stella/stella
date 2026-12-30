import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SnapshotSafeDb } from "@/api/db/scoped";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import type { AuditExecutionContext, AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import type { TurnPlacement } from "@/api/lib/chat/run-target";
import type { TemplateSkillAccess } from "@/api/lib/docx/ai-skill-tools";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import type { SseStreamBinding } from "@/api/lib/sse";
import type { McpSession } from "@/api/mcp/auth";

/**
 * A chat turn the server starts as the member, with no request of theirs:
 * the next message they queued (`handlers/chat/queue/chat-queue-drain.ts`,
 * with the revision the sender read), or their turn stopped by a usage limit
 * on their computer, sent again once it reset
 * (`handlers/chat/limit-reminder/limit-resume.ts`). The turn's acceptance
 * takes what it names, once.
 *
 * It runs at `placement`, where the server found it could run before starting
 * it, whatever the thread stores by then. That is no choice of the member's: a
 * target they named is in the send itself.
 */
export type ServerStartedChatTurn = {
  readonly placement: TurnPlacement;
  /** Called when lock-time acceptance refuses because the thread moved. */
  readonly onPlaceChanged?: (() => void) | undefined;
} & (
  | {
      readonly type: "queue";
      readonly queuedMessageId: SafeId<"chatMessage">;
      readonly revision: number;
    }
  | {
      readonly type: "limit-resume";
      readonly failedTurnId: SafeId<"chatTurn">;
    }
);

/** Builds a recorder whose events default to another matter (or none). */
export type AuditRecorderFactory = (opts?: {
  execution?: AuditExecutionContext;
  workspaceId?: SafeId<"workspace"> | null;
}) => AuditRecorder;

/**
 * A member of the active organization, with the databases and lookups every
 * org handler uses. A browser session proves one for a REST request; an MCP
 * session proves one for a capability call. Handlers are written against
 * this type, so both transports hand them the same thing.
 */
export type MemberCaller = {
  readonly templateSkills: TemplateSkillAccess;
  /** Lazily resolves organization AI settings once per caller when an AI path needs them. */
  readonly getOrgAISettings: () => Promise<Readonly<OrgSettingsForAuth>>;
  readonly user: {
    readonly id: SafeId<"user">;
    readonly email: string;
    readonly image?: string | null | undefined;
    readonly name?: string | null | undefined;
  };
  readonly session: {
    /** The browser session, or `null` for a credential that has none (MCP). */
    readonly id: string | null;
    readonly credentialType?: NonNullable<McpSession["credential"]>["type"];
    readonly activeOrganizationId: SafeId<"organization">;
    /**
     * What keeps an event stream this caller opens authorized when no
     * browser session backs it (an app's access token).
     */
    readonly stream?: SseStreamBinding;
    /**
     * The OAuth scopes of the credential, over REST or MCP, for a handler
     * whose consent depends on the request rather than its route (an upload's
     * purpose, the result types a search returns). Absent for a browser
     * session, which acts as the person directly.
     */
    readonly grantedScopes?: readonly string[];
    /**
     * Set only when the server starts a chat turn as the member. No request
     * can carry it.
     */
    readonly serverStartedTurn?: ServerStartedChatTurn;
  };
  readonly featureAccessSnapshot?: FeatureAccessSnapshot;
  readonly scopedDb: ScopedDb;
  readonly safeDb: SnapshotSafeDb;
  /** Resolve non-deleting workspace IDs only when an operation spans matters. */
  readonly getActiveWorkspaceIds: () => Promise<SafeId<"workspace">[]>;
  /** Resolve every accessible workspace only when status metadata is needed. */
  readonly getAccessibleWorkspaces: () => Promise<AccessibleWorkspace[]>;
  /** Resolve one workspace by primary key without expanding the access set. */
  readonly getWorkspaceAccess: (
    workspaceId: SafeId<"workspace">,
  ) => Promise<AccessibleWorkspace | null>;
  /** Preserve only a workspace whose access this request already proved. */
  readonly pinServerValidatedWorkspaceId: (
    workspaceId: SafeId<"workspace">,
  ) => boolean;
  /** The member's role, attenuated by the credential's own grants. */
  readonly memberRole: AuthorizedMemberRole;
  /**
   * Records an audit row in the supplied transaction. Identity fields
   * (org/user/IP/UA) are bound from the request; workspaceId defaults to
   * the matter a workspace route names, or null, and each event can still
   * override it.
   */
  readonly recordAuditEvent: AuditRecorder;
  /**
   * Builds a recorder with an overridden default workspaceId, for helpers
   * that don't receive the handler ctx (cross-workspace operations, shared
   * copy/move utilities).
   */
  readonly createAuditRecorder: AuditRecorderFactory;
};

/**
 * A member signed in through a browser session, which always has an id, and
 * whose member lookup always decided feature access.
 */
export type SessionMemberCaller = MemberCaller & {
  readonly session: {
    readonly id: string;
    /** The MCP consent a web link opened this session from, if one did. */
    readonly originConsentId: string | null;
  };
  readonly featureAccessSnapshot: FeatureAccessSnapshot;
};

/** The matter a workspace route names, proven for its member. */
export type WorkspaceCaller = {
  readonly workspaceId: SafeId<"workspace">;
  readonly recordAuditEvent: AuditRecorder;
  readonly createAuditRecorder: AuditRecorderFactory;
};
