import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { attenuateSafeDb, attenuateScopedDb } from "@/api/db/scoped";
import type { AuthorizedToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { SOFT_LAW_READ_SURFACE } from "@/api/lib/legal-search/soft-law-serving";
import {
  credentialPermissionsForContext,
  memberBillingAccess,
  roleForDisplay,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";
import type { McpChatTurn } from "@/api/mcp/chat-facts";
import type { McpRequestResources } from "@/api/mcp/context";
import { createWorkspaceAccessBoundary } from "@/api/mcp/workspace-access-boundary";

/**
 * Everything a chat request has already resolved that an `McpRequestResources`
 * needs. These are the same values `getChatTools` threads into the execution
 * tools today (`chat-tools.ts`), just gathered into one shape. Typed against the
 * adapter's own contract (not chat's live types) so this step can widen inputs
 * without touching live chat.
 */
export type ChatRegistryContextDeps = {
  testDependencies?: McpRequestResources["testDependencies"];
  /** The turn's own chat; a tool that reads it panics where it is missing. */
  chatTurn?: McpChatTurn | undefined;
  /** The version of the open document that is on screen, if one is open. */
  shownVersion?: ShownVersion | undefined;
  onShownVersionRead?: McpRequestResources["onShownVersionRead"];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  userEmail: string;
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  memberRole: AuthorizedMemberRole;
  /**
   * Pin a workspace into the request's RLS identity only when request auth
   * already proved it accessible. Projected mutations need this to finish
   * cleanup after operations such as removing the caller's own membership.
   */
  pinServerValidatedWorkspaceId?:
    ((workspaceId: SafeId<"workspace">) => boolean) | undefined;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  /**
   * The request's authorized workspace set. `getChatTools` already resolves
   * this via `resolveToolWorkspaceIds` (pins intersected with the accessible
   * set), so it is the correct source for `accessibleWorkspaceIds`.
   */
  toolWorkspaceIds: AuthorizedToolWorkspaceIds;
  /**
   * Optional, like chat's own `getChatTools` param. Read tools do not mutate,
   * so there is nothing to audit today; it is threaded through so any future
   * logging inside a projected handler is not silently dropped, and defaults to
   * a no-op when chat does not supply one.
   */
  recordAuditEvent?: AuditRecorder | undefined;
  /**
   * The real status of each authorized matter. Required, and never defaulted:
   * a matter without a status here is refused by every write tool's
   * `ensureActiveWorkspace` gate, so an archived matter can never read as
   * active because a caller forgot to pass it.
   */
  workspaceStatusById: ReadonlyMap<string, AccessibleWorkspace["status"]>;
};

// oxlint-disable-next-line typescript/promise-function-async -- read tools never record audit events; this returns a resolved promise directly, and `async` would only add a redundant wrapper with nothing to await (which `require-await` then rejects)
const NO_OP_AUDIT_RECORDER: AuditRecorder = () => Promise.resolve();

const deriveWorkspaceStatusMap = ({
  toolWorkspaceIds,
  workspaceStatusById,
}: ChatRegistryContextDeps): Map<string, AccessibleWorkspace["status"]> => {
  const statusById = new Map<string, AccessibleWorkspace["status"]>();
  for (const workspaceId of toolWorkspaceIds) {
    const status = workspaceStatusById.get(workspaceId);
    if (status !== undefined) {
      statusById.set(workspaceId, status);
    }
  }
  return statusById;
};

/**
 * Project a chat request's already-resolved session/workspace state onto the
 * `McpRequestResources` the registry handlers expect. A thin mapping, not a new
 * resolution path: no DB query, no membership lookup.
 *
 * Scope/feature gating is deliberately NOT applied here. MCP dispatch gates a
 * tool on its `ToolScope` (the caller's OAuth scope) and its
 * `DeploymentFeatureFlag` (a deploy flag). OAuth scopes have no meaning for a
 * session-authed chat turn: reaching `getChatTools` already means the request
 * passed the coarser workspace/role authorization that governs reads, so scope
 * gating is dropped. Feature-flag gating still matters (a tool's backing surface
 * can be off on this deployment) and is re-checked in the orchestrator, not
 * here, where the tool name is known.
 */
const hasExcludedWorkspace = (
  workspaceStatusById:
    ReadonlyMap<string, AccessibleWorkspace["status"]> | undefined,
  allowedWorkspaceIds: ReadonlySet<string>,
): boolean =>
  workspaceStatusById !== undefined &&
  [...workspaceStatusById.keys()].some(
    (statusKey) => !allowedWorkspaceIds.has(statusKey),
  );

export const buildMcpContextFromChat = (
  deps: ChatRegistryContextDeps,
): McpRequestResources => {
  const accessibleWorkspaceIds = [...deps.toolWorkspaceIds];
  const workspaceAccessBoundary = createWorkspaceAccessBoundary(
    accessibleWorkspaceIds,
  );
  const isWorkspaceScopeNarrowed = hasExcludedWorkspace(
    deps.workspaceStatusById,
    workspaceAccessBoundary.accessibleWorkspaceIdSet,
  );
  const safeDb = isWorkspaceScopeNarrowed
    ? attenuateSafeDb(deps.safeDb, accessibleWorkspaceIds)
    : deps.safeDb;
  const scopedDb = isWorkspaceScopeNarrowed
    ? attenuateScopedDb(deps.scopedDb, accessibleWorkspaceIds)
    : deps.scopedDb;
  const accessibleWorkspaceStatusById = deriveWorkspaceStatusMap(deps);
  const requestPinServerValidatedWorkspaceId =
    deps.pinServerValidatedWorkspaceId;
  const pinServerValidatedWorkspaceId = requestPinServerValidatedWorkspaceId
    ? workspaceAccessBoundary.bindWorkspacePin(
        requestPinServerValidatedWorkspaceId,
      )
    : undefined;
  return {
    softLawReadSurface: SOFT_LAW_READ_SURFACE.chat,
    chatTurn: deps.chatTurn ?? null,
    shownVersion: deps.shownVersion,
    onShownVersionRead: deps.onShownVersionRead,
    featureAccessSnapshot: deps.featureAccessSnapshot,
    ...(deps.testDependencies === undefined
      ? {}
      : { testDependencies: deps.testDependencies }),
    accessibleWorkspaceIds,
    accessibleWorkspaceIdSet: workspaceAccessBoundary.accessibleWorkspaceIdSet,
    accessibleWorkspaceStatusById,
    // Reconstructed from the authorized id set + status map; chat never
    // dispatches the generic capability path, so this is unread on this surface.
    accessibleWorkspaces: [...accessibleWorkspaceStatusById].map(
      ([id, status]) => ({ id: brandPersistedWorkspaceId(id), status }),
    ),
    // A session-authed chat turn carries no OAuth scopes; the generic capability
    // path (the only reader of grantedScopes) is never reached from chat.
    grantedScopes: [],
    memberRole: roleForDisplay(deps.memberRole),
    billingAccess: memberBillingAccess(deps.memberRole),
    credentialPermissions: credentialPermissionsForContext(deps.memberRole),
    organizationId: deps.organizationId,
    pinServerValidatedWorkspaceId,
    recordAuditEvent: deps.recordAuditEvent ?? NO_OP_AUDIT_RECORDER,
    safeDb,
    scopedDb,
    // Chat reaches third-party services only through its native tools. A
    // registry handler run from a chat script, which has no outbound approval,
    // or as a projected write holds no permit, so it cannot send to one.
    thirdPartyOutboundPermit: undefined,
    userId: deps.userId,
    userEmail: deps.userEmail,
  };
};
