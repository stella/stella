/**
 * Shared principal builder for security tests.
 *
 * Security tests must construct MCP caller contexts through the same
 * production authorization and RLS database builders that serve live traffic
 * (`resolveMemberAuthorization`, `featureAccessSnapshotFromAuthorization`,
 * `createMcpOperationDatabases`, `loadAccessibleMcpWorkspaces`,
 * `filterUsableMcpWorkspaces`, `createWorkspaceAccessBoundary`), rather than
 * assembling partial contexts with `asTestRaw<AuthorizedMcpRequestContext>` or
 * pairing a membership-scoped database with a narrowed workspace list.
 */

import { panic, Result } from "better-result";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { TRANSACTION_DEADLINE } from "@/api/db/scoped";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  featureAccessSnapshotFromAuthorization,
  resolveMemberAuthorization,
} from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import {
  createLocalDoorbell,
  createLocalRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import { readOpenRunChatThread } from "@/api/lib/desktop-runner/store";
import type { DesktopRunnerDb } from "@/api/lib/desktop-runner/store";
import { admitRunCall } from "@/api/lib/desktop-runner/tool-grants";
import { isMemberRole } from "@/api/lib/member-roles";
import type { McpSession } from "@/api/mcp/auth";
import { createRunChatScopeReader } from "@/api/mcp/chat-facts";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import {
  createMcpOperationDatabases,
  loadAccessibleMcpWorkspaces,
} from "@/api/mcp/context";
import type { McpRequestResources } from "@/api/mcp/context";
import { createRunDocumentCalls } from "@/api/mcp/run-document-calls";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import type { ToolConfirmation } from "@/api/mcp/tool-confirmation";
import { createWorkspaceAccessBoundary } from "@/api/mcp/workspace-access-boundary";
import { filterUsableMcpWorkspaces } from "@/api/mcp/workspace-session-scope";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const noopAuditRecorder: AuditRecorder = async () => {
  await Promise.resolve();
};

type McpSecurityPrincipalOptions = {
  db: TestDatabase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /**
   * Optional workspace attenuation claim. When defined, `createMcpOperationDatabases`
   * switches Postgres RLS into `explicit` mode (mirroring `resolveMcpSessionContext`).
   */
  tokenWorkspaceIds?: readonly SafeId<"workspace">[] | undefined;
  grantedScopes?: readonly string[];
  /** The credential of the session; a run's chat is read from `db`. */
  credential?: McpSession["credential"] | undefined;
  toolConfirmation?: ToolConfirmation;
  request?: Request;
  recordAuditEvent?: AuditRecorder;
};

/**
 * Build a live MCP request principal (`McpRequestResources`) backed by Postgres
 * membership resolution and `createMcpOperationDatabases`.
 */
export const buildMcpSecurityPrincipal = async ({
  db,
  organizationId,
  userId,
  tokenWorkspaceIds,
  grantedScopes = MCP_ALL_RESOURCE_SCOPES,
  credential,
  toolConfirmation = TOOL_CONFIRMATION.caller,
  request,
  recordAuditEvent = noopAuditRecorder,
}: McpSecurityPrincipalOptions): Promise<McpRequestResources> => {
  const authorization = await resolveMemberAuthorization(
    {
      authentication: { kind: "credential" },
      organizationId,
      userId,
    },
    db,
  );
  if (!authorization || authorization.userDeleted) {
    return panic(
      `Security principal ${userId} is not an active member of organization ${organizationId}`,
    );
  }
  if (!isMemberRole(authorization.role)) {
    return panic(
      `Security principal ${userId} has invalid member role: ${authorization.role}`,
    );
  }

  const rlsDatabase = applicationRoleDatabase(db);
  const bootstrapScope = createMcpOperationDatabases(rlsDatabase, {
    deadline: TRANSACTION_DEADLINE.request,
    organizationId,
    serverValidatedWorkspaceIds: [],
    tokenWorkspaceIds: undefined,
    userId,
  });
  const accessibleWorkspaces = await loadAccessibleMcpWorkspaces({
    organizationId,
    scopedDb: bootstrapScope.scopedDb,
  });
  const usableWorkspaces = filterUsableMcpWorkspaces({
    accessibleWorkspaces,
    tokenWorkspaceIds,
  });
  const usableWorkspaceIds = usableWorkspaces.map((workspace) => workspace.id);
  const workspaceAccessBoundary =
    createWorkspaceAccessBoundary(usableWorkspaceIds);
  const hasTokenWorkspaceAttenuation = tokenWorkspaceIds !== undefined;

  const createOperationDatabaseScope = () => {
    const serverValidatedWorkspaceIds: SafeId<"workspace">[] = [];
    const pinServerValidatedWorkspaceId =
      workspaceAccessBoundary.bindWorkspacePin((workspaceId) => {
        if (
          !hasTokenWorkspaceAttenuation &&
          !serverValidatedWorkspaceIds.includes(workspaceId)
        ) {
          serverValidatedWorkspaceIds.push(workspaceId);
        }
        return true;
      });
    return {
      pinServerValidatedWorkspaceId,
      ...createMcpOperationDatabases(rlsDatabase, {
        deadline: TRANSACTION_DEADLINE.request,
        organizationId,
        serverValidatedWorkspaceIds,
        tokenWorkspaceIds: hasTokenWorkspaceAttenuation
          ? usableWorkspaceIds
          : undefined,
        userId,
      }),
    };
  };

  const requestDatabaseScope = createOperationDatabaseScope();
  const featureAccessSnapshot = featureAccessSnapshotFromAuthorization({
    organizationId,
    userId,
    authorization,
  });

  return {
    accessibleWorkspaceIds: usableWorkspaceIds,
    accessibleWorkspaceIdSet: workspaceAccessBoundary.accessibleWorkspaceIdSet,
    accessibleWorkspaceStatusById: new Map(
      usableWorkspaces.map((workspace) => [workspace.id, workspace.status]),
    ),
    accessibleWorkspaces: usableWorkspaces,
    billingAccess: authorization.billingAccess,
    ...(credential === undefined
      ? {}
      : { credential, sessionCredentialType: credential.type }),
    ...(credential?.type === "agent_run"
      ? {
          readRunChatScope: createRunChatScopeReader({
            reader: { organizationId, userId },
            readOpenRunChatThread: async (options) =>
              Result.ok(await readOpenRunChatThread(db, options)),
            runId: credential.runId,
            safeDb: safeDbFromScoped(bootstrapScope.scopedDb),
          }),
          admitRunCall: async (call) =>
            Result.ok(
              await admitRunCall(
                // SAFETY: the test database exposes the same Drizzle query and
                // transaction APIs as the owner connection the runner runs on.
                asTestRaw<DesktopRunnerDb>(db),
                call,
              ),
            ),
          runDocumentCalls: createRunDocumentCalls({
            control: createDesktopRunnerControl({
              // SAFETY: as above.
              db: asTestRaw<DesktopRunnerDb>(db),
              doorbell: createLocalDoorbell(),
            }),
            runBell: createLocalRunBell(),
            owner: { organizationId, userId },
            runId: credential.runId,
            // No page is open in a security test.
            claimMs: 0,
          }),
        }
      : {}),
    createOperationDatabaseScope,
    featureAccessSnapshot,
    grantedScopes,
    memberRole: authorization.role,
    organizationId,
    pinServerValidatedWorkspaceId:
      requestDatabaseScope.pinServerValidatedWorkspaceId,
    recordAuditEvent,
    ...(request === undefined ? {} : { request }),
    safeDb: requestDatabaseScope.safeDb,
    scopedDb: requestDatabaseScope.scopedDb,
    toolConfirmation,
    userId,
    userEmail: authorization.email,
  };
};
