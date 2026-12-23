import { panic } from "better-result";

import { createResponseSet } from "@/api/http/context";
import type { HandlerContext } from "@/api/http/context";
import type { RawHeaders } from "@/api/http/route-input";
import { status } from "@/api/http/status";
import {
  createOrgAISettingsGetter,
  loadOrgSettingsForAuth,
} from "@/api/lib/ai-config-loader";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { AccountCapabilityAuthority } from "@/api/lib/auth/account-export-policy";
import type {
  AuditRecorderFactory,
  MemberCaller,
  WorkspaceCaller,
} from "@/api/lib/auth/member-caller";
import type { SafeId } from "@/api/lib/branded-types";
import { capabilityRoute } from "@/api/lib/capability-route";
import { toolResultTextFile } from "@/api/mcp/capability-text-file";
import type { McpRequestResources } from "@/api/mcp/context";
import { mcpMemberAuthority } from "@/api/mcp/effective-authority";
import { bindWorkspaceRecorder } from "@/api/mcp/tool-utils";

/**
 * What a capability's handler is given through MCP: the context a route
 * handler sees, built from the gateway request and the decoded input, plus the
 * member (and matter) the MCP session proved. These are the types a REST
 * request produces, so a handler cannot rely on a field one transport omits.
 * The response `set` is a fresh one the capability executors never read: a
 * handler that answers through headers is refused before it runs (see the
 * context-fidelity waivers).
 */
export type CapabilityHandlerContext = HandlerContext<
  unknown,
  unknown,
  unknown,
  RawHeaders
> &
  MemberCaller &
  Partial<WorkspaceCaller> & { accountAuthority: AccountCapabilityAuthority };

const recorderFactory =
  (
    context: McpRequestResources,
    request: Request,
    defaultWorkspaceId: SafeId<"workspace"> | null,
  ): AuditRecorderFactory =>
  (opts) => {
    const execution = opts?.execution ?? context.auditExecution;
    return createAuditRecorder({
      ...(execution === undefined ? {} : { execution }),
      organizationId: context.organizationId,
      userId: context.userId,
      request,
      server: null,
      workspaceId:
        opts && "workspaceId" in opts
          ? (opts.workspaceId ?? null)
          : defaultWorkspaceId,
    });
  };

/**
 * The member an MCP session proved, in the shape a browser session proves
 * one. Identity and databases are rebound to an operation-local authorization
 * snapshot, the member role carries the credential's own permission set
 * (`mcpMemberAuthority`), and only AI consumers load organization settings.
 */
const mcpMemberCaller = (
  context: McpRequestResources,
  request: Request,
): MemberCaller => {
  // Executable gateway contexts must provide an operation-local scope. The
  // session-authenticated chat projection omits it because that surface never
  // dispatches generic capabilities; reaching this path without one is an
  // internal wiring error, not a reason to fall back to revocation-unstable DB
  // handles.
  const operationDatabaseScope = context.createOperationDatabaseScope?.();
  if (!operationDatabaseScope) {
    panic("Executable MCP context is missing an operation database scope");
  }
  const featureAccessSnapshot =
    context.testDependencies?.featureAccessSnapshot ??
    context.featureAccessSnapshot;
  const reader = {
    organizationId: context.organizationId,
    userId: context.userId,
  };
  const getOrgAISettings = createOrgAISettingsGetter(
    async () =>
      await (context.testDependencies?.loadOrgSettingsForAuth?.(reader) ??
        operationDatabaseScope.scopedDb(
          async (tx) => await loadOrgSettingsForAuth(tx, reader),
        )),
  );

  return {
    user: { id: context.userId, email: context.userEmail },
    session: {
      id: null,
      activeOrganizationId: context.organizationId,
      grantedScopes: context.grantedScopes,
      ...(context.sessionCredentialType === undefined
        ? {}
        : { credentialType: context.sessionCredentialType }),
    },
    ...(featureAccessSnapshot === undefined ? {} : { featureAccessSnapshot }),
    scopedDb: operationDatabaseScope.scopedDb,
    safeDb: operationDatabaseScope.safeDb,
    getActiveWorkspaceIds: async () =>
      await Promise.resolve(context.accessibleWorkspaceIds),
    getAccessibleWorkspaces: async () =>
      await Promise.resolve(context.accessibleWorkspaces),
    getWorkspaceAccess: async (workspaceId) => {
      const workspaceStatus =
        context.accessibleWorkspaceStatusById.get(workspaceId);
      if (
        workspaceStatus &&
        !operationDatabaseScope.pinServerValidatedWorkspaceId(workspaceId)
      ) {
        panic("Capability target was not present in the MCP access map");
      }
      return await Promise.resolve(
        workspaceStatus ? { id: workspaceId, status: workspaceStatus } : null,
      );
    },
    pinServerValidatedWorkspaceId:
      operationDatabaseScope.pinServerValidatedWorkspaceId,
    // The credential's attenuation travels with the role, so every check the
    // handler makes spends only what this credential was granted.
    memberRole: mcpMemberAuthority(context),
    getOrgAISettings,
    recordAuditEvent: context.recordAuditEvent,
    createAuditRecorder: recorderFactory(context, request, null),
    carryTextFile: toolResultTextFile({
      context,
      scopedDb: operationDatabaseScope.scopedDb,
      signal: request.signal,
    }),
  };
};

/**
 * The context an enumerated capability's handler runs with. `workspaceId` is
 * set only for workspace-kind capabilities, after the executor proved the
 * matter is one this session may use; its audit recorder defaults to that
 * matter, as a REST workspace route's does.
 */
export const capabilityHandlerContext = ({
  capabilityId,
  idempotency,
  context,
  input,
  request: rpcRequest,
  workspaceId,
}: {
  capabilityId: string;
  idempotency?: { type: "replay" };
  context: McpRequestResources;
  input: { body: unknown; params: unknown; query: unknown };
  request: Request;
  workspaceId: SafeId<"workspace"> | undefined;
}): CapabilityHandlerContext => {
  const headers = new Headers(rpcRequest.headers);
  if (idempotency === undefined) {
    headers.delete("Idempotency-Key");
  }
  // Only a replay-enabled handler can consume a per-call transport key.
  // Its receipt fingerprints the validated capability input, not the RPC body.
  const request = new Request(rpcRequest.url, {
    method: rpcRequest.method,
    headers,
    signal: rpcRequest.signal,
  });
  const member = mcpMemberCaller(context, request);
  if (
    workspaceId !== undefined &&
    !member.pinServerValidatedWorkspaceId(workspaceId)
  ) {
    panic("Capability workspace was not present in the MCP access map");
  }
  const workspace: WorkspaceCaller | undefined =
    workspaceId === undefined
      ? undefined
      : {
          workspaceId,
          recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
          createAuditRecorder: recorderFactory(context, request, workspaceId),
        };

  return {
    request,
    server: null,
    path: new URL(request.url).pathname,
    route: capabilityRoute(capabilityId),
    routeEntry: undefined,
    set: createResponseSet(),
    params: input.params,
    query: input.query,
    body: input.body,
    headers: {},
    status,
    ...member,
    accountAuthority: {
      credential: context.credential,
      grantedScopes: context.grantedScopes,
    },
    ...workspace,
  };
};
